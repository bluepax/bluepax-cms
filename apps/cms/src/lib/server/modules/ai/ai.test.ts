// The ai module's first step (docs/spec/README.md chapter 14, "AI 供应商"; chapters 4, 19 and
// 29; docs/adr/0074): the two interfaces, the providers and their keys, the connection test,
// the defaults, the import from citation monitoring, the one call entry with its records and
// monthly limit, the usage, the system status and what an upgrade to 1.3 does to the switch.
// The providers are a stand-in (e2e/fake-ai.ts) on this machine, or a transport that answers
// what the test hands it; nothing leaves the machine and nothing is spent. The parts with a
// database need PostgreSQL (TEST_DATABASE_URL).
import { readFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ModuleRegistry } from '@bluepax/core';
import {
  createDatabase,
  createPool,
  migrationSets,
  runMigrations,
  schema,
  type Database,
} from '@bluepax/db';
import { freshTestDatabase } from '@bluepax/db/testing';
import { configFromPreset, parseConfigYaml, stringifyConfig } from '@bluepax/presets';
import { desc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AI_ERRORS,
  AI_IMPORTS,
  AI_LIMITS,
  AI_MODEL_PRICES,
  aiCostMicros,
  aiCostText,
  aiPricesOf,
  aiTokenCeiling,
  ANTHROPIC_BASE_URL,
} from '#lib/ai.ts';
import { GEO_ENGINES, type GeoEngineKey } from '#lib/insights.ts';
import { listAudit } from '../../audit.ts';
import {
  activeModules,
  enabledOptionalModules,
  exportInstanceConfig,
  initializeInstance,
} from '../../instance.ts';
import { grantArrivedModules, moduleSwitches, switchModule } from '../../module-switches.ts';
import { migrationSetNames, registry } from '../../modules.ts';
import { ANTHROPIC_VERSION } from '../../provider-api.ts';
import { decrypt, parseEncryptionKey } from '../../security/crypto.ts';
import { monthOf } from '../../spend-ledger.ts';
import { geoEndpoints, type GeoEngine } from '../insights/geo-engines.ts';
import { monthSpend as geoMonthSpend } from '../insights/geo-spend.ts';
import { removeGeoEngine, saveGeoEngine, storedGeo, testGeoEngine } from '../insights/geo.ts';
import { InvalidInputError } from '../site/values.ts';
import { listRoles } from '../users/accounts.ts';
import {
  AI_ADAPTERS,
  aiEndpointFor,
  checkedTransport,
  isUnder,
  type AiHttpReply,
  type AiHttpRequest,
  type AiTransport,
} from './adapters.ts';
import {
  aiComplete,
  aiLedger,
  aiPing,
  cleanupAiCalls,
  closeStaleAiCalls,
  type AiCallInput,
} from './calls.ts';
import {
  AI_DEFAULTS_KEY,
  aiBaseUrl,
  aiImportable,
  aiProviderWithKey,
  AiSettingsError,
  importAiProvider,
  listAiProviders,
  readAiDefaults,
  reimportAiProvider,
  removeAiProvider,
  saveAiDefaults,
  saveAiProvider,
  testAiProvider,
  type AiProviderInput,
  type AiServices,
} from './providers.ts';
import { AI_MANAGE, AI_USE, readAiConfig, saveAiLimit } from './settings.ts';
import { aiProvidersCheck, aiUsageReport } from './usage.ts';

import { createFakeAi, FAKE_AI_USAGE, type FakeAi } from '../../../../../../../e2e/fake-ai.ts';

const baseUrl = process.env.TEST_DATABASE_URL;
const migrations = fileURLToPath(
  new URL('../../../../../../../packages/db/migrations', import.meta.url),
);
const encryptionKey = parseEncryptionKey(Buffer.alloc(32, 9).toString('base64'));
const DAY = 86_400_000;

/** A transport that records what it is asked and answers with what the test hands it. */
function scripted(answer: (request: AiHttpRequest, n: number) => AiHttpReply) {
  const requests: AiHttpRequest[] = [];
  const transport: AiTransport = async (request) => {
    requests.push(request);
    return answer(request, requests.length);
  };
  return { requests, transport };
}
const ok = (body: Record<string, unknown>): AiHttpReply => ({ kind: 'ok', body });
const http = (status: number, body: unknown = {}): AiHttpReply => ({ kind: 'http', status, body });

const request = {
  model: 'model-x',
  system: 'Be brief.',
  messages: [{ role: 'user' as const, content: 'Hello' }],
  maxOutputTokens: 500,
};
const chat = (content: string | null, more: Record<string, unknown> = {}) =>
  ok({
    choices: [{ finish_reason: 'stop', message: { role: 'assistant', content }, ...more }],
    usage: { prompt_tokens: 12, completion_tokens: 7 },
  });

describe('ai: prices and estimates', () => {
  it('takes the entered prices first, then the built-in list, else none', () => {
    expect(aiPricesOf({ id: 'gpt-6.2-sol', input: null, output: null })).toEqual({
      input: 2,
      output: 10,
    });
    expect(aiPricesOf({ id: 'gpt-6.2-sol', input: 3, output: null })).toEqual({
      input: 3,
      output: 10,
    });
    expect(aiPricesOf({ id: 'my-model', input: 1.5, output: 6 })).toEqual({
      input: 1.5,
      output: 6,
    });
    // Half a price is no price: the model stays unpriced.
    expect(aiPricesOf({ id: 'my-model', input: 1.5, output: null })).toBeNull();
    expect(aiPricesOf({ id: 'my-model', input: null, output: null })).toBeNull();
    expect(aiPricesOf({ id: 'free-model', input: 0, output: 0 })).toEqual({ input: 0, output: 0 });
  });

  it('estimates in millionths of a dollar, rounded up, and counts tokens high', () => {
    expect(aiCostMicros({ input: 2, output: 10 }, { inputTokens: 1000, outputTokens: 200 })).toBe(
      4000,
    );
    expect(aiCostMicros({ input: 0.1, output: 0.5 }, { inputTokens: 1, outputTokens: 0 })).toBe(1);
    // One token per UTF-8 byte and some room per message: never below what a tokenizer makes.
    expect(aiTokenCeiling(['abcd'])).toBe(4 + 16 + 64);
    expect(aiTokenCeiling(['你好', ''])).toBe(6 + 32 + 64);
  });

  it('writes small amounts with four decimals and never rounds down', () => {
    expect(aiCostText(0)).toBe('0.00');
    expect(aiCostText(1)).toBe('0.0001');
    expect(aiCostText(4000)).toBe('0.0040');
    expect(aiCostText(123_456)).toBe('0.1235');
    expect(aiCostText(999_999)).toBe('1.0000');
    expect(aiCostText(1_000_000)).toBe('1.00');
    expect(aiCostText(12_340_001)).toBe('12.35');
  });

  it('knows a price for every model an import starts with', () => {
    for (const info of Object.values(AI_IMPORTS)) {
      expect(AI_MODEL_PRICES[info.model], info.model).toBeDefined();
    }
    // Perplexity has no plain chat interface (docs/adr/0074).
    expect(Object.keys(AI_IMPORTS)).toEqual(['openai', 'anthropic', 'gemini', 'deepseek']);
    expect(GEO_ENGINES).toContain('perplexity');
  });
});

describe('ai: base address', () => {
  const refused = (value: string, prefix?: string) => {
    try {
      aiBaseUrl(value, prefix);
      return null;
    } catch (error) {
      return error instanceof AiSettingsError ? error.code : error;
    }
  };

  it('takes a public https address and drops the trailing slash', () => {
    expect(aiBaseUrl(' https://api.openai.com/v1/ ')).toBe('https://api.openai.com/v1');
    expect(aiBaseUrl('https://gateway.example.com:8443/llm/v1')).toBe(
      'https://gateway.example.com:8443/llm/v1',
    );
    expect(aiBaseUrl('https://8.8.8.8/v1')).toBe('https://8.8.8.8/v1');
  });

  it.each([
    '',
    'api.openai.com/v1',
    'http://api.openai.com/v1',
    'ftp://api.openai.com/v1',
    'https://user:pass@api.openai.com/v1',
    'https://api.openai.com/v1?key=1',
    'https://api.openai.com/v1#x',
    'https://localhost/v1',
    'https://ollama/v1',
    'https://127.0.0.1/v1',
    'https://10.0.0.5/v1',
    'https://192.168.1.20:11434/v1',
    'https://169.254.169.254/v1',
    'https://[::1]/v1',
    'https://[fd00::1]/v1',
    `https://example.com/${'a'.repeat(300)}`,
  ])('refuses %s', (value) => {
    expect(refused(value)).toBe('invalid_url');
  });

  it('lets anything through below the development address, and nothing beside it', () => {
    const prefix = 'http://127.0.0.1:4177/ai';
    expect(aiBaseUrl('http://127.0.0.1:4177/ai/custom/v1', prefix)).toBe(
      'http://127.0.0.1:4177/ai/custom/v1',
    );
    expect(refused('http://127.0.0.1:4177/aix/v1', prefix)).toBe('invalid_url');
    expect(refused('http://127.0.0.1:4178/ai/custom/v1', prefix)).toBe('invalid_url');
    expect(isUnder('http://127.0.0.1:4177/ai', prefix)).toBe(true);
    expect(isUnder('http://127.0.0.1:4177/ai/x', `${prefix}/`)).toBe(true);
    expect(isUnder('http://127.0.0.1:4177/ai/x', undefined)).toBe(false);
  });
});

describe('ai: the OpenAI-compatible interface', () => {
  const ctx = (transport: AiTransport, base = 'https://gateway.example.com/v1') => ({
    baseUrl: base,
    apiKey: 'sk-test-12345678',
    transport,
  });

  it('asks Chat Completions with the instructions as a system message', async () => {
    const fake = scripted(() => chat('Hi there'));
    expect(await AI_ADAPTERS.openai.complete(ctx(fake.transport), request)).toEqual({
      ok: true,
      text: 'Hi there',
      usage: { inputTokens: 12, outputTokens: 7 },
      truncated: false,
    });
    expect(fake.requests).toEqual([
      {
        method: 'POST',
        url: 'https://gateway.example.com/v1/chat/completions',
        headers: { authorization: 'Bearer sk-test-12345678' },
        timeoutMs: 180_000,
        body: {
          model: 'model-x',
          messages: [
            { role: 'system', content: 'Be brief.' },
            { role: 'user', content: 'Hello' },
          ],
          max_tokens: 500,
        },
      },
    ]);
  });

  it('names the limit as OpenAI itself wants it, and asks again when a server wants the other name', async () => {
    const own = scripted(() => chat('ok'));
    await AI_ADAPTERS.openai.complete(ctx(own.transport, 'https://api.openai.com/v1'), request);
    expect(own.requests[0]!.body).toMatchObject({ max_completion_tokens: 500 });
    expect(own.requests[0]!.body).not.toHaveProperty('max_tokens');

    const strict = scripted((_request, n) =>
      n === 1
        ? http(400, { error: { message: "Unsupported parameter: 'max_tokens'." } })
        : chat('ok'),
    );
    expect(await AI_ADAPTERS.openai.complete(ctx(strict.transport), request)).toMatchObject({
      ok: true,
    });
    expect(strict.requests.map((r) => Object.keys(r.body as object).at(-1))).toEqual([
      'max_tokens',
      'max_completion_tokens',
    ]);
    // Any other refusal is not asked twice.
    const wrong = scripted(() => http(400, { error: { message: 'bad messages' } }));
    expect(await AI_ADAPTERS.openai.complete(ctx(wrong.transport), request)).toEqual({
      ok: false,
      error: 'invalid_request',
    });
    expect(wrong.requests).toHaveLength(1);
  });

  it('tells a cut-off answer, a refusal and an empty answer apart', async () => {
    const complete = (reply: AiHttpReply) =>
      AI_ADAPTERS.openai.complete(ctx(scripted(() => reply).transport), request);
    const usage = { inputTokens: 12, outputTokens: 7 };
    expect(
      await complete(
        ok({
          choices: [{ finish_reason: 'length', message: { content: 'Half an ans' } }],
          usage: { prompt_tokens: 12, completion_tokens: 7 },
        }),
      ),
    ).toEqual({ ok: true, text: 'Half an ans', usage, truncated: true });
    expect(
      await complete(
        ok({
          choices: [{ finish_reason: 'content_filter', message: { content: 'part' } }],
          usage: { prompt_tokens: 12, completion_tokens: 7 },
        }),
      ),
    ).toEqual({ ok: false, error: 'refused', usage });
    expect(
      await complete(
        ok({
          choices: [{ finish_reason: 'stop', message: { content: null, refusal: 'I cannot.' } }],
          usage: { prompt_tokens: 12, completion_tokens: 7 },
        }),
      ),
    ).toEqual({ ok: false, error: 'refused', usage });
    expect(await complete(chat('  '))).toEqual({ ok: false, error: 'no_answer', usage });
    // A model that thinks first and spent the whole limit on that (DeepSeek's answer to a
    // limit that is too low, docs/adr/0082): cut off, with what it used.
    expect(
      await complete(
        ok({
          choices: [
            {
              finish_reason: 'length',
              message: { content: '', reasoning_content: 'First, the topic' },
            },
          ],
          usage: {
            prompt_tokens: 12,
            completion_tokens: 7,
            completion_tokens_details: { reasoning_tokens: 7 },
          },
        }),
      ),
    ).toEqual({ ok: true, text: '', usage, truncated: true });
    // Answered, but with nothing in it: the call may have been billed (docs/adr/0081).
    expect(await complete(ok({ choices: [] }))).toEqual({
      ok: false,
      error: 'invalid_response',
      billable: true,
    });
    // So may a 2xx answer that broke off or is not JSON, which the transport gives status 0.
    expect(await complete(http(0, null))).toEqual({
      ok: false,
      error: 'invalid_response',
      billable: true,
    });
    expect(await complete(http(401, { error: { message: 'bad key' } }))).toEqual({
      ok: false,
      error: 'auth_failed',
    });
    expect(await complete({ kind: 'failed', error: 'timeout' })).toEqual({
      ok: false,
      error: 'timeout',
    });
    expect(await complete({ kind: 'failed', error: 'address_not_allowed' })).toEqual({
      ok: false,
      error: 'address_not_allowed',
    });
  });

  it('reads the list of models, and tells "no list here" from "wrong key"', async () => {
    const models = (reply: AiHttpReply) => {
      const fake = scripted(() => reply);
      return AI_ADAPTERS.openai.models(ctx(fake.transport)).then((result) => ({
        result,
        asked: fake.requests[0]!,
      }));
    };
    const listed = await models(ok({ data: [{ id: 'a' }, { id: 'models/b' }], has_more: false }));
    // Google's compatibility entry prefixes its names.
    expect(listed.result).toEqual({ ok: true, models: ['a', 'b'], complete: true });
    expect(listed.asked).toMatchObject({
      method: 'GET',
      url: 'https://gateway.example.com/v1/models',
      headers: { authorization: 'Bearer sk-test-12345678' },
      timeoutMs: 30_000,
    });
    expect((await models(ok({ data: [{ id: 'a' }], has_more: true }))).result).toEqual({
      ok: true,
      models: ['a'],
      complete: false,
    });
    for (const status of [403, 404, 405, 501]) {
      expect((await models(http(status))).result, String(status)).toMatchObject({
        ok: false,
        noList: true,
      });
    }
    // Something answered that is no list of models.
    expect((await models(ok({ models: [] }))).result).toEqual({
      ok: false,
      error: 'invalid_response',
      noList: true,
    });
    expect((await models(http(401))).result).toEqual({
      ok: false,
      error: 'auth_failed',
      noList: false,
    });
    expect((await models({ kind: 'failed', error: 'unreachable' })).result).toEqual({
      ok: false,
      error: 'unreachable',
      noList: false,
    });
  });
});

describe('ai: the Anthropic interface', () => {
  const ctx = (transport: AiTransport) => ({
    baseUrl: ANTHROPIC_BASE_URL,
    apiKey: 'sk-ant-12345678',
    transport,
  });
  const message = (more: Record<string, unknown>) =>
    ok({
      content: [{ type: 'text', text: 'Hi there' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 10, output_tokens: 7 },
      ...more,
    });

  it('asks the Messages API with its version, without thinking or sampling settings', async () => {
    const fake = scripted(() => message({}));
    expect(await AI_ADAPTERS.anthropic.complete(ctx(fake.transport), request)).toEqual({
      ok: true,
      text: 'Hi there',
      usage: { inputTokens: 10, outputTokens: 7 },
      truncated: false,
    });
    expect(fake.requests).toEqual([
      {
        method: 'POST',
        url: 'https://api.anthropic.com/v1/messages',
        headers: { 'x-api-key': 'sk-ant-12345678', 'anthropic-version': ANTHROPIC_VERSION },
        timeoutMs: 180_000,
        body: {
          model: 'model-x',
          max_tokens: 500,
          system: 'Be brief.',
          messages: [{ role: 'user', content: 'Hello' }],
        },
      },
    ]);
    expect(ANTHROPIC_VERSION).toBe('2026-10-21');
  });

  it('counts cached input, joins the text blocks and knows the stop reasons', async () => {
    const complete = (reply: AiHttpReply) =>
      AI_ADAPTERS.anthropic.complete(ctx(scripted(() => reply).transport), request);
    expect(
      await complete(
        message({
          content: [
            { type: 'thinking', thinking: '' },
            { type: 'text', text: 'One. ' },
            { type: 'text', text: 'Two.' },
          ],
          stop_reason: 'max_tokens',
          usage: {
            input_tokens: 10,
            cache_creation_input_tokens: 30,
            cache_read_input_tokens: 200,
            output_tokens: 7,
          },
        }),
      ),
    ).toEqual({
      ok: true,
      text: 'One. Two.',
      usage: { inputTokens: 240, outputTokens: 7 },
      truncated: true,
    });
    expect(await complete(message({ stop_reason: 'refusal', content: [] }))).toEqual({
      ok: false,
      error: 'refused',
      usage: { inputTokens: 10, outputTokens: 7 },
    });
    expect(await complete(message({ content: [{ type: 'thinking', thinking: '' }] }))).toEqual({
      ok: false,
      error: 'no_answer',
      usage: { inputTokens: 10, outputTokens: 7 },
    });
    // The limit ran out while the model was still thinking: cut off, not silent.
    expect(
      await complete(
        message({ stop_reason: 'max_tokens', content: [{ type: 'thinking', thinking: 'Hm' }] }),
      ),
    ).toEqual({
      ok: true,
      text: '',
      usage: { inputTokens: 10, outputTokens: 7 },
      truncated: true,
    });
    expect(await complete(ok({ type: 'message' }))).toEqual({
      ok: false,
      error: 'invalid_response',
      billable: true,
    });
    expect(
      await complete(http(529, { type: 'error', error: { type: 'overloaded_error' } })),
    ).toEqual({ ok: false, error: 'unavailable' });
  });

  it('lists the models in one page', async () => {
    const fake = scripted(() => ok({ data: [{ id: 'claude-opus-5-6' }], has_more: false }));
    expect(await AI_ADAPTERS.anthropic.models(ctx(fake.transport))).toEqual({
      ok: true,
      models: ['claude-opus-5-6'],
      complete: true,
    });
    expect(fake.requests[0]).toMatchObject({
      method: 'GET',
      url: 'https://api.anthropic.com/v1/models?limit=1000',
      headers: { 'x-api-key': 'sk-ant-12345678', 'anthropic-version': ANTHROPIC_VERSION },
    });
  });
});

describe('ai: what every real call goes through', () => {
  let fake: FakeAi;
  let prefix: string;
  beforeAll(async () => {
    fake = createFakeAi();
    await new Promise<void>((resolve) => fake.server.listen(0, '127.0.0.1', () => resolve()));
    prefix = `http://127.0.0.1:${(fake.server.address() as AddressInfo).port}/ai`;
  });
  afterAll(async () => {
    fake.server.closeAllConnections();
    await new Promise((resolve) => fake.server.close(resolve));
  });

  it('refuses http and private addresses before anything is sent', async () => {
    const transport = checkedTransport();
    const get = (url: string) => transport({ method: 'GET', url, headers: {}, timeoutMs: 2000 });
    expect(await get(`${prefix}/custom/v1/models`)).toEqual({
      kind: 'failed',
      error: 'address_not_allowed',
    });
    expect(await get('https://127.0.0.1:9/v1/models')).toEqual({
      kind: 'failed',
      error: 'address_not_allowed',
    });
    expect(await get('https://10.1.2.3/v1/models')).toEqual({
      kind: 'failed',
      error: 'address_not_allowed',
    });
    expect(await get('not a url')).toEqual({ kind: 'failed', error: 'address_not_allowed' });
    expect(fake.state.requests).toEqual([]);
    // The development address lets its own stand-in through, and only that.
    const other = checkedTransport('http://127.0.0.1:1/ai');
    expect(
      await other({
        method: 'GET',
        url: `${prefix}/custom/v1/models`,
        headers: {},
        timeoutMs: 2000,
      }),
    ).toEqual({ kind: 'failed', error: 'address_not_allowed' });
  });

  it('sends a JSON body and reads a JSON answer, through both interfaces', async () => {
    const transport = checkedTransport(prefix);
    const openai = { baseUrl: `${prefix}/custom/v1`, apiKey: 'sk-test-12345678', transport };
    expect(await AI_ADAPTERS.openai.models(openai)).toMatchObject({ ok: true, complete: true });
    expect(await AI_ADAPTERS.openai.complete(openai, request)).toEqual({
      ok: true,
      text: 'Echo: Hello',
      usage: { inputTokens: FAKE_AI_USAGE.input, outputTokens: FAKE_AI_USAGE.output },
      truncated: false,
    });
    expect(fake.state.requests.at(-1)).toMatchObject({
      name: 'custom',
      interface: 'openai',
      call: 'complete',
      key: 'sk-test-12345678',
      model: 'model-x',
      body: { max_tokens: 500 },
    });
    const anthropic = { baseUrl: `${prefix}/claude/v1`, apiKey: 'sk-ant-12345678', transport };
    expect(await AI_ADAPTERS.anthropic.models(anthropic)).toMatchObject({ ok: true });
    expect(await AI_ADAPTERS.anthropic.complete(anthropic, request)).toMatchObject({
      ok: true,
      text: 'Echo: Hello',
    });
    expect(fake.state.requests.at(-1)).toMatchObject({ interface: 'anthropic', call: 'complete' });
    // A server that knows the limit only by its newer name.
    expect(
      await AI_ADAPTERS.openai.complete({ ...openai, baseUrl: `${prefix}/strict/v1` }, request),
    ).toMatchObject({ ok: true });
    // Refusals keep their meaning on the way.
    expect(await AI_ADAPTERS.openai.models({ ...openai, apiKey: 'a-bad-key-0001' })).toEqual({
      ok: false,
      error: 'auth_failed',
      noList: false,
    });
    expect(
      await AI_ADAPTERS.openai.complete(openai, { ...request, model: 'missing-model' }),
    ).toEqual({ ok: false, error: 'model_not_found' });
    expect(
      await AI_ADAPTERS.openai.models({ ...openai, baseUrl: `${prefix}/nolist/v1` }),
    ).toMatchObject({ ok: false, noList: true });
    expect(
      await AI_ADAPTERS.openai.models({ ...openai, baseUrl: 'http://127.0.0.1:1/ai/x/v1' }),
    ).toMatchObject({ ok: false, error: 'address_not_allowed' });
  });
});

describe('ai: the development address in production', () => {
  // docs/adr/0081: a built instance ignores BLUEPAX_AI_ENDPOINT; only a test run keeps it.
  const endpoint = 'http://127.0.0.1:4177/ai';

  it('is used in development, and in production only by a test run', () => {
    expect(aiEndpointFor(endpoint, { production: false, testRun: false })).toBe(endpoint);
    expect(aiEndpointFor(endpoint, { production: false, testRun: true })).toBe(endpoint);
    expect(aiEndpointFor(endpoint, { production: true, testRun: false })).toBeUndefined();
    expect(aiEndpointFor(endpoint, { production: true, testRun: true })).toBe(endpoint);
    expect(aiEndpointFor(undefined, { production: false, testRun: false })).toBeUndefined();
    expect(aiEndpointFor(undefined, { production: true, testRun: true })).toBeUndefined();
  });
});

describe('ai manifest', () => {
  it('lets editors use AI and only admins manage it', () => {
    expect(registry.get('ai')).toMatchObject({
      version: '1.3.0',
      dependsOn: ['posts', 'site'],
      permissions: [
        { name: AI_USE, kind: 'content' },
        { name: AI_MANAGE, kind: 'settings' },
      ],
      // Two entries under one label: the menu keeps the first a user may open.
      menu: [
        { label: 'nav_ai', href: '/ai/writing', permission: AI_USE },
        { label: 'nav_ai', href: '/ai', permission: AI_MANAGE },
      ],
    });
    expect(registry.editorPermissions(['ai'])).toEqual([AI_USE]);
    expect(migrationSetNames()).toContain('ai');
  });

  it('has a message for every way a call can fail', async () => {
    for (const locale of ['zh', 'en']) {
      const file = fileURLToPath(
        new URL(`../../../../../messages/${locale}.json`, import.meta.url),
      );
      const messages = JSON.parse(await readFile(file, 'utf8')) as Record<string, string>;
      for (const code of AI_ERRORS) {
        expect(messages[`ai_call_error_${code}`], `${locale} ${code}`).toBeTruthy();
      }
    }
  });
});

describe.skipIf(!baseUrl)('ai', { timeout: 120_000 }, () => {
  const pools: ReturnType<typeof createPool>[] = [];
  let fake: FakeAi;
  let prefix: string;
  let services: AiServices;

  const answers = {
    name: 'Example',
    contentLanguages: ['en', 'ar'],
    primaryLanguage: 'en',
    adminLocale: 'en' as const,
    frontendBaseUrl: 'https://www.example.com',
  };
  async function instance(name: string, type: 'corporate' | 'blog' = 'blog', with_ = registry) {
    const pool = createPool(await freshTestDatabase(baseUrl!, name), 4);
    pools.push(pool);
    await runMigrations(pool, migrationSets(migrations, migrationSetNames()));
    const db = createDatabase(pool);
    const { adminId } = await initializeInstance(db, configFromPreset({ ...answers, type }), {
      registry: with_,
      source: 'wizard',
      admin: {
        email: 'owner@example.com',
        displayName: 'Owner',
        password: 'a long enough password',
        locale: 'en',
      },
    });
    return { pool, db, actor: { id: adminId!, ip: '203.0.113.7' } };
  }
  const editorPermissions = async (db: Database) =>
    (await listRoles(db)).find((role) => role.key === 'editor')!.permissions;
  const refusal = async (run: Promise<unknown>) => {
    try {
      await run;
      return null;
    } catch (error) {
      if (error instanceof AiSettingsError) return error.code;
      throw error;
    }
  };

  beforeAll(async () => {
    fake = createFakeAi();
    await new Promise<void>((resolve) => fake.server.listen(0, '127.0.0.1', () => resolve()));
    prefix = `http://127.0.0.1:${(fake.server.address() as AddressInfo).port}/ai`;
    services = { encryptionKey, transport: checkedTransport(prefix), localPrefix: prefix };
  });
  afterAll(async () => {
    fake.server.closeAllConnections();
    await new Promise((resolve) => fake.server.close(resolve));
    await Promise.all(pools.map((pool) => pool.end()));
  });
  beforeEach(() => {
    fake.state.requests.length = 0;
    fake.state.down.clear();
    fake.state.busy.clear();
    fake.state.noCredit.clear();
  });

  const provider = (more: Partial<AiProviderInput> = {}): AiProviderInput => ({
    id: '',
    name: 'Gateway',
    kind: 'openai',
    baseUrl: `${prefix}/custom/v1`,
    apiKey: 'sk-live-secret-ABCD',
    models: [{ id: 'gpt-6.2-sol', input: '', output: '' }],
    ...more,
  });
  const ping = (db: Database, actorId: string) => (secrets: Parameters<typeof aiPing>[2]) =>
    aiPing(db, services, secrets, actorId, { retryDelayMs: 0 });
  /** Saves a provider and takes it through its connection test. */
  async function tested(
    db: Database,
    actor: { id: string; ip: string },
    more: Partial<AiProviderInput> = {},
  ) {
    const { id } = await saveAiProvider(db, provider(more), actor, services);
    expect(await testAiProvider(db, id, services, ping(db, actor.id))).toMatchObject({ ok: true });
    return id;
  }
  const write = (more: Partial<AiCallInput> = {}): AiCallInput => ({
    purpose: 'writing',
    actorId: null,
    system: 'You write for a company blog.',
    messages: [{ role: 'user', content: 'Draft an outline about pumps.' }],
    ...more,
  });
  const callRows = (db: Database) =>
    db
      .select()
      .from(schema.aiCalls)
      .orderBy(desc(schema.aiCalls.startedAt), desc(schema.aiCalls.id));

  it('is on from the preset on a new instance, with the editor’s permission and an empty section', async () => {
    for (const type of ['corporate', 'blog'] as const) {
      const { db } = await instance(`ai_new_${type}`, type);
      expect((await activeModules(db, registry)).has('ai')).toBe(true);
      expect(await editorPermissions(db)).toContain(AI_USE);
      expect(await editorPermissions(db)).not.toContain(AI_MANAGE);
      expect((await exportInstanceConfig(db)).ai).toEqual({ monthlyLimit: null });
      expect(await listAiProviders(db)).toEqual([]);
      expect(await readAiDefaults(db)).toEqual({ writing: null, translation: null });
    }
  });

  describe('providers', () => {
    let db: Database;
    let actor: { id: string; ip: string };
    beforeAll(async () => {
      ({ db, actor } = await instance('ai_providers'));
    });
    const save = (more: Partial<AiProviderInput> = {}) =>
      saveAiProvider(db, provider(more), actor, services);

    it('refuses what cannot be a provider', async () => {
      expect(await refusal(save({ name: '  ' }))).toBe('invalid_name');
      expect(await refusal(save({ name: 'x'.repeat(61) }))).toBe('invalid_name');
      expect(await refusal(save({ kind: 'gemini' }))).toBe('invalid_kind');
      expect(await refusal(save({ baseUrl: '' }))).toBe('invalid_url');
      expect(await refusal(save({ baseUrl: 'http://gateway.example.com/v1' }))).toBe('invalid_url');
      expect(await refusal(save({ baseUrl: 'https://192.168.1.20/v1' }))).toBe('invalid_url');
      expect(await refusal(save({ apiKey: '' }))).toBe('key_required');
      expect(await refusal(save({ apiKey: 'short' }))).toBe('invalid_key');
      expect(await refusal(save({ apiKey: 'has a space in it' }))).toBe('invalid_key');
      expect(await refusal(save({ models: [] }))).toBe('models_required');
      expect(await refusal(save({ models: [{ id: ' ', input: '', output: '' }] }))).toBe(
        'models_required',
      );
      expect(await refusal(save({ models: [{ id: 'a model', input: '', output: '' }] }))).toBe(
        'invalid_model',
      );
      expect(
        await refusal(
          save({
            models: [
              { id: 'a', input: '', output: '' },
              { id: 'a', input: '', output: '' },
            ],
          }),
        ),
      ).toBe('duplicate_model');
      expect(
        await refusal(
          save({
            models: Array.from({ length: AI_LIMITS.models + 1 }, (_, n) => ({
              id: `m${n}`,
              input: '',
              output: '',
            })),
          }),
        ),
      ).toBe('too_many_models');
      for (const input of ['-1', 'ten', '10001', '1e3']) {
        expect(await refusal(save({ models: [{ id: 'a', input, output: '1' }] })), input).toBe(
          'invalid_prices',
        );
      }
      expect(
        await refusal(save({ id: '00000000-0000-4000-8000-00000000abcd', name: 'Nobody' })),
      ).toBe('not_found');
      expect(await listAiProviders(db)).toEqual([]);
    });

    it('stores the key encrypted and shows its last four characters only', async () => {
      const { id, created } = await save({
        name: '  My   Gateway ',
        apiKey: ' sk-live-secret-ABCD ',
        models: [
          { id: 'gpt-6.2-sol', input: '', output: '' },
          { id: 'my-model', input: '$1.5', output: '6' },
          { id: 'mystery', input: '', output: '' },
        ],
      });
      expect(created).toBe(true);
      const [row] = await db.select().from(schema.aiProviders);
      expect(row!.secret).not.toContain('sk-live');
      expect(row!.secret).not.toContain('ABCD');
      expect(decrypt(row!.secret, encryptionKey)).toBe('sk-live-secret-ABCD');
      expect(() => decrypt(row!.secret, Buffer.alloc(32, 1))).toThrow();

      const view = await listAiProviders(db);
      expect(view).toEqual([
        {
          id,
          name: 'My Gateway',
          kind: 'openai',
          baseUrl: `${prefix}/custom/v1`,
          keyTail: 'ABCD',
          models: [
            { id: 'gpt-6.2-sol', input: null, output: null, prices: { input: 2, output: 10 } },
            { id: 'my-model', input: 1.5, output: 6, prices: { input: 1.5, output: 6 } },
            // Neither entered nor in the built-in list: unpriced.
            { id: 'mystery', input: null, output: null, prices: null },
          ],
          importedFrom: null,
          testedAt: null,
          testError: null,
          testUnlisted: [],
        },
      ]);
      // Nothing that leaves the server holds the key: the page's data, the audit log, the
      // exported configuration.
      const audits = await listAudit(db, { limit: 50 });
      expect(audits[0]).toMatchObject({
        action: 'ai.provider_create',
        targetType: 'ai_provider',
        targetId: id,
        details: { name: 'My Gateway', keyChanged: true },
      });
      const exported = stringifyConfig(await exportInstanceConfig(db));
      for (const text of [JSON.stringify(view), JSON.stringify(audits), exported]) {
        expect(text).not.toContain('sk-live');
        expect(text).not.toContain(row!.secret);
      }
      expect(exported).not.toContain('ABCD');
      expect(exported).not.toContain('My Gateway');
      expect(parseConfigYaml(exported).ai).toEqual({ monthlyLimit: null });
    });

    it('tests the connection with the list of models, and says which models it does not name', async () => {
      const [{ id }] = await db.select().from(schema.aiProviders);
      expect(await testAiProvider(db, id, services, ping(db, actor.id))).toEqual({
        ok: true,
        unlisted: ['my-model', 'mystery'],
      });
      expect(fake.state.requests).toMatchObject([
        { name: 'custom', call: 'models', key: 'sk-live-secret-ABCD' },
      ]);
      const [view] = await listAiProviders(db);
      expect(view!.testedAt).not.toBeNull();
      expect(view).toMatchObject({ testError: null, testUnlisted: ['my-model', 'mystery'] });
      // The list costs nothing and is no call.
      expect(await callRows(db)).toEqual([]);
    });

    it('keeps the test over another name, models or prices, and asks for it again after a new key', async () => {
      const [{ id }] = await db.select().from(schema.aiProviders);
      const edit = (more: Partial<AiProviderInput>) =>
        save({ id, name: 'My Gateway', apiKey: '', ...more });
      expect(
        await edit({ name: 'Gateway', models: [{ id: 'gpt-6.2-sol', input: '3', output: '12' }] }),
      ).toMatchObject({ id, created: false });
      let [view] = await listAiProviders(db);
      expect(view).toMatchObject({ name: 'Gateway', keyTail: 'ABCD' });
      expect(view!.testedAt).not.toBeNull();
      expect(view!.models).toEqual([
        { id: 'gpt-6.2-sol', input: 3, output: 12, prices: { input: 3, output: 12 } },
      ]);
      expect((await listAudit(db, { limit: 1 }))[0]).toMatchObject({
        action: 'ai.provider_update',
        details: { keyChanged: false },
      });

      // A stored key is never sent to an address it was not entered for.
      expect(await refusal(edit({ baseUrl: `${prefix}/elsewhere/v1` }))).toBe('key_required');
      expect(await refusal(edit({ kind: 'anthropic' }))).toBe('key_required');
      [view] = await listAiProviders(db);
      expect(view).toMatchObject({ baseUrl: `${prefix}/custom/v1`, kind: 'openai' });
      expect(view!.testedAt).not.toBeNull();

      await edit({ apiKey: 'sk-live-second-WXYZ' });
      [view] = await listAiProviders(db);
      expect(view).toMatchObject({ keyTail: 'WXYZ', testedAt: null, testError: null });
      const secrets = await aiProviderWithKey(db, id, encryptionKey);
      expect(secrets).toMatchObject({ apiKey: 'sk-live-second-WXYZ' });
      expect(await aiProviderWithKey(db, id, Buffer.alloc(32, 1))).toBe('key_unreadable');
      expect(
        await refusal(
          testAiProvider(
            db,
            id,
            { ...services, encryptionKey: Buffer.alloc(32, 1) },
            ping(db, actor.id),
          ),
        ),
      ).toBe('key_unreadable');
    });

    it('records why a test failed, and sends one short message where there is no list', async () => {
      const [{ id }] = await db.select().from(schema.aiProviders);
      await save({ id, apiKey: 'a-bad-key-0001' });
      expect(await testAiProvider(db, id, services, ping(db, actor.id))).toEqual({
        ok: false,
        error: 'auth_failed',
      });
      expect((await listAiProviders(db))[0]).toMatchObject({
        testedAt: null,
        testError: 'auth_failed',
      });
      // A wrong key is no reason to send a message: nothing was called.
      expect(await callRows(db)).toEqual([]);

      // No list of models: the test is a call, recorded and counted like any other.
      await save({ id, baseUrl: `${prefix}/nolist/v1`, apiKey: 'sk-live-third-0003' });
      fake.state.requests.length = 0;
      expect(await testAiProvider(db, id, services, ping(db, actor.id))).toEqual({
        ok: true,
        unlisted: [],
      });
      expect(fake.state.requests).toMatchObject([
        { name: 'nolist', call: 'models' },
        { name: 'nolist', call: 'complete', body: { max_tokens: AI_LIMITS.testOutputTokens } },
      ]);
      expect(await callRows(db)).toMatchObject([
        {
          purpose: 'test',
          actorId: actor.id,
          providerId: id,
          providerName: 'Gateway',
          model: 'gpt-6.2-sol',
          status: 'ok',
          inputTokens: FAKE_AI_USAGE.input,
          outputTokens: FAKE_AI_USAGE.output,
          priced: true,
        },
      ]);

      // A model that only thought gave tokens and no text: the provider works.
      await save({ id, baseUrl: `${prefix}/quiet/v1`, apiKey: 'sk-live-third-0003' });
      expect(await testAiProvider(db, id, services, ping(db, actor.id))).toMatchObject({
        ok: true,
      });
      // A model the provider does not have fails the test that has to ask it.
      await save({
        id,
        baseUrl: `${prefix}/nolist/v1`,
        apiKey: 'sk-live-third-0003',
        models: [{ id: 'missing-model', input: '', output: '' }],
      });
      expect(await testAiProvider(db, id, services, ping(db, actor.id))).toEqual({
        ok: false,
        error: 'model_not_found',
      });
      expect((await listAiProviders(db))[0]).toMatchObject({ testError: 'model_not_found' });
      await removeAiProvider(db, id, actor);
      await db.delete(schema.aiCalls);
      await db.delete(schema.aiSpend);
    });

    it('does not let a test speak for a key that was replaced meanwhile', async () => {
      const { id } = await save({ name: 'Racing' });
      const result = testAiProvider(db, id, services, async () => ({ ok: true }));
      // The list is being asked; another key is saved before the answer is stored.
      const slow: AiServices = {
        ...services,
        transport: async (asked) => {
          await save({ id, name: 'Racing', apiKey: 'sk-live-other-9999' });
          return services.transport(asked);
        },
      };
      await result;
      expect(await refusal(testAiProvider(db, id, slow, async () => ({ ok: true })))).toBe(
        'changed_meanwhile',
      );
      expect((await listAiProviders(db))[0]).toMatchObject({ keyTail: '9999', testedAt: null });
      await removeAiProvider(db, id, actor);
      expect(await refusal(removeAiProvider(db, id, actor))).toBe('not_found');
    });

    it('keeps names apart and stops at ten providers', async () => {
      const ids: string[] = [];
      for (let n = 1; n <= AI_LIMITS.providers; n++) {
        ids.push((await save({ name: `Provider ${n}` })).id);
      }
      expect(await refusal(save({ name: 'One more' }))).toBe('too_many_providers');
      expect(await refusal(save({ id: ids[0]!, name: 'provider 2', apiKey: '' }))).toBe(
        'name_taken',
      );
      // Its own name in another case is no clash.
      await save({ id: ids[0]!, name: 'PROVIDER 1', apiKey: '' });
      for (const id of ids) await removeAiProvider(db, id, actor);
      expect(await listAiProviders(db)).toEqual([]);
    });

    it('takes only tested providers as defaults, and clears a default that lost its model', async () => {
      const a = await tested(db, actor, {
        name: 'A',
        models: [
          { id: 'gpt-6.2-sol', input: '', output: '' },
          { id: 'fake-model', input: '', output: '' },
        ],
      });
      const { id: b } = await save({ name: 'B' });
      const choose = (writing: string, translation: string) =>
        saveAiDefaults(db, { writing, translation }, actor);
      expect(await refusal(choose(`${b}:gpt-6.2-sol`, ''))).toBe('invalid_default');
      expect(await refusal(choose(`${a}:not-registered`, ''))).toBe('invalid_default');
      expect(await refusal(choose('nonsense', ''))).toBe('invalid_default');
      expect(await choose(`${a}:gpt-6.2-sol`, `${a}:fake-model`)).toEqual({
        writing: { providerId: a, model: 'gpt-6.2-sol' },
        translation: { providerId: a, model: 'fake-model' },
      });
      expect((await listAudit(db, { limit: 1 }))[0]).toMatchObject({
        action: 'ai.defaults',
        targetId: AI_DEFAULTS_KEY,
      });
      // Saving the same again is not logged.
      const before = (await listAudit(db, { limit: 1 }))[0]!.id;
      await choose(`${a}:gpt-6.2-sol`, `${a}:fake-model`);
      expect((await listAudit(db, { limit: 1 }))[0]!.id).toBe(before);

      // The model translation uses is taken off the provider: that default goes, the other stays.
      expect(
        await save({
          id: a,
          name: 'A',
          apiKey: '',
          models: [{ id: 'gpt-6.2-sol', input: '', output: '' }],
        }),
      ).toMatchObject({ defaultsDropped: ['translation'] });
      expect(await readAiDefaults(db)).toEqual({
        writing: { providerId: a, model: 'gpt-6.2-sol' },
        translation: null,
      });

      // A new key: the default stays, but nothing is called until the test passed again.
      expect(await save({ id: a, name: 'A', apiKey: 'sk-live-newer-0005' })).toMatchObject({
        defaultsDropped: [],
      });
      expect((await readAiDefaults(db)).writing).toEqual({ providerId: a, model: 'gpt-6.2-sol' });
      fake.state.requests.length = 0;
      expect(await aiComplete(db, services, write())).toEqual({
        ok: false,
        error: 'provider_untested',
      });
      expect(fake.state.requests).toEqual([]);
      expect(await aiProvidersCheck(db, new Date())).toMatchObject({
        status: 'warn',
        reasons: ['default_untested'],
        providers: 2,
        defaults: { writing: true, translation: false },
      });

      // The provider goes: so does the default that named it.
      expect(await removeAiProvider(db, a, actor)).toEqual({ defaultsDropped: ['writing'] });
      expect(await readAiDefaults(db)).toEqual({ writing: null, translation: null });
      expect((await listAudit(db, { limit: 1 }))[0]).toMatchObject({
        action: 'ai.provider_delete',
        details: { name: 'A', defaultsDropped: ['writing'] },
      });
      await removeAiProvider(db, b, actor);
    });
  });

  describe('import from citation monitoring', () => {
    let db: Database;
    let actor: { id: string; ip: string };
    const geoAdapters = Object.fromEntries(
      GEO_ENGINES.map((key) => [
        key,
        {
          key,
          test: async () => ({ ok: true }),
          ask: async () => ({ ok: false, error: 'unavailable' }),
        } as unknown as GeoEngine,
      ]),
    ) as Record<GeoEngineKey, GeoEngine>;
    const geoServices = {
      encryptionKey,
      endpoints: geoEndpoints('http://engines.test'),
      adapters: geoAdapters,
    };
    const engine = async (key: GeoEngineKey, apiKey: string, test = true) => {
      await saveGeoEngine(
        db,
        { engine: key, apiKey, model: '', input: '', output: '', search: '' },
        actor,
        encryptionKey,
      );
      if (test) await testGeoEngine(db, key, geoServices);
    };
    const bring = (key: string, insightsActive = true) =>
      importAiProvider(db, key, insightsActive, actor, services);

    beforeAll(async () => {
      ({ db, actor } = await instance('ai_import'));
    });

    it('offers the tested engines that have a chat interface, while the dashboards are on', async () => {
      expect(await aiImportable(db, true)).toEqual([]);
      await engine('openai', 'sk-monitor-openai-AAAA');
      await engine('anthropic', 'sk-monitor-claude-BBBB');
      await engine('perplexity', 'pplx-monitor-key-CCCC');
      await engine('deepseek', 'sk-monitor-deep-DDDD', false);
      expect(await aiImportable(db, true)).toEqual([
        {
          engine: 'openai',
          name: 'OpenAI',
          keyTail: 'AAAA',
          model: 'gpt-6.2-sol',
          providerId: null,
        },
        {
          engine: 'anthropic',
          name: 'Anthropic',
          keyTail: 'BBBB',
          model: 'claude-opus-5-6',
          providerId: null,
        },
      ]);
      expect(JSON.stringify(await aiImportable(db, true))).not.toContain('sk-monitor');
      // The dashboards module is off: nothing of it is offered or taken.
      expect(await aiImportable(db, false)).toEqual([]);
      expect(await refusal(bring('openai', false))).toBe('not_importable');
      expect(await refusal(bring('perplexity'))).toBe('not_importable');
      expect(await refusal(bring('deepseek'))).toBe('not_importable');
      expect(await refusal(bring('gemini'))).toBe('not_importable');
      expect(await refusal(bring('bing'))).toBe('not_importable');
      expect(await listAiProviders(db)).toEqual([]);
    });

    it('copies the key into a provider of its own, which then passes its test', async () => {
      const { id } = await bring('openai');
      const [view] = await listAiProviders(db);
      expect(view).toMatchObject({
        id,
        name: 'OpenAI',
        kind: 'openai',
        // The official address, here its stand-in.
        baseUrl: `${prefix}/openai/v1`,
        keyTail: 'AAAA',
        models: [{ id: 'gpt-6.2-sol', prices: { input: 2, output: 10 } }],
        importedFrom: 'openai',
        testedAt: null,
      });
      // A copy, encrypted anew: not the engine's stored value.
      const [row] = await db.select().from(schema.aiProviders).where(eq(schema.aiProviders.id, id));
      const stored = (await storedGeo(db)).engines.openai!;
      expect(row!.secret).not.toBe(stored.secret);
      expect(decrypt(row!.secret, encryptionKey)).toBe('sk-monitor-openai-AAAA');
      expect((await listAudit(db, { limit: 1 }))[0]).toMatchObject({
        action: 'ai.provider_import',
        targetId: id,
        details: { name: 'OpenAI', engine: 'openai', model: 'gpt-6.2-sol' },
      });
      expect(JSON.stringify(await listAudit(db, { limit: 20 }))).not.toContain('sk-monitor');

      expect(await testAiProvider(db, id, services, ping(db, actor.id))).toEqual({
        ok: true,
        unlisted: [],
      });
      expect(fake.state.requests).toMatchObject([
        { name: 'openai', call: 'models', key: 'sk-monitor-openai-AAAA' },
      ]);
      expect(await refusal(bring('openai'))).toBe('already_imported');
      expect((await aiImportable(db, true))[0]).toMatchObject({ engine: 'openai', providerId: id });

      // Anthropic comes with its own interface and address.
      const second = await bring('anthropic');
      expect((await listAiProviders(db))[1]).toMatchObject({
        id: second.id,
        name: 'Anthropic',
        kind: 'anthropic',
        baseUrl: `${prefix}/anthropic/v1`,
        importedFrom: 'anthropic',
      });
      expect(await testAiProvider(db, second.id, services, ping(db, actor.id))).toMatchObject({
        ok: true,
      });
      expect(fake.state.requests.at(-1)).toMatchObject({
        name: 'anthropic',
        interface: 'anthropic',
        key: 'sk-monitor-claude-BBBB',
      });
    });

    it('uses the official addresses where no stand-in is set', async () => {
      const { db: other, actor: owner } = await instance('ai_import_official');
      await saveGeoEngine(
        other,
        {
          engine: 'gemini',
          apiKey: 'gm-monitor-key-EEEE',
          model: '',
          input: '',
          output: '',
          search: '',
        },
        owner,
        encryptionKey,
      );
      await testGeoEngine(other, 'gemini', geoServices);
      await saveGeoEngine(
        other,
        {
          engine: 'deepseek',
          apiKey: 'sk-monitor-deep-FFFF',
          model: '',
          input: '',
          output: '',
          search: '',
        },
        owner,
        encryptionKey,
      );
      await testGeoEngine(other, 'deepseek', geoServices);
      // A provider that happens to be called like the engine does not stand in the way.
      await saveAiProvider(
        other,
        provider({ name: 'deepseek', baseUrl: 'https://llm.example.com/v1' }),
        owner,
        { encryptionKey },
      );
      for (const key of ['gemini', 'deepseek']) {
        await importAiProvider(other, key, true, owner, { encryptionKey });
      }
      expect(
        (await listAiProviders(other)).map((p) => [p.name, p.kind, p.baseUrl, p.models[0]!.id]),
      ).toEqual([
        ['deepseek', 'openai', 'https://llm.example.com/v1', 'gpt-6.2-sol'],
        [
          'Google Gemini',
          'openai',
          'https://generativelanguage.googleapis.com/v1beta/openai',
          'gemini-helium',
        ],
        ['DeepSeek (2)', 'openai', 'https://api.deepseek.com', 'deepseek-v4-pro'],
      ]);
    });

    it('leaves provider and engine independent, until the key is imported again', async () => {
      const [openai] = await listAiProviders(db);
      const id = openai!.id;
      await saveAiDefaults(db, { writing: `${id}:gpt-6.2-sol`, translation: '' }, actor);
      const geoMonth = await geoMonthSpend(db, monthOf(new Date()));

      // The engine gets another key: the provider goes on with the one it has.
      await engine('openai', 'sk-monitor-openai-NEW2');
      expect((await listAiProviders(db))[0]).toMatchObject({ keyTail: 'AAAA' });
      expect((await listAiProviders(db))[0]!.testedAt).not.toBeNull();
      fake.state.requests.length = 0;
      expect(await aiComplete(db, services, write())).toMatchObject({ ok: true });
      expect(fake.state.requests).toMatchObject([{ key: 'sk-monitor-openai-AAAA' }]);
      // What writing costs is counted on its own, not against monitoring's limit.
      expect(await geoMonthSpend(db, monthOf(new Date()))).toEqual(geoMonth);
      expect((await aiLedger.monthSpend(db, monthOf(new Date()))).spentMicros).toBe(4000);

      // "Import again" brings the new key over; the rest of the provider stays, the test is due.
      await saveAiProvider(
        db,
        provider({
          id,
          name: 'OpenAI for writing',
          baseUrl: `${prefix}/openai/v1`,
          apiKey: '',
          models: [
            { id: 'gpt-6.2-sol', input: '', output: '' },
            { id: 'fake-model', input: '1', output: '2' },
          ],
        }),
        actor,
        services,
      );
      await reimportAiProvider(db, id, true, actor, services);
      const [again] = await listAiProviders(db);
      expect(again).toMatchObject({
        name: 'OpenAI for writing',
        keyTail: 'NEW2',
        importedFrom: 'openai',
        testedAt: null,
      });
      expect(again!.models.map((m) => m.id)).toEqual(['gpt-6.2-sol', 'fake-model']);
      expect((await readAiDefaults(db)).writing).toEqual({ providerId: id, model: 'gpt-6.2-sol' });
      expect((await listAudit(db, { limit: 1 }))[0]).toMatchObject({
        action: 'ai.provider_reimport',
        details: { name: 'OpenAI for writing', engine: 'openai' },
      });
      expect(await testAiProvider(db, id, services, ping(db, actor.id))).toMatchObject({
        ok: true,
      });
      expect(fake.state.requests.at(-1)).toMatchObject({ key: 'sk-monitor-openai-NEW2' });

      // The engine is removed from monitoring: the provider keeps its key and goes on working.
      await removeGeoEngine(db, 'openai', actor);
      expect((await storedGeo(db)).engines.openai).toBeUndefined();
      expect(await aiComplete(db, services, write())).toMatchObject({ ok: true });
      expect(fake.state.requests.at(-1)).toMatchObject({ key: 'sk-monitor-openai-NEW2' });
      expect(await refusal(reimportAiProvider(db, id, true, actor, services))).toBe(
        'not_importable',
      );
      // And the other way round: deleting the provider leaves the engine as it is.
      const anthropic = (await listAiProviders(db))[1]!;
      await removeAiProvider(db, anthropic.id, actor);
      expect((await storedGeo(db)).engines.anthropic).toMatchObject({ keyTail: 'BBBB' });
      expect((await storedGeo(db)).engines.anthropic!.testedAt).not.toBeNull();
      // Gone, it can be imported once more.
      expect((await aiImportable(db, true)).map((e) => [e.engine, e.providerId])).toEqual([
        ['anthropic', null],
      ]);

      const manual = await saveAiProvider(db, provider({ name: 'Manual' }), actor, services);
      expect(await refusal(reimportAiProvider(db, manual.id, true, actor, services))).toBe(
        'not_imported',
      );
      expect(
        await refusal(
          reimportAiProvider(db, '00000000-0000-4000-8000-00000000abcd', true, actor, services),
        ),
      ).toBe('not_found');
    });

    // Review A2 (docs/adr/0081): an imported provider that was pointed somewhere else is a
    // provider typed by hand from then on; the engine's key is never copied onto it again.
    it('never copies the engine’s key onto a provider that was moved to another address', async () => {
      ({ db, actor } = await instance('ai_import_moved'));
      await engine('openai', 'sk-monitor-openai-AAAA');
      await engine('anthropic', 'sk-monitor-claude-BBBB');
      const { id } = await bring('openai');
      await saveAiProvider(
        db,
        provider({
          id,
          name: 'OpenAI',
          baseUrl: `${prefix}/elsewhere/v1`,
          apiKey: 'sk-typed-for-elsewhere-ZZZZ',
        }),
        actor,
        services,
      );
      expect((await listAiProviders(db))[0]).toMatchObject({ importedFrom: null, keyTail: 'ZZZZ' });
      expect(await refusal(reimportAiProvider(db, id, true, actor, services))).toBe('not_imported');
      // The engine is free to be imported again, as a provider of its own.
      expect((await aiImportable(db, true)).map((e) => [e.engine, e.providerId])).toEqual([
        ['openai', null],
        ['anthropic', null],
      ]);

      // A row that still carries the mark although its address is not the engine's (written
      // before this check existed): refused all the same.
      await db
        .update(schema.aiProviders)
        .set({ source: { engine: 'openai', importedAt: new Date().toISOString() } })
        .where(eq(schema.aiProviders.id, id));
      expect(await refusal(reimportAiProvider(db, id, true, actor, services))).toBe('not_imported');
      await testAiProvider(db, id, services, ping(db, actor.id));
      expect(fake.state.requests.map((r) => r.key)).not.toContain('sk-monitor-openai-AAAA');
      expect((await listAiProviders(db))[0]).toMatchObject({ keyTail: 'ZZZZ' });

      // Another interface at the same address counts as moved too.
      const claude = await bring('anthropic');
      await db
        .update(schema.aiProviders)
        .set({ kind: 'openai' })
        .where(eq(schema.aiProviders.id, claude.id));
      expect(await refusal(reimportAiProvider(db, claude.id, true, actor, services))).toBe(
        'not_imported',
      );
    });
  });

  describe('calls, cost and the monthly limit', () => {
    let db: Database;
    let actor: { id: string; ip: string };
    let id: string;
    beforeAll(async () => {
      ({ db, actor } = await instance('ai_calls'));
      id = await tested(db, actor, {
        models: [
          { id: 'gpt-6.2-sol', input: '', output: '' },
          { id: 'fake-model', input: '', output: '' },
          { id: 'missing-model', input: '1', output: '1' },
        ],
      });
    });
    const month = () => monthOf(new Date());
    const fast = { retryDelayMs: 0 };

    it('has nothing to call until a default is chosen', async () => {
      expect(await aiComplete(db, services, write())).toEqual({
        ok: false,
        error: 'not_configured',
      });
      // The connection test always names its provider.
      expect(await aiComplete(db, services, write({ purpose: 'test' }))).toEqual({
        ok: false,
        error: 'not_configured',
      });
      expect(
        await aiComplete(
          db,
          services,
          write({ target: { providerId: id, model: 'not-registered' } }),
        ),
      ).toEqual({ ok: false, error: 'not_configured' });
      expect(
        await aiComplete(
          db,
          services,
          write({
            target: { providerId: '00000000-0000-4000-8000-00000000abcd', model: 'gpt-6.2-sol' },
          }),
        ),
      ).toEqual({ ok: false, error: 'not_configured' });
      expect(
        await aiComplete(
          db,
          { ...services, encryptionKey: Buffer.alloc(32, 1) },
          write({ target: { providerId: id, model: 'gpt-6.2-sol' } }),
        ),
      ).toEqual({ ok: false, error: 'key_unreadable' });
      expect(await callRows(db)).toEqual([]);
      expect(fake.state.requests).toEqual([]);
    });

    it('calls the default of the task and records model, tokens and estimated cost, never the text', async () => {
      await saveAiDefaults(
        db,
        { writing: `${id}:gpt-6.2-sol`, translation: `${id}:fake-model` },
        actor,
      );
      const result = await aiComplete(db, services, write({ actorId: actor.id }));
      expect(result).toMatchObject({
        ok: true,
        text: 'Echo: Draft an outline about pumps.',
        truncated: false,
        usage: { inputTokens: 1000, outputTokens: 200 },
        // 1000 × $2 + 200 × $10 per million.
        costMicros: 4000,
        priced: true,
        providerId: id,
        providerName: 'Gateway',
        model: 'gpt-6.2-sol',
      });
      expect(fake.state.requests).toMatchObject([
        {
          name: 'custom',
          call: 'complete',
          model: 'gpt-6.2-sol',
          body: {
            messages: [
              { role: 'system', content: 'You write for a company blog.' },
              { role: 'user', content: 'Draft an outline about pumps.' },
            ],
            max_tokens: AI_LIMITS.maxOutputTokens,
          },
        },
      ]);
      const [row] = await callRows(db);
      expect(row).toMatchObject({
        id: result.ok ? result.callId : '',
        month: month(),
        purpose: 'writing',
        actorId: actor.id,
        providerId: id,
        providerName: 'Gateway',
        providerKind: 'openai',
        model: 'gpt-6.2-sol',
        status: 'ok',
        error: null,
        inputTokens: 1000,
        outputTokens: 200,
        costMicros: 4000,
        priced: true,
      });
      expect(row!.durationMs).toBeGreaterThanOrEqual(0);
      // Neither what was sent nor what was answered is kept anywhere.
      const everything = JSON.stringify([
        await callRows(db),
        await db.select().from(schema.aiSpend),
        await listAudit(db, { limit: 50 }),
      ]);
      expect(everything).not.toContain('pumps');
      expect(everything).not.toContain('company blog');
      expect(everything).not.toContain('sk-live');
      expect(await aiLedger.monthSpend(db, month())).toEqual({
        month: month(),
        spentMicros: 4000,
        reservedMicros: 0,
      });
    });

    it('lets a caller ask for fewer tokens and name another model; an unpriced model is called and flagged', async () => {
      const result = await aiComplete(
        db,
        services,
        write({
          purpose: 'translation',
          maxOutputTokens: 900,
          messages: [{ role: 'user', content: 'a long text' }],
        }),
      );
      // `fake-model` is in no price list and has no entered price.
      expect(result).toMatchObject({
        ok: true,
        truncated: true,
        model: 'fake-model',
        costMicros: 0,
        priced: false,
      });
      expect(fake.state.requests.at(-1)).toMatchObject({
        model: 'fake-model',
        body: { max_tokens: 900 },
      });
      expect((await callRows(db))[0]).toMatchObject({
        purpose: 'translation',
        actorId: null,
        model: 'fake-model',
        status: 'ok',
        inputTokens: 1000,
        outputTokens: 200,
        costMicros: 0,
        reservedMicros: 0,
        priced: false,
      });
      // Its cost is unknown, so nothing is added to the month.
      expect((await aiLedger.monthSpend(db, month())).spentMicros).toBe(4000);
      // Never more than the ceiling, whatever is asked for.
      await aiComplete(db, services, write({ maxOutputTokens: 10_000_000 }));
      expect(fake.state.requests.at(-1)).toMatchObject({
        body: { max_tokens: AI_LIMITS.maxOutputTokens },
      });
    });

    it('records refusals and failures, asks once more when the provider is busy, and bills what was used', async () => {
      const spentBefore = (await aiLedger.monthSpend(db, month())).spentMicros;
      expect(
        await aiComplete(
          db,
          services,
          write({ messages: [{ role: 'user', content: 'please refuse' }] }),
        ),
      ).toMatchObject({ ok: false, error: 'refused' });
      // The provider read the prompt before declining: the input is estimated.
      expect((await callRows(db))[0]).toMatchObject({
        status: 'failed',
        error: 'refused',
        inputTokens: 1000,
        outputTokens: 0,
        costMicros: 2000,
      });

      fake.state.requests.length = 0;
      fake.state.down.add('custom');
      expect(await aiComplete(db, services, write(), fast)).toMatchObject({
        ok: false,
        error: 'unavailable',
      });
      expect(fake.state.requests).toHaveLength(2);
      fake.state.down.clear();
      fake.state.busy.add('custom');
      fake.state.requests.length = 0;
      expect(await aiComplete(db, services, write(), fast)).toMatchObject({
        ok: false,
        error: 'rate_limited',
      });
      expect(fake.state.requests).toHaveLength(2);
      fake.state.busy.clear();

      // What will not get better is not asked twice.
      fake.state.noCredit.add('custom');
      fake.state.requests.length = 0;
      expect(await aiComplete(db, services, write(), fast)).toMatchObject({
        ok: false,
        error: 'billing',
      });
      expect(fake.state.requests).toHaveLength(1);
      fake.state.noCredit.clear();
      expect(
        await aiComplete(
          db,
          services,
          write({ target: { providerId: id, model: 'missing-model' } }),
          fast,
        ),
      ).toMatchObject({ ok: false, error: 'model_not_found' });
      expect((await callRows(db))[0]).toMatchObject({
        model: 'missing-model',
        status: 'failed',
        error: 'model_not_found',
        costMicros: 0,
        priced: true,
      });
      // Only the refusal cost anything, and nothing is left set aside.
      expect(await aiLedger.monthSpend(db, month())).toMatchObject({
        spentMicros: spentBefore + 2000,
        reservedMicros: 0,
      });

      // The second try can be the one that answers.
      let n = 0;
      const flaky: AiServices = {
        ...services,
        transport: async (asked) =>
          ++n === 1 ? { kind: 'http', status: 503, body: {} } : services.transport(asked),
      };
      expect(await aiComplete(db, flaky, write(), fast)).toMatchObject({ ok: true });
      expect(n).toBe(2);
    });

    it('counts a call that timed out as spent in full, and one that throws as unreachable', async () => {
      const before = (await aiLedger.monthSpend(db, month())).spentMicros;
      const silent: AiServices = {
        ...services,
        transport: async () => ({ kind: 'failed', error: 'timeout' }),
      };
      const result = await aiComplete(db, silent, write({ maxOutputTokens: 100 }), fast);
      expect(result).toMatchObject({ ok: false, error: 'timeout' });
      const [row] = await callRows(db);
      expect(row).toMatchObject({ status: 'failed', error: 'timeout' });
      // The provider may have worked on it: the whole reservation counts.
      expect(row!.costMicros).toBe(row!.reservedMicros);
      expect(row!.costMicros).toBe(
        aiCostMicros(
          { input: 2, output: 10 },
          {
            inputTokens: aiTokenCeiling([
              'You write for a company blog.',
              'Draft an outline about pumps.',
            ]),
            outputTokens: 100,
          },
        ),
      );
      expect(await aiLedger.monthSpend(db, month())).toMatchObject({
        spentMicros: before + row!.costMicros,
        reservedMicros: 0,
      });
      const broken: AiServices = {
        ...services,
        transport: async () => {
          throw new Error('socket hang up');
        },
      };
      expect(await aiComplete(db, broken, write(), fast)).toMatchObject({
        ok: false,
        error: 'unreachable',
      });
      expect((await aiLedger.monthSpend(db, month())).reservedMicros).toBe(0);
    });

    it('refuses at the monthly limit before anything is sent, says so, and lets unpriced models through', async () => {
      expect(await readAiConfig(db)).toEqual({ monthlyLimit: null });
      for (const value of ['0', '-5', 'ten', '10001', '1e2', '0.001']) {
        await expect(saveAiLimit(db, value, actor), value).rejects.toBeInstanceOf(
          InvalidInputError,
        );
      }
      const spent = (await aiLedger.monthSpend(db, month())).spentMicros;
      // One more full-length call would set 16,000 output tokens aside: about $0.16.
      const limit = Math.ceil(spent / 10_000) / 100 + 0.1;
      expect(await saveAiLimit(db, ` $${limit.toFixed(2)} `, actor)).toEqual({
        monthlyLimit: Number(limit.toFixed(2)),
      });
      expect((await listAudit(db, { limit: 1 }))[0]).toMatchObject({
        action: 'ai.update',
        targetId: 'ai',
        details: { changed: ['monthlyLimit'], monthlyLimit: Number(limit.toFixed(2)) },
      });
      expect((await exportInstanceConfig(db)).ai).toEqual({
        monthlyLimit: Number(limit.toFixed(2)),
      });

      fake.state.requests.length = 0;
      const refused = await aiComplete(db, services, write({ actorId: actor.id }));
      expect(refused).toMatchObject({ ok: false, error: 'cost_limit' });
      expect(fake.state.requests).toEqual([]);
      expect((await callRows(db))[0]).toMatchObject({
        id: refused.ok ? '' : refused.callId,
        purpose: 'writing',
        actorId: actor.id,
        status: 'failed',
        error: 'cost_limit',
        costMicros: 0,
        reservedMicros: 0,
        durationMs: 0,
      });
      expect(await aiLedger.monthSpend(db, month())).toMatchObject({
        spentMicros: spent,
        reservedMicros: 0,
      });
      // A shorter answer still fits under the limit.
      expect(await aiComplete(db, services, write({ maxOutputTokens: 500 }))).toMatchObject({
        ok: true,
      });
      // A model without a price cannot be held back by an amount.
      expect(await aiComplete(db, services, write({ purpose: 'translation' }))).toMatchObject({
        ok: true,
        priced: false,
      });
      // Not capped yet: there is room for small calls.
      expect(await aiProvidersCheck(db, new Date())).toMatchObject({ status: 'ok', reasons: [] });

      // The month's cost reaches the limit: said in the usage and in the system status.
      await saveAiLimit(db, '0.01', actor);
      const report = await aiUsageReport(db);
      expect(report).toMatchObject({ limitMicros: 10_000, capped: true });
      expect(await aiProvidersCheck(db, new Date())).toMatchObject({
        status: 'warn',
        reasons: ['cost_limit'],
        limitUsd: 0.01,
      });
      expect(await aiComplete(db, services, write({ maxOutputTokens: 1 }))).toMatchObject({
        ok: false,
        error: 'cost_limit',
      });
      // Another month starts at nothing.
      const next = new Date(Date.UTC(new Date().getUTCFullYear() + 1, 0, 15));
      await saveAiLimit(db, '1', actor);
      expect(await aiComplete(db, services, write(), { now: () => next })).toMatchObject({
        ok: true,
      });
      expect(await aiLedger.monthSpend(db, monthOf(next))).toMatchObject({ spentMicros: 4000 });
      await db.delete(schema.aiCalls).where(eq(schema.aiCalls.month, monthOf(next)));
      await db.delete(schema.aiSpend).where(eq(schema.aiSpend.month, monthOf(next)));

      // No limit again: calls are only recorded.
      expect(await saveAiLimit(db, '', actor)).toEqual({ monthlyLimit: null });
      expect(await aiComplete(db, services, write())).toMatchObject({ ok: true });
      expect((await aiUsageReport(db)).capped).toBe(false);
    });

    it('cannot pass the limit with calls made side by side', async () => {
      const spent = (await aiLedger.monthSpend(db, month())).spentMicros;
      // Room for exactly two of five calls that each set about $0.0101 aside.
      const each = aiCostMicros(
        { input: 2, output: 10 },
        {
          inputTokens: aiTokenCeiling([
            'You write for a company blog.',
            'Draft an outline about pumps.',
          ]),
          outputTokens: 1000,
        },
      );
      await db
        .update(schema.aiSpend)
        .set({ spentMicros: 1_000_000 - 2 * each - 10 })
        .where(eq(schema.aiSpend.month, month()));
      await saveAiLimit(db, '1', actor);
      const results = await Promise.all(
        Array.from({ length: 5 }, () =>
          aiComplete(db, services, write({ maxOutputTokens: 1000 }), fast),
        ),
      );
      expect(results.filter((r) => r.ok)).toHaveLength(2);
      expect(results.filter((r) => !r.ok && r.error === 'cost_limit')).toHaveLength(3);
      expect((await aiLedger.monthSpend(db, month())).reservedMicros).toBe(0);
      await db
        .update(schema.aiSpend)
        .set({ spentMicros: spent })
        .where(eq(schema.aiSpend.month, month()));
      await saveAiLimit(db, '', actor);
    });

    it('closes calls that never finished, and removes records after 90 days', async () => {
      const now = new Date();
      const [stale] = await db
        .insert(schema.aiCalls)
        .values({
          month: month(),
          startedAt: new Date(now.getTime() - (AI_LIMITS.staleMinutes + 1) * 60_000),
          purpose: 'writing',
          providerId: id,
          providerName: 'Gateway',
          providerKind: 'openai',
          model: 'gpt-6.2-sol',
          reservedMicros: 7000,
          priced: true,
        })
        .returning();
      const [recent] = await db
        .insert(schema.aiCalls)
        .values({
          month: month(),
          startedAt: new Date(now.getTime() - 60_000),
          purpose: 'writing',
          providerId: id,
          providerName: 'Gateway',
          providerKind: 'openai',
          model: 'gpt-6.2-sol',
          reservedMicros: 500,
          priced: true,
        })
        .returning();
      const before = await aiLedger.monthSpend(db, month());
      await db
        .update(schema.aiSpend)
        .set({ reservedMicros: 7500 })
        .where(eq(schema.aiSpend.month, month()));
      expect(await closeStaleAiCalls(db, now)).toBe(1);
      const one = async (callId: string) =>
        (await db.select().from(schema.aiCalls).where(eq(schema.aiCalls.id, callId)))[0];
      expect(await one(stale!.id)).toMatchObject({
        status: 'failed',
        error: 'timeout',
        costMicros: 7000,
      });
      expect(await one(recent!.id)).toMatchObject({ status: 'running' });
      expect(await aiLedger.monthSpend(db, month())).toMatchObject({
        spentMicros: before.spentMicros + 7000,
        reservedMicros: 500,
      });
      // A running call does not count for or against the provider in the system status.
      expect(await aiProvidersCheck(db, now)).toMatchObject({ status: 'ok' });
      await db.delete(schema.aiCalls).where(eq(schema.aiCalls.id, recent!.id));
      await db
        .update(schema.aiSpend)
        .set({ reservedMicros: 0 })
        .where(eq(schema.aiSpend.month, month()));

      const count = (await callRows(db)).length;
      await db
        .update(schema.aiCalls)
        .set({ startedAt: new Date(now.getTime() - AI_LIMITS.callKeepDays * DAY - 60_000) })
        .where(eq(schema.aiCalls.id, stale!.id));
      expect(await cleanupAiCalls(db, now)).toBe(1);
      expect(await cleanupAiCalls(db, now)).toBe(0);
      expect(await callRows(db)).toHaveLength(count - 1);
      // The month's total is kept: the records are details, not the ledger.
      expect((await aiLedger.monthSpend(db, month())).spentMicros).toBe(before.spentMicros + 7000);
    });

    it('reports the month per model and the latest calls, with who made them', async () => {
      const report = await aiUsageReport(db);
      const spend = await aiLedger.monthSpend(db, month());
      expect(report).toMatchObject({
        month: month(),
        spentMicros: spend.spentMicros,
        reservedMicros: 0,
        limitMicros: null,
        capped: false,
        more: false,
      });
      const rows = await callRows(db);
      expect(report.calls).toHaveLength(rows.length);
      expect(report.calls.map((c) => c.id)).toEqual(rows.map((r) => r.id));
      expect(report.calls.find((c) => c.actor !== null)).toMatchObject({ actor: 'Owner' });
      const sol = report.models.find((m) => m.model === 'gpt-6.2-sol')!;
      const mine = rows.filter((r) => r.model === 'gpt-6.2-sol');
      expect(sol).toEqual({
        providerName: 'Gateway',
        model: 'gpt-6.2-sol',
        calls: mine.length,
        failed: mine.filter((r) => r.status === 'failed').length,
        inputTokens: mine.reduce((sum, r) => sum + r.inputTokens, 0),
        outputTokens: mine.reduce((sum, r) => sum + r.outputTokens, 0),
        costMicros: mine.reduce((sum, r) => sum + r.costMicros, 0),
        priced: true,
      });
      expect(report.models.find((m) => m.model === 'fake-model')).toMatchObject({
        costMicros: 0,
        priced: false,
      });
      expect(JSON.stringify(report)).not.toContain('sk-live');

      // Only the latest are listed; that there are more is said.
      await db.insert(schema.aiCalls).values(
        Array.from({ length: AI_LIMITS.callsListed }, (_, n) => ({
          month: '2020-01',
          startedAt: new Date(Date.now() - (n + 1) * 1000 - DAY),
          purpose: 'writing' as const,
          providerName: 'Old',
          providerKind: 'openai' as const,
          model: 'old-model',
          status: 'ok' as const,
          priced: true,
        })),
      );
      const long = await aiUsageReport(db);
      expect(long.calls).toHaveLength(AI_LIMITS.callsListed);
      expect(long.more).toBe(true);
      // Another month's calls are not in this month's totals.
      expect(long.models.find((m) => m.model === 'old-model')).toBeUndefined();
      await db.delete(schema.aiCalls).where(eq(schema.aiCalls.month, '2020-01'));
    });

    it('warns in the system status when a default provider turns the key, the credit or the permission down', async () => {
      expect(await aiProvidersCheck(db, new Date())).toMatchObject({
        status: 'ok',
        reasons: [],
        providers: 1,
        defaults: { writing: true, translation: true },
        limitUsd: null,
      });
      fake.state.noCredit.add('custom');
      await aiComplete(db, services, write(), fast);
      const check = await aiProvidersCheck(db, new Date());
      expect(check).toMatchObject({ status: 'warn', reasons: ['default_refused'] });
      // Rounded up to whole cents.
      const spend = await aiLedger.monthSpend(db, month());
      expect(check.spentUsd).toBe(Math.ceil(spend.spentMicros / 10_000) / 100);
      fake.state.noCredit.clear();
      // The limit's own refusal says nothing about the provider, and a later answer clears it.
      await saveAiLimit(db, '0.01', actor);
      await aiComplete(db, services, write(), fast);
      expect((await aiProvidersCheck(db, new Date())).reasons).toEqual([
        'default_refused',
        'cost_limit',
      ]);
      await saveAiLimit(db, '', actor);
      await aiComplete(db, services, write(), fast);
      expect(await aiProvidersCheck(db, new Date())).toMatchObject({ status: 'ok', reasons: [] });
      // A failure of a provider that is no default is that provider's matter.
      const other = await tested(db, actor, { name: 'Other', baseUrl: `${prefix}/other/v1` });
      fake.state.noCredit.add('other');
      await aiComplete(
        db,
        services,
        write({ target: { providerId: other, model: 'gpt-6.2-sol' } }),
        fast,
      );
      expect(await aiProvidersCheck(db, new Date())).toMatchObject({ status: 'ok', providers: 2 });
      // A deleted provider's records stay, without the link.
      await removeAiProvider(db, other, actor);
      expect((await callRows(db))[0]).toMatchObject({
        providerId: null,
        providerName: 'Other',
        error: 'billing',
      });
    });
  });

  // What the review of 1.3 found about money and call records (docs/adr/0081).
  describe('calls whose cost the provider does not tell', () => {
    let db: Database;
    let actor: { id: string; ip: string };
    const ids: Record<string, string> = {};
    const prices = { input: 2, output: 10 };
    const prompt = ['You write for a company blog.', 'Draft an outline about pumps.'];
    const month = () => monthOf(new Date());
    const fast = { retryDelayMs: 0 };
    const reservedFor = (maxOutputTokens: number) =>
      aiCostMicros(prices, { inputTokens: aiTokenCeiling(prompt), outputTokens: maxOutputTokens });
    const ask = (name: string, more: Partial<AiCallInput> = {}, with_ = services) =>
      aiComplete(
        db,
        with_,
        write({
          maxOutputTokens: 500,
          target: { providerId: ids[name]!, model: 'gpt-6.2-sol' },
          ...more,
        }),
        fast,
      );

    beforeAll(async () => {
      ({ db, actor } = await instance('ai_review_calls'));
      for (const name of ['custom', 'nousage', 'zerousage', 'nochoices', 'cutoff']) {
        ids[name] = await tested(db, actor, {
          name: `Gateway ${name}`,
          baseUrl: `${prefix}/${name}/v1`,
          models: [
            { id: 'gpt-6.2-sol', input: '', output: '' },
            { id: 'fake-model', input: '', output: '' },
          ],
        });
      }
    });

    it.each(['nousage', 'zerousage'])(
      'estimates the cost from the texts when an answer comes without usage (%s)',
      async (name) => {
        const before = await aiLedger.monthSpend(db, month());
        const result = await ask(name);
        const text = 'Echo: Draft an outline about pumps.';
        const usage = {
          inputTokens: aiTokenCeiling(prompt),
          outputTokens: Buffer.byteLength(text),
        };
        const cost = aiCostMicros(prices, usage);
        expect(cost).toBeGreaterThan(0);
        expect(cost).toBeLessThanOrEqual(reservedFor(500));
        expect(result).toMatchObject({ ok: true, text, usage, costMicros: cost, priced: true });
        expect((await callRows(db))[0]).toMatchObject({
          status: 'ok',
          ...usage,
          costMicros: cost,
          reservedMicros: reservedFor(500),
        });
        expect(await aiLedger.monthSpend(db, month())).toMatchObject({
          spentMicros: before.spentMicros + cost,
          reservedMicros: 0,
        });
      },
    );

    it('never estimates above what was set aside, and leaves an unpriced model at nothing', async () => {
      // One token is allowed, the answer is longer: the estimate stops at the allowance.
      const result = await ask('nousage', { maxOutputTokens: 1 });
      expect(result).toMatchObject({ ok: true, costMicros: reservedFor(1) });
      expect((await callRows(db))[0]).toMatchObject({
        outputTokens: 1,
        costMicros: reservedFor(1),
        reservedMicros: reservedFor(1),
      });
      const before = await aiLedger.monthSpend(db, month());
      expect(
        await ask('nousage', { target: { providerId: ids.nousage!, model: 'fake-model' } }),
      ).toMatchObject({ ok: true, costMicros: 0, priced: false });
      expect((await callRows(db))[0]).toMatchObject({ status: 'ok', costMicros: 0, priced: false });
      expect(await aiLedger.monthSpend(db, month())).toEqual(before);
    });

    it('holds a provider that never tells its usage to the monthly limit', async () => {
      const before = await aiLedger.monthSpend(db, month());
      // Room for exactly one call of this size.
      await db
        .update(schema.aiSpend)
        .set({ spentMicros: 1_000_000 - reservedFor(500) - 10 })
        .where(eq(schema.aiSpend.month, month()));
      await saveAiLimit(db, '1', actor);
      expect(await ask('nousage')).toMatchObject({ ok: true });
      expect(await ask('nousage')).toMatchObject({ ok: false, error: 'cost_limit' });
      await saveAiLimit(db, '', actor);
      await db
        .update(schema.aiSpend)
        .set({ spentMicros: before.spentMicros })
        .where(eq(schema.aiSpend.month, month()));
    });

    // The cap at what was set aside is for estimates only (docs/adr/0081, B8).
    it('counts the usage a provider reports in full, also beyond what was set aside', async () => {
      const result = await ask('custom', { maxOutputTokens: 1 });
      expect(result).toMatchObject({ ok: true });
      const [row] = await callRows(db);
      const reported = aiCostMicros(prices, {
        inputTokens: row!.inputTokens,
        outputTokens: row!.outputTokens,
      });
      expect(reported).toBeGreaterThan(row!.reservedMicros);
      expect(row).toMatchObject({ status: 'ok', costMicros: reported });
    });

    it.each([
      ['cutoff', 'the answer broke off or is not JSON'],
      ['nochoices', 'the answer holds no choice'],
    ])('counts all that was set aside when %s failed after it was sent: %s', async (name) => {
      for (const kind of ['openai', 'anthropic'] as const) {
        const before = await aiLedger.monthSpend(db, month());
        const provider = await aiProviderWithKey(db, ids[name]!, encryptionKey);
        if (typeof provider === 'string') throw new Error(provider);
        const result = await aiComplete(
          db,
          services,
          write({
            maxOutputTokens: 500,
            target: { providerId: provider.id, model: 'gpt-6.2-sol' },
          }),
          { ...fast, provider: { ...provider, kind } },
        );
        expect(result, kind).toMatchObject({ ok: false, error: 'invalid_response' });
        expect((await callRows(db))[0], kind).toMatchObject({
          status: 'failed',
          error: 'invalid_response',
          costMicros: reservedFor(500),
          reservedMicros: reservedFor(500),
        });
        expect(await aiLedger.monthSpend(db, month()), kind).toMatchObject({
          spentMicros: before.spentMicros + reservedFor(500),
          reservedMicros: 0,
        });
      }
    });

    it('counts an answer over the size limit the same way, and nothing where nothing was sent', async () => {
      const before = await aiLedger.monthSpend(db, month());
      // What the checked transport makes of a 2xx body it could not read as a JSON object.
      const unread: AiServices = {
        ...services,
        transport: async () => ({ kind: 'http', status: 0, body: null }),
      };
      expect(await ask('custom', {}, unread)).toMatchObject({
        ok: false,
        error: 'invalid_response',
      });
      expect((await callRows(db))[0]).toMatchObject({ costMicros: reservedFor(500) });
      for (const error of ['unreachable', 'address_not_allowed'] as const) {
        const unsent: AiServices = {
          ...services,
          transport: async () => ({ kind: 'failed', error }),
        };
        expect(await ask('custom', {}, unsent)).toMatchObject({ ok: false, error });
        expect((await callRows(db))[0]).toMatchObject({ status: 'failed', error, costMicros: 0 });
      }
      // A proper refusal by status is not billed either.
      for (const status of [401, 403, 404, 429, 503]) {
        const refusing: AiServices = {
          ...services,
          transport: async () => ({ kind: 'http', status, body: {} }),
        };
        expect(await ask('custom', {}, refusing)).toMatchObject({ ok: false });
        expect((await callRows(db))[0], String(status)).toMatchObject({ costMicros: 0 });
      }
      expect(await aiLedger.monthSpend(db, month())).toMatchObject({
        spentMicros: before.spentMicros + reservedFor(500),
        reservedMicros: 0,
      });
    });

    it('sets nothing aside when the call record cannot be written, and does not throw', async () => {
      const before = await aiLedger.monthSpend(db, month());
      const rows = (await callRows(db)).length;
      fake.state.requests.length = 0;
      // Nobody has this id: the record's reference to the account fails.
      const nobody = '00000000-0000-4000-8000-00000000abcd';
      for (const model of ['gpt-6.2-sol', 'fake-model']) {
        const result = await ask('custom', {
          actorId: nobody,
          target: { providerId: ids.custom!, model },
        });
        expect(result, model).toEqual({ ok: false, error: 'unavailable' });
      }
      expect(fake.state.requests).toEqual([]);
      expect(await callRows(db)).toHaveLength(rows);
      expect(await aiLedger.monthSpend(db, month())).toEqual(before);
      // The same when the limit turns the call down: the refusal cannot be recorded either.
      await saveAiLimit(db, '0.01', actor);
      await db
        .update(schema.aiSpend)
        .set({ spentMicros: 10_000 })
        .where(eq(schema.aiSpend.month, month()));
      expect(await ask('custom', { actorId: nobody })).toEqual({ ok: false, error: 'unavailable' });
      await saveAiLimit(db, '', actor);
      await db
        .update(schema.aiSpend)
        .set({ spentMicros: before.spentMicros })
        .where(eq(schema.aiSpend.month, month()));
      expect(await aiLedger.monthSpend(db, month())).toMatchObject({ reservedMicros: 0 });
    });

    it('closes the unfinished calls of unpriced models in the daily clean-up', async () => {
      const now = new Date();
      const [stale] = await db
        .insert(schema.aiCalls)
        .values({
          month: month(),
          startedAt: new Date(now.getTime() - (AI_LIMITS.staleMinutes + 1) * 60_000),
          purpose: 'translation',
          providerId: ids.custom!,
          providerName: 'Gateway custom',
          providerKind: 'openai',
          model: 'fake-model',
          priced: false,
        })
        .returning();
      // A call of an unpriced model does not look for unfinished ones.
      expect(
        await ask('custom', { target: { providerId: ids.custom!, model: 'fake-model' } }),
      ).toMatchObject({ ok: true, priced: false });
      const one = async () =>
        (await db.select().from(schema.aiCalls).where(eq(schema.aiCalls.id, stale!.id)))[0];
      expect(await one()).toMatchObject({ status: 'running' });
      const before = await aiLedger.monthSpend(db, month());
      expect(await cleanupAiCalls(db, now)).toBe(0);
      expect(await one()).toMatchObject({ status: 'failed', error: 'timeout', costMicros: 0 });
      expect(await aiLedger.monthSpend(db, month())).toEqual(before);
    });

    it('refuses a model with one price only', async () => {
      const save = (input: string, output: string, id = 'my-model') =>
        saveAiProvider(
          db,
          provider({ name: 'Half priced', models: [{ id, input, output }] }),
          actor,
          services,
        );
      expect(await refusal(save('1.5', ''))).toBe('price_pair');
      expect(await refusal(save('', ' $6 '))).toBe('price_pair');
      // Also for a model of the built-in list: half an entry is a mistake, not a choice.
      expect(await refusal(save('3', '', 'gpt-6.2-sol'))).toBe('price_pair');
      // A wrong number is said first.
      expect(await refusal(save('ten', ''))).toBe('invalid_prices');
      expect((await listAiProviders(db)).map((p) => p.name)).not.toContain('Half priced');
      const { id } = await save('', '');
      await saveAiProvider(
        db,
        provider({
          id,
          name: 'Half priced',
          apiKey: '',
          models: [{ id: 'my-model', input: '0', output: '6' }],
        }),
        actor,
        services,
      );
      expect((await listAiProviders(db)).find((p) => p.id === id)!.models).toMatchObject([
        { id: 'my-model', input: 0, output: 6 },
      ]);
      await removeAiProvider(db, id, actor);
    });
  });

  // Chapter 29 and chapter 4, "模块开关": an instance that comes from 1.2 has the preset's switch
  // for `ai` stored from before the module existed. The migration of 1.3 switches it off once
  // and says so in the audit log; the admin's first switch is the module's first time on.
  describe('upgrade from 1.2', () => {
    const upgrade = async (pool: ReturnType<typeof createPool>) => {
      const file = join(migrations, 'core', '0013_ai_starts_off.sql');
      for (const statement of (await readFile(file, 'utf8')).split('--> statement-breakpoint')) {
        await pool.query(statement);
      }
    };
    /** The modules of 1.2: everything but ai. */
    const v12 = () => {
      const old = new ModuleRegistry();
      for (const module of registry.all()) if (module.id !== 'ai') old.register(module);
      return old;
    };
    const switchAudits = async (db: Database) =>
      (await listAudit(db, { limit: 100 })).filter(
        (entry) => entry.targetId === 'ai' && entry.action.startsWith('site.module_'),
      );
    const row = async (db: Database) =>
      (
        await db
          .select()
          .from(schema.instanceModules)
          .where(eq(schema.instanceModules.moduleId, 'ai'))
      )[0];

    it('switches the module off once, audited, and leaves the first switch to the admin', async () => {
      const { pool, db, actor } = await instance('ai_upgrade', 'corporate', v12());
      // As 1.2 left it: stored on by the preset, never active, the editor without its permission.
      expect(await enabledOptionalModules(db)).toContain('ai');
      expect(await row(db)).toMatchObject({ enabled: true, editorGrantedAt: null });
      expect(await editorPermissions(db)).not.toContain(AI_USE);
      const others = (await enabledOptionalModules(db)).filter((m) => m !== 'ai');
      const insights = (
        await db
          .select()
          .from(schema.instanceModules)
          .where(eq(schema.instanceModules.moduleId, 'insights'))
      )[0];

      await upgrade(pool);
      expect(await row(db)).toMatchObject({ enabled: false, editorGrantedAt: null });
      // Nothing else is touched: the other switches, `insights` included, stay as they were.
      expect(await enabledOptionalModules(db)).toEqual(others);
      expect(others).toContain('insights');
      expect(
        (
          await db
            .select()
            .from(schema.instanceModules)
            .where(eq(schema.instanceModules.moduleId, 'insights'))
        )[0],
      ).toEqual(insights);
      expect(await switchAudits(db)).toMatchObject([
        {
          action: 'site.module_disable',
          actorEmail: null,
          targetType: 'module',
          details: { reason: 'upgrade', version: '1.3' },
        },
      ]);

      // The first start of 1.3: the module's code is there, but it is off — no grant, no menu.
      expect((await grantArrivedModules(db, registry)).map((grant) => grant.module)).not.toContain(
        'ai',
      );
      expect((await activeModules(db, registry)).has('ai')).toBe(false);
      expect(await editorPermissions(db)).not.toContain(AI_USE);
      expect((await moduleSwitches(db, registry)).find((m) => m.id === 'ai')).toMatchObject({
        available: true,
        enabled: false,
        active: false,
      });

      // The admin switches it on: its first time, so the editor role gets the content permission.
      expect(await switchModule(db, registry, { id: 'ai', enabled: true }, actor)).toEqual({
        changed: true,
        granted: [AI_USE],
        blocksAdded: [],
      });
      expect(await editorPermissions(db)).toContain(AI_USE);
      expect(await editorPermissions(db)).not.toContain(AI_MANAGE);
      expect((await row(db))!.editorGrantedAt).toBeInstanceOf(Date);

      // Running the statements again (they never do; this proves "once") changes nothing now
      // that an admin has decided, and writes no second entry.
      await upgrade(pool);
      expect(await row(db)).toMatchObject({ enabled: true });
      expect(await switchAudits(db)).toHaveLength(2);
      await switchModule(db, registry, { id: 'ai', enabled: false }, actor);
      await upgrade(pool);
      await grantArrivedModules(db, registry);
      expect(await row(db)).toMatchObject({ enabled: false });
      expect(await switchAudits(db)).toHaveLength(3);
    });

    it('leaves an instance alone that had the module off or never stored it', async () => {
      const { pool, db } = await instance('ai_upgrade_off', 'blog', v12());
      await db
        .update(schema.instanceModules)
        .set({ enabled: false })
        .where(eq(schema.instanceModules.moduleId, 'ai'));
      await upgrade(pool);
      expect(await switchAudits(db)).toEqual([]);
      await db.delete(schema.instanceModules).where(eq(schema.instanceModules.moduleId, 'ai'));
      await upgrade(pool);
      expect(await switchAudits(db)).toEqual([]);
      expect(await enabledOptionalModules(db)).not.toContain('ai');
    });

    it('does not touch a new instance of 1.3: the migration ran before there was anything stored', async () => {
      const { db } = await instance('ai_upgrade_new', 'blog');
      expect(await row(db)).toMatchObject({ enabled: true });
      expect((await row(db))!.editorGrantedAt).toBeInstanceOf(Date);
      expect(await switchAudits(db)).toEqual([]);
    });
  });
});
