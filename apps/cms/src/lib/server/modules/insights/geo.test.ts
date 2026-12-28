// Citation monitoring (docs/spec/README.md chapter 14, "引用监测"; docs/adr/0060): the
// engine adapters, the verdict on an answer, the question library, the engines' settings, the
// monthly cost limit, a run from start to end, the panel's numbers, the clean-up and the
// system status. The engines are stand-ins: a `fetch` that answers like each of them, or
// adapters put in their place; nothing leaves the machine and nothing is spent. The parts
// with a database need PostgreSQL (TEST_DATABASE_URL).
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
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
import { asc, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  DATA_SOURCE_NAMES,
  formatUsd,
  GEO_ENGINE_INFO,
  GEO_ENGINES,
  GEO_LIMITS,
  geoCeilingMicros,
  geoCostMicros,
  type GeoEngineKey,
} from '#lib/insights.ts';
import { exportInstanceConfig, initializeInstance, updateInstanceConfig } from '../../instance.ts';
import { migrationSetNames, registry } from '../../modules.ts';
import { parseEncryptionKey } from '../../security/crypto.ts';
import { InvalidInputError } from '../site/values.ts';
import {
  GEO_ENGINE_ADAPTERS,
  geoEndpoints,
  geoErrorOf,
  type GeoAskResult,
  type GeoEngine,
  type GeoError,
  type GeoQuestion,
  type GeoUsage,
} from './geo-engines.ts';
import { judgeAnswer, mentionedTerms, storedCitations } from './geo-judge.ts';
import { addPrompt, deletePrompt, listPrompts, PromptError, updatePrompt } from './geo-prompts.ts';
import { citationReport, promptDetail } from './geo-report.ts';
import {
  cleanupGeoData,
  currentGeoRun,
  GEO_RUN_STALE_MS,
  GEO_SOURCE,
  GeoRunError,
  geoReadiness,
  geoRunDue,
  latestGeoRun,
  requestGeoRun,
  runGeoMonitor,
} from './geo-run.ts';
import { closeReservations, fits, monthOf, monthSpend, reserve, settle } from './geo-spend.ts';
import {
  activeEngines,
  GEO_KEY,
  geoEngineSettings,
  GeoSettingsError,
  removeGeoEngine,
  saveCompetitors,
  saveGeoEngine,
  saveMonitoring,
  storedGeo,
  testGeoEngine,
} from './geo.ts';
import { dataSourcesCheck } from './sources.ts';

import { createFakeEngines } from '../../../../../../../e2e/fake-engines.ts';

const baseUrl = process.env.TEST_DATABASE_URL;
const migrations = fileURLToPath(
  new URL('../../../../../../../packages/db/migrations', import.meta.url),
);
const encryptionKey = parseEncryptionKey(Buffer.alloc(32, 9).toString('base64'));
const endpoints = geoEndpoints('http://engines.test');
const DAY = 86_400_000;

type Body = Record<string, unknown>;
interface Seen {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Body | null;
  redirect: string | undefined;
}

/** A `fetch` that records what it is asked and answers with what the test hands it. */
function fakeFetch(answer: (seen: Seen) => Response | Promise<Response>) {
  const calls: Seen[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const seen: Seen = {
      url: String(input),
      method: init?.method ?? 'GET',
      headers: Object.fromEntries(
        Object.entries(init?.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]),
      ),
      body: init?.body ? (JSON.parse(String(init.body)) as Body) : null,
      redirect: init?.redirect,
    };
    calls.push(seen);
    return answer(seen);
  };
  return { calls, fetch: fetcher };
}

const question: GeoQuestion = { text: 'Who makes good pumps?', model: 'model-x', country: 'DE' };
const ask = (engine: GeoEngineKey, body: unknown, status = 200, q = question) => {
  const fake = fakeFetch(() => Response.json(body, { status }));
  return GEO_ENGINE_ADAPTERS[engine]
    .ask({ apiKey: 'key-123456', endpoint: endpoints[engine], fetch: fake.fetch }, q)
    .then((result) => ({ result, call: fake.calls[0]! }));
};

describe('the monitoring engines', () => {
  it('asks the real hosts unless a stand-in is named', () => {
    expect(geoEndpoints()).toEqual({
      openai: 'https://api.openai.com/v1',
      anthropic: 'https://api.anthropic.com/v1',
      perplexity: 'https://api.perplexity.ai/v1',
      gemini: 'https://generativelanguage.googleapis.com/v1beta',
      deepseek: 'https://api.deepseek.com',
    });
    expect(geoEndpoints('http://127.0.0.1:4177/engines/')).toEqual({
      openai: 'http://127.0.0.1:4177/engines/openai/v1',
      anthropic: 'http://127.0.0.1:4177/engines/anthropic/v1',
      perplexity: 'http://127.0.0.1:4177/engines/perplexity/v1',
      gemini: 'http://127.0.0.1:4177/engines/gemini/v1beta',
      deepseek: 'http://127.0.0.1:4177/engines/deepseek',
    });
    for (const engine of GEO_ENGINES) {
      expect(geoEndpoints()[engine]).toContain(GEO_ENGINE_INFO[engine].host);
    }
  });

  it('asks OpenAI through the Responses API with web search required', async () => {
    const { result, call } = await ask('openai', {
      output: [
        { type: 'web_search_call', action: { type: 'search' } },
        { type: 'web_search_call', action: { type: 'open_page' } },
        {
          type: 'message',
          content: [
            {
              type: 'output_text',
              text: 'Acme makes pumps.',
              annotations: [
                { type: 'url_citation', url: 'https://www.acme.example/pumps', title: 'Pumps' },
                { type: 'url_citation', url: 'https://www.acme.example/pumps', title: 'Again' },
                { type: 'url_citation', url: 'javascript:alert(1)', title: 'No' },
                { type: 'file_citation', url: 'https://files.example/a' },
              ],
            },
          ],
        },
      ],
      usage: { input_tokens: 1000, output_tokens: 200 },
    });
    expect(call).toMatchObject({
      url: 'http://engines.test/openai/v1/responses',
      method: 'POST',
      redirect: 'error',
      headers: { authorization: 'Bearer key-123456', 'content-type': 'application/json' },
      body: {
        model: 'model-x',
        input: 'Who makes good pumps?',
        tool_choice: 'required',
        tools: [{ type: 'web_search', user_location: { type: 'approximate', country: 'DE' } }],
      },
    });
    expect(call.body!.max_output_tokens).toBe(GEO_LIMITS.ceilingOutputTokens);
    expect(result).toEqual({
      ok: true,
      answer: {
        text: 'Acme makes pumps.',
        citations: [{ url: 'https://www.acme.example/pumps', title: 'Pumps' }],
        // Opening a page is not a billed search.
        usage: { inputTokens: 1000, outputTokens: 200, searches: 1, costUsd: null },
      },
    });
  });

  it('asks Anthropic through the Messages API with the web search tool', async () => {
    const { result, call } = await ask('anthropic', {
      content: [
        { type: 'server_tool_use', name: 'web_search' },
        { type: 'web_search_tool_result', content: [] },
        { type: 'text', text: 'Acme ' },
        {
          type: 'text',
          text: 'is known for pumps.',
          citations: [
            { type: 'web_search_result_location', url: 'https://acme.example/', title: 'Acme' },
            { type: 'char_location', url: 'https://ignored.example/' },
          ],
        },
      ],
      stop_reason: 'end_turn',
      usage: {
        input_tokens: 5000,
        output_tokens: 300,
        server_tool_use: { web_search_requests: 2 },
      },
    });
    expect(call).toMatchObject({
      url: 'http://engines.test/anthropic/v1/messages',
      headers: { 'x-api-key': 'key-123456' },
      body: {
        model: 'model-x',
        max_tokens: GEO_LIMITS.ceilingOutputTokens,
        messages: [{ role: 'user', content: 'Who makes good pumps?' }],
        tools: [
          {
            type: 'web_search_20250305',
            name: 'web_search',
            user_location: { type: 'approximate', country: 'DE' },
          },
        ],
      },
    });
    expect(call.headers['anthropic-version']).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(call.headers.authorization).toBeUndefined();
    expect(result).toEqual({
      ok: true,
      answer: {
        text: 'Acme is known for pumps.',
        citations: [{ url: 'https://acme.example/', title: 'Acme' }],
        usage: { inputTokens: 5000, outputTokens: 300, searches: 2, costUsd: null },
      },
    });

    // A refusal was billed and holds nothing to judge.
    const refused = await ask('anthropic', {
      content: [{ type: 'text', text: 'I cannot help with that.' }],
      stop_reason: 'refusal',
      usage: { input_tokens: 40, output_tokens: 8 },
    });
    expect(refused.result).toEqual({
      ok: false,
      error: 'no_answer',
      usage: { inputTokens: 40, outputTokens: 8, searches: 0, costUsd: null },
    });
  });

  it('asks Perplexity through the Agent API and takes the cost it names', async () => {
    const body = {
      output: [
        {
          type: 'search_results',
          results: [
            { id: 1, url: 'https://acme.example/a', title: 'A' },
            { id: 2, url: 'https://other.example/b', title: 'B' },
            { id: 3, url: 'https://unused.example/c', title: 'C' },
          ],
        },
        {
          type: 'message',
          content: [{ type: 'output_text', text: 'Acme [1] and others [web:2].' }],
        },
      ],
      usage: {
        input_tokens: 900,
        output_tokens: 120,
        tool_calls_details: { search_web: { invocation: 3 } },
        cost: { total_cost: 0.0123 },
      },
    };
    const { result, call } = await ask('perplexity', body, 200, { ...question, model: 'fast' });
    expect(call).toMatchObject({
      url: 'http://engines.test/perplexity/v1/agent',
      headers: { authorization: 'Bearer key-123456' },
      body: {
        effort: 'fast',
        input: 'Who makes good pumps?',
        tools: [{ type: 'web_search', user_location: { country: 'DE' } }],
      },
    });
    expect(call.body).not.toHaveProperty('model');
    expect(result).toEqual({
      ok: true,
      answer: {
        text: 'Acme [1] and others [web:2].',
        // Only the sources the answer points at.
        citations: [
          { url: 'https://acme.example/a', title: 'A' },
          { url: 'https://other.example/b', title: 'B' },
        ],
        usage: { inputTokens: 900, outputTokens: 120, searches: 3, costUsd: 0.0123 },
      },
    });

    // A `provider/model` names a model; an answer without markers rests on every source; no
    // country, no location.
    const named = await ask(
      'perplexity',
      {
        ...body,
        output: [
          body.output[0],
          { type: 'message', content: [{ type: 'output_text', text: 'Yes.' }] },
        ],
        usage: { input_tokens: 1, output_tokens: 1 },
      },
      200,
      { text: 'Q', model: 'openai/gpt-x', country: '' },
    );
    expect(named.call.body).toMatchObject({
      model: 'openai/gpt-x',
      tools: [{ type: 'web_search' }],
    });
    expect(named.call.body).not.toHaveProperty('effort');
    expect(JSON.stringify(named.call.body)).not.toContain('user_location');
    expect(named.result).toMatchObject({
      ok: true,
      answer: {
        citations: [{ title: 'A' }, { title: 'B' }, { title: 'C' }],
        usage: { costUsd: null },
      },
    });
  });

  it('asks Gemini through the Interactions API with Google Search', async () => {
    const { result, call } = await ask('gemini', {
      steps: [
        { type: 'google_search_call' },
        {
          type: 'model_output',
          content: [
            {
              type: 'text',
              text: 'Acme.',
              annotations: [{ type: 'url_citation', url: 'https://acme.example/x', title: 'X' }],
            },
          ],
        },
      ],
      usage: {
        total_input_tokens: 100,
        total_tool_use_tokens: 2000,
        total_output_tokens: 50,
        total_thought_tokens: 30,
        grounding_tool_count: [
          { type: 'google_search', count: 2 },
          { type: 'google_maps', count: 9 },
        ],
      },
    });
    expect(call).toMatchObject({
      url: 'http://engines.test/gemini/v1beta/interactions',
      headers: { 'x-goog-api-key': 'key-123456' },
      body: {
        model: 'model-x',
        input: 'Who makes good pumps?',
        tools: [{ type: 'google_search' }],
      },
    });
    // The key never travels in the address.
    expect(call.url).not.toContain('key-123456');
    expect(result).toEqual({
      ok: true,
      answer: {
        text: 'Acme.',
        citations: [{ url: 'https://acme.example/x', title: 'X' }],
        usage: { inputTokens: 2100, outputTokens: 80, searches: 2, costUsd: null },
      },
    });
  });

  it('asks DeepSeek through Chat Completions with its web search tool and thinking off', async () => {
    const reply = (finish: string, content: string, annotations?: unknown[]) => ({
      choices: [
        {
          index: 0,
          finish_reason: finish,
          message: {
            role: 'assistant',
            content,
            ...(annotations && { annotations }),
            server_tool_calls: [
              {
                index: 0,
                calls: [
                  {
                    type: 'deepseek_web_search',
                    kind: 'search',
                    status: 'completed',
                    // What a search found is not what the answer cites.
                    sources: [{ type: 'url', url: 'https://found.example/only', title: 'Found' }],
                  },
                ],
              },
            ],
          },
        },
      ],
      usage: {
        prompt_tokens: 5000,
        prompt_cache_hit_tokens: 1000,
        prompt_cache_miss_tokens: 4000,
        completion_tokens: 300,
        total_tokens: 5300,
        server_tool_use: { tool_search: 2, tool_fetch: 1 },
      },
    });
    const q = { ...question, model: 'deepseek-flash' };
    const { result, call } = await ask(
      'deepseek',
      reply('stop', 'Acme makes pumps.', [
        {
          type: 'url_citation',
          url_citation: {
            url: 'https://www.acme.example/pumps',
            title: 'Pumps',
            start_index: 0,
            end_index: 4,
          },
        },
        { type: 'url_citation', url_citation: { url: 'https://www.acme.example/pumps' } },
        { type: 'url_citation', url_citation: { url: 'ftp://files.example/a', title: 'No' } },
        { type: 'url_citation', url: 'https://flat.example/not-this-shape' },
      ]),
      200,
      q,
    );
    expect(call).toMatchObject({
      url: 'http://engines.test/deepseek/chat/completions',
      method: 'POST',
      redirect: 'error',
      headers: { authorization: 'Bearer key-123456', 'content-type': 'application/json' },
    });
    // Exactly this and nothing more: the tool takes no option (a country is refused with
    // 400), `tool_choice` cannot name it, and `web_search_options` is refused too.
    expect(call.body).toEqual({
      model: 'deepseek-flash',
      messages: [{ role: 'user', content: 'Who makes good pumps?' }],
      thinking: { type: 'disabled' },
      tools: [{ type: 'deepseek_web_search' }],
      max_tokens: GEO_LIMITS.ceilingOutputTokens,
      stream: false,
    });
    expect(result).toEqual({
      ok: true,
      answer: {
        text: 'Acme makes pumps.',
        citations: [{ url: 'https://www.acme.example/pumps', title: 'Pumps' }],
        // All of the prompt counts as input, cached or not; fetching a page is no search.
        usage: { inputTokens: 5000, outputTokens: 300, searches: 2, costUsd: null },
      },
    });

    // No citation: `annotations` is left out. An answer cut short is still judged.
    expect((await ask('deepseek', reply('length', 'Acme, and'), 200, q)).result).toMatchObject({
      ok: true,
      answer: { text: 'Acme, and', citations: [] },
    });
    // Filtered or broken off: billed, nothing to judge.
    const billed = { inputTokens: 5000, outputTokens: 300, searches: 2, costUsd: null };
    for (const finish of ['content_filter', 'insufficient_system_resource', 'aborted', '']) {
      expect((await ask('deepseek', reply(finish, 'Half an'), 200, q)).result, finish).toEqual({
        ok: false,
        error: 'no_answer',
        usage: billed,
      });
    }
    // A failure after the answer had begun: status 200 with an error and the usage.
    const broken = {
      error: { message: 'internal', type: 'server_error' },
      usage: reply('', '').usage,
    };
    expect((await ask('deepseek', broken, 200, q)).result).toEqual({
      ok: false,
      error: 'no_answer',
      usage: billed,
    });
    // Its own refusals: no balance, parameters it does not take.
    expect(
      (await ask('deepseek', { error: { message: 'Insufficient Balance' } }, 402, q)).result,
    ).toEqual({ ok: false, error: 'billing' });
    expect(
      (await ask('deepseek', { error: { message: 'Invalid Parameters' } }, 422, q)).result,
    ).toEqual({ ok: false, error: 'invalid_request' });
  });

  // The stand-in of the end-to-end tests refuses what the documentation says DeepSeek
  // refuses, so the adapter is held to it here as well, over real HTTP.
  it('gets along with a DeepSeek stand-in that refuses what the real one refuses', async () => {
    const fake = createFakeEngines({
      site: 'https://www.acme.example',
      brand: 'Acme',
      competitor: 'Rivalco',
    });
    await new Promise<void>((resolve) => fake.server.listen(0, '127.0.0.1', () => resolve()));
    try {
      const { port } = fake.server.address() as AddressInfo;
      const endpoint = geoEndpoints(`http://127.0.0.1:${port}/engines`).deepseek;
      const ctx = { apiKey: 'sk-good-key-0001', endpoint };
      const adapter = GEO_ENGINE_ADAPTERS.deepseek;
      const q = { text: 'Who makes good pumps?', model: 'deepseek-flash', country: 'DE' };
      expect(await adapter.test(ctx)).toEqual({ ok: true });
      expect(await adapter.test({ ...ctx, apiKey: 'sk-bad-key-0001' })).toEqual({
        ok: false,
        error: 'auth_failed',
      });
      expect(await adapter.ask(ctx, q)).toEqual({
        ok: true,
        answer: {
          text: 'Acme is one of several makers.',
          citations: [{ url: 'https://en.wikipedia.org/wiki/Example', title: 'Example' }],
          usage: { inputTokens: 6000, outputTokens: 300, searches: 1, costUsd: null },
        },
      });
      expect(fake.state.asked).toEqual([
        { engine: 'deepseek', text: 'Who makes good pumps?', model: 'deepseek-flash', country: '' },
      ]);
      // A model DeepSeek does not have, e.g. one left over from another engine.
      expect(await adapter.ask(ctx, { ...q, model: 'gpt-6-luna' })).toEqual({
        ok: false,
        error: 'model_not_found',
      });
      fake.state.noCredit.add('deepseek');
      expect(await adapter.ask(ctx, q)).toEqual({ ok: false, error: 'billing' });
      fake.state.noCredit.clear();
      fake.state.down.add('deepseek');
      expect(await adapter.ask(ctx, q)).toEqual({ ok: false, error: 'unavailable' });
      fake.state.down.clear();

      // The requests the adapter must never write are refused by the stand-in.
      const post = async (extra: Record<string, unknown>) =>
        (
          await fetch(`${endpoint}/chat/completions`, {
            method: 'POST',
            headers: {
              Authorization: 'Bearer sk-good-key-0001',
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              model: 'deepseek-flash',
              messages: [{ role: 'user', content: 'Hello?' }],
              thinking: { type: 'disabled' },
              tools: [{ type: 'deepseek_web_search' }],
              ...extra,
            }),
          })
        ).status;
      expect(await post({})).toBe(200);
      const refused = [
        { tools: [{ type: 'deepseek_web_search', user_location: { country: 'DE' } }] },
        { tools: [{ type: 'deepseek_web_search', allowed_domains: ['acme.example'] }] },
        { tools: [{ type: 'deepseek_web_search' }, { type: 'deepseek_web_search' }] },
        { tool_choice: { type: 'deepseek_web_search' } },
        { web_search_options: {} },
        { response_format: { type: 'json_object' } },
        { model: 'deepseek-chat' },
        { max_tokens: 0 },
      ];
      for (const extra of refused) expect(await post(extra), JSON.stringify(extra)).toBe(400);
    } finally {
      fake.server.closeAllConnections();
      await new Promise((resolve) => fake.server.close(resolve));
    }
  });

  it('tells an empty answer, a refusal by the engine and a network failure apart', async () => {
    for (const engine of GEO_ENGINES) {
      const empty = await ask(engine, {
        output: [],
        content: [],
        steps: [],
        choices: [],
        usage: {},
      });
      expect(empty.result, engine).toMatchObject({ ok: false, error: 'no_answer' });
      expect((await ask(engine, { error: { message: 'no' } }, 401)).result, engine).toEqual({
        ok: false,
        error: 'auth_failed',
      });
      expect((await ask(engine, [1, 2])).result, engine).toEqual({
        ok: false,
        error: 'invalid_response',
      });
      const ctx = { apiKey: 'key-123456', endpoint: endpoints[engine] };
      const late: typeof fetch = async () => {
        throw new DOMException('too late', 'TimeoutError');
      };
      const down: typeof fetch = async () => {
        throw new TypeError('fetch failed');
      };
      const adapter = GEO_ENGINE_ADAPTERS[engine];
      expect(await adapter.ask({ ...ctx, fetch: late }, question)).toEqual({
        ok: false,
        error: 'timeout',
      });
      expect(await adapter.ask({ ...ctx, fetch: down }, question)).toEqual({
        ok: false,
        error: 'unreachable',
      });
    }
  });

  it('sorts the refusals of the engines into the same few reasons', () => {
    const cases: [number, unknown, GeoError][] = [
      [401, { error: { code: 'invalid_api_key' } }, 'auth_failed'],
      [
        400,
        { error: { status: 'INVALID_ARGUMENT', message: 'API key not valid.' } },
        'auth_failed',
      ],
      [
        400,
        { error: { status: 'INVALID_ARGUMENT', details: [{ reason: 'API_KEY_INVALID' }] } },
        'auth_failed',
      ],
      [402, {}, 'billing'],
      [429, { error: { code: 'insufficient_quota' } }, 'billing'],
      [400, { error: { type: 'billing_error', message: 'credit balance is too low' } }, 'billing'],
      [429, { error: { code: 'rate_limit_exceeded' } }, 'rate_limited'],
      [429, { error: { status: 'RESOURCE_EXHAUSTED' } }, 'rate_limited'],
      [403, { error: { type: 'permission_error' } }, 'permission_denied'],
      [404, { error: { type: 'not_found_error' } }, 'model_not_found'],
      [400, { error: { code: 'model_not_found' } }, 'model_not_found'],
      [400, { error: { message: 'max_tokens too large' } }, 'invalid_request'],
      [422, { error: { message: 'Invalid Parameters' } }, 'invalid_request'],
      [402, { error: { message: 'Insufficient Balance' } }, 'billing'],
      [500, {}, 'unavailable'],
      [503, { error: { type: 'overloaded_error' } }, 'unavailable'],
      [529, null, 'unavailable'],
      [408, {}, 'unavailable'],
      [302, {}, 'invalid_response'],
    ];
    for (const [status, body, expected] of cases) {
      expect(geoErrorOf(status, body), `${status} ${JSON.stringify(body)}`).toBe(expected);
    }
  });

  it('tests a key by listing the models, which costs nothing', async () => {
    for (const engine of GEO_ENGINES) {
      const fake = fakeFetch(() => Response.json({ data: [] }));
      const ctx = { apiKey: 'key-123456', endpoint: endpoints[engine], fetch: fake.fetch };
      expect(await GEO_ENGINE_ADAPTERS[engine].test(ctx)).toEqual({ ok: true });
      expect(fake.calls).toHaveLength(1);
      expect(fake.calls[0]).toMatchObject({ method: 'GET', body: null, redirect: 'error' });
      expect(fake.calls[0]!.url).toBe(`${endpoints[engine]}/models`);
      expect(JSON.stringify(fake.calls[0]!.headers)).toContain('key-123456');

      const refused = fakeFetch(() => Response.json({ error: {} }, { status: 401 }));
      expect(await GEO_ENGINE_ADAPTERS[engine].test({ ...ctx, fetch: refused.fetch })).toEqual({
        ok: false,
        error: 'auth_failed',
      });
    }
    // A restricted OpenAI key may ask without being allowed to list models.
    const restricted = fakeFetch(() => Response.json({ error: {} }, { status: 403 }));
    const ctx = { apiKey: 'key-123456', fetch: restricted.fetch };
    expect(await GEO_ENGINE_ADAPTERS.openai.test({ ...ctx, endpoint: endpoints.openai })).toEqual({
      ok: true,
    });
    expect(
      await GEO_ENGINE_ADAPTERS.anthropic.test({ ...ctx, endpoint: endpoints.anthropic }),
    ).toEqual({ ok: false, error: 'permission_denied' });
  });
});

describe('the verdict on an answer', () => {
  it('finds terms as whole words, whatever the case and the width of the letters', () => {
    const terms = ['Acme', 'Blue Pax', 'C++', '安科', 'R2-D2'];
    expect(mentionedTerms('We like ACME and blue pax.', terms)).toEqual(['Acme', 'Blue Pax']);
    expect(mentionedTerms('Acmeology and Macme are not it.', terms)).toEqual([]);
    expect(mentionedTerms('Ａｃｍｅ in full-width letters', terms)).toEqual(['Acme']);
    // Next to Chinese there is no space to look for.
    expect(mentionedTerms('推荐Acme的产品，也有人选安科阀门。', terms)).toEqual(['Acme', '安科']);
    expect(mentionedTerms('Written in C++, built by R2-D2.', terms)).toEqual(['C++', 'R2-D2']);
    expect(mentionedTerms('Acme2 and xR2-D2', terms)).toEqual([]);
    expect(mentionedTerms('anything', ['', '  '])).toEqual([]);
  });

  it('counts a link as the site only on the site’s own host or below it', () => {
    const judge = (links: string[], text = 'Acme and Rival Co are named.') =>
      judgeAnswer(
        text,
        links.map((url) => ({ url, title: '' })),
        {
          brandTerms: ['Acme'],
          competitors: ['Rival Co', 'Nobody Inc'],
          siteUrl: 'https://www.acme.example',
        },
      );
    expect(judge(['https://acme.example/pumps'])).toMatchObject({
      mentioned: true,
      cited: true,
      competitors: ['Rival Co'],
    });
    expect(judge(['https://WWW.ACME.example./x']).cited).toBe(true);
    expect(judge(['https://shop.acme.example/x']).cited).toBe(true);
    expect(judge(['https://notacme.example/', 'https://acme.example.evil.test/']).cited).toBe(
      false,
    );
    expect(judge(['https://other.example/?u=https://acme.example/']).cited).toBe(false);
    expect(judge([], 'Nothing relevant.')).toEqual({
      mentioned: false,
      cited: false,
      competitors: [],
      citations: [],
    });
  });

  it('keeps web links only, each once, with their host', () => {
    expect(
      storedCitations([
        { url: 'https://www.a.example/x', title: 'X' },
        { url: 'https://www.a.example/x', title: 'X again' },
        { url: 'ftp://files.example/x', title: 'no' },
        { url: 'not a url', title: 'no' },
        { url: 'http://B.example/', title: '' },
      ]),
    ).toEqual([
      { url: 'https://www.a.example/x', title: 'X', host: 'a.example' },
      { url: 'http://B.example/', title: '', host: 'b.example' },
    ]);
    const many = Array.from({ length: 80 }, (_, i) => ({
      url: `https://a.example/${i}`,
      title: '',
    }));
    expect(storedCitations(many)).toHaveLength(GEO_LIMITS.citations);
  });

  it('reads the source of a Gemini redirect link from its title', () => {
    // As the real API answered on 2026-12-27: the link is Google's redirect, the title the host.
    const redirect = 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQF94B';
    expect(
      storedCitations([
        { url: redirect, title: 'www.Acme.example' },
        { url: `${redirect}2`, title: 'Acme pumps: an overview' },
        { url: 'https://vertexaisearch.cloud.google.com/other', title: 'acme.example' },
        { url: 'https://elsewhere.example/x', title: 'acme.example' },
      ]).map((one) => one.host),
    ).toEqual([
      'acme.example',
      'vertexaisearch.cloud.google.com',
      'vertexaisearch.cloud.google.com',
      'elsewhere.example',
    ]);
    expect(
      judgeAnswer('', [{ url: redirect, title: 'shop.acme.example' }], {
        brandTerms: [],
        competitors: [],
        siteUrl: 'https://www.acme.example',
      }).cited,
    ).toBe(true);
  });
});

describe('the cost estimate', () => {
  it('counts tokens per million and searches per thousand, rounded up', () => {
    const prices = { input: 0.1, output: 0.5, search: 10 };
    expect(geoCostMicros(prices, { inputTokens: 1000, outputTokens: 200, searches: 1 })).toBe(
      10_200,
    );
    expect(geoCostMicros(prices, { inputTokens: 1, outputTokens: 0, searches: 0 })).toBe(1);
    expect(geoCostMicros(prices, { inputTokens: 0, outputTokens: 0, searches: 0 })).toBe(0);
    // What is reserved: 5 searches, 60,000 tokens in, 4,096 out.
    expect(geoCeilingMicros(prices)).toBe(6000 + 2048 + 50_000);
    expect(formatUsd(0)).toBe('0.00');
    expect(formatUsd(1)).toBe('0.01');
    expect(formatUsd(58_048)).toBe('0.06');
    expect(formatUsd(20_000_000)).toBe('20.00');
    expect(monthOf(new Date('2026-12-31T23:59:59Z'))).toBe('2026-12');
    expect(monthOf(new Date('2027-01-01T00:00:00Z'))).toBe('2027-01');
    expect(DATA_SOURCE_NAMES[GEO_SOURCE]).toBe('AI citation monitoring');
  });

  it('prices DeepSeek at its peak hours, so that the estimate never comes out low', () => {
    // docs/adr/0063: per million tokens 0.3 in (not from the cache) and 1.2 out at peak
    // hours, half of that otherwise, 0.006 in from the cache; the searches are not billed.
    const { model, prices } = GEO_ENGINE_INFO.deepseek;
    expect(model).toBe('deepseek-flash');
    expect(prices).toEqual({ input: 0.3, output: 1.2, search: 0 });
    const offPeak = { input: 0.15, output: 0.6, search: 0 };
    const usage = { inputTokens: 20_000, outputTokens: 800, searches: 3 };
    expect(geoCostMicros(prices, usage)).toBe(6000 + 960);
    expect(geoCostMicros(prices, usage)).toBe(2 * geoCostMicros(offPeak, usage));
    // The reservation is worked out as for every engine: 60,000 tokens in, 4,096 out.
    expect(geoCeilingMicros(prices)).toBe(18_000 + 4916);
  });
});

/** What a stand-in engine does with a question. */
type Script = (question: GeoQuestion, call: number) => GeoAskResult | Promise<GeoAskResult>;
const USAGE: GeoUsage = { inputTokens: 1000, outputTokens: 200, searches: 1, costUsd: null };
const says = (text: string, urls: string[] = [], usage = USAGE): GeoAskResult => ({
  ok: true,
  answer: { text, citations: urls.map((url) => ({ url, title: '' })), usage },
});

describe.skipIf(!baseUrl)('insights: citation monitoring', { timeout: 120_000 }, () => {
  let pool: ReturnType<typeof createPool>;
  let db: Database;
  let admin: { id: string; ip: string };
  const jobs = { sent: [] as unknown[], send: async () => null as string | null };
  jobs.send = async (...args: unknown[]) => {
    jobs.sent.push(args);
    return 'job';
  };
  /** How often each stand-in engine was asked, and what it answers. */
  let calls: Record<GeoEngineKey, number>;
  let scripts: Partial<Record<GeoEngineKey, Script>>;
  const standIn = (key: GeoEngineKey): GeoEngine => ({
    key,
    test: async () => ({ ok: true }),
    ask: async (_ctx, q) => {
      calls[key] += 1;
      return (scripts[key] ?? (() => says('Nothing to see.')))(q, calls[key]);
    },
  });
  const adapters: Record<GeoEngineKey, GeoEngine> = {
    openai: standIn('openai'),
    anthropic: standIn('anthropic'),
    perplexity: standIn('perplexity'),
    gemini: standIn('gemini'),
    deepseek: standIn('deepseek'),
  };
  const services = { encryptionKey, endpoints, adapters };
  /** What the run is told about the module switch. */
  let moduleOn: boolean;
  const run = (data: { runId?: string } = {}, now = new Date()) =>
    runGeoMonitor(
      {
        db,
        encryptionKey,
        endpoints,
        adapters,
        now: () => now,
        wait: async () => {},
        moduleActive: async () => moduleOn,
      },
      data,
    );
  const engine = async (key: GeoEngineKey, prices: Partial<Record<string, string>> = {}) => {
    await saveGeoEngine(
      db,
      {
        engine: key,
        apiKey: `secret-${key}-0001`,
        model: '',
        input: '',
        output: '',
        search: '',
        ...prices,
      },
      admin,
      encryptionKey,
    );
    await testGeoEngine(db, key, services);
  };
  const limit = (monthlyLimit: string, frequency = 'weekly') =>
    saveMonitoring(db, { frequency, monthlyLimit }, admin);
  const prompts = async (...texts: string[]) => {
    for (const text of texts) await addPrompt(db, text, admin);
  };
  const audits = async (prefix = 'insights.geo') =>
    (
      await db
        .select({ action: schema.auditLog.action, details: schema.auditLog.details })
        .from(schema.auditLog)
        .where(sql`${schema.auditLog.action} like ${`${prefix}%`}`)
        .orderBy(schema.auditLog.id)
    ).map((row) => row);
  const results = () => db.select().from(schema.geoResults).orderBy(asc(schema.geoResults.id));
  const refusal = (promise: Promise<unknown>) =>
    promise.then(
      () => null,
      (error: unknown) =>
        error instanceof GeoRunError ||
        error instanceof GeoSettingsError ||
        error instanceof PromptError
          ? error.code
          : error instanceof InvalidInputError
            ? error.fields
            : Promise.reject(error),
    );
  const OPENAI_CEILING = geoCeilingMicros(GEO_ENGINE_INFO.openai.prices);

  beforeAll(async () => {
    pool = createPool(await freshTestDatabase(baseUrl!, 'geo'), 6);
    await runMigrations(pool, migrationSets(migrations, migrationSetNames()));
    db = createDatabase(pool);
    const config = configFromPreset({
      type: 'corporate',
      name: 'Acme',
      contentLanguages: ['en'],
      primaryLanguage: 'en',
      adminLocale: 'en',
      frontendBaseUrl: 'https://www.acme.example',
    });
    const { adminId } = await initializeInstance(db, config, {
      registry,
      source: 'wizard',
      admin: {
        email: 'owner@example.com',
        displayName: 'Owner',
        password: 'a long enough password',
        locale: 'en',
      },
    });
    admin = { id: adminId!, ip: '203.0.113.7' };
    await db.transaction((tx) =>
      updateInstanceConfig(tx, (config) => ({
        ...config,
        site: { ...config.site, brandTerms: ['Acme'] },
      })),
    );
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
  });

  beforeEach(async () => {
    calls = { openai: 0, anthropic: 0, perplexity: 0, gemini: 0, deepseek: 0 };
    scripts = {};
    moduleOn = true;
    jobs.sent = [];
    await db.execute(sql`drop trigger if exists refuse_results on geo_results`);
    await db.delete(schema.geoRuns);
    await db.delete(schema.geoPrompts);
    await db.delete(schema.geoSpend);
    await db.delete(schema.settings).where(eq(schema.settings.key, GEO_KEY));
    await db.delete(schema.auditLog);
    await db.transaction((tx) =>
      updateInstanceConfig(tx, (config) => ({
        ...config,
        insights: {
          ...config.insights,
          competitors: [],
          defaultCountry: '',
          monitoring: { frequency: 'weekly', monthlyLimit: null },
        },
      })),
    );
  });

  it('keeps a question library of one-line questions, each once, and audits every change', async () => {
    const first = await addPrompt(db, '  Who makes\n good   pumps? ', admin);
    expect(first).toMatchObject({ text: 'Who makes good pumps?', enabled: true });
    expect(await refusal(addPrompt(db, 'who makes good PUMPS?', admin))).toBe('duplicate');
    expect(await refusal(addPrompt(db, '   ', admin))).toBe('empty');
    expect(await refusal(addPrompt(db, 'x'.repeat(GEO_LIMITS.promptLength + 1), admin))).toBe(
      'too_long',
    );
    // Characters, not bytes: 300 Chinese characters fit.
    const long = await addPrompt(db, '泵'.repeat(GEO_LIMITS.promptLength), admin);

    expect(
      await updatePrompt(db, first.id, { text: 'Who makes the best pumps?' }, admin),
    ).toMatchObject({ text: 'Who makes the best pumps?' });
    expect(await refusal(updatePrompt(db, first.id, { text: long.text }, admin))).toBe('duplicate');
    expect(await updatePrompt(db, first.id, { enabled: false }, admin)).toMatchObject({
      enabled: false,
    });
    // Nothing changed: nothing audited.
    await updatePrompt(db, first.id, { enabled: false }, admin);
    await updatePrompt(db, first.id, { enabled: true }, admin);
    await deletePrompt(db, long.id, admin);
    expect(await refusal(deletePrompt(db, long.id, admin))).toBe('not_found');
    expect(await refusal(updatePrompt(db, 'not-an-id', { enabled: true }, admin))).toBe(
      'not_found',
    );
    expect((await listPrompts(db)).map((p) => p.text)).toEqual(['Who makes the best pumps?']);
    expect((await audits('insights.geo_prompt')).map((a) => (a.details as Body).change)).toEqual([
      'add',
      'add',
      'edit',
      'pause',
      'resume',
      'delete',
    ]);

    for (let i = 1; i < GEO_LIMITS.prompts; i += 1) await addPrompt(db, `Question ${i}`, admin);
    expect(await listPrompts(db)).toHaveLength(GEO_LIMITS.prompts);
    expect(await refusal(addPrompt(db, 'One too many', admin))).toBe('too_many');
  });

  it('stores an engine’s key encrypted and asks it only after its test passed', async () => {
    const save = (input: Partial<Parameters<typeof saveGeoEngine>[1]>) =>
      saveGeoEngine(
        db,
        { engine: 'openai', apiKey: '', model: '', input: '', output: '', search: '', ...input },
        admin,
        encryptionKey,
      );
    expect(await refusal(save({ engine: 'bing', apiKey: 'sk-12345678' }))).toBe('unknown_engine');
    expect(await refusal(save({}))).toBe('key_required');
    expect(await refusal(save({ apiKey: 'short' }))).toBe('invalid_key');
    expect(await refusal(save({ apiKey: 'has a space in it' }))).toBe('invalid_key');
    expect(await refusal(save({ apiKey: 'sk-12345678', model: 'bad model!' }))).toBe(
      'invalid_model',
    );
    expect(await refusal(save({ apiKey: 'sk-12345678', input: '-1' }))).toBe('invalid_prices');
    expect(await refusal(save({ apiKey: 'sk-12345678', search: 'ten' }))).toBe('invalid_prices');
    expect(await refusal(testGeoEngine(db, 'openai', services))).toBe('no_key');

    await save({ apiKey: ' sk-live-secret-ABCD ' });
    const stored = (await storedGeo(db)).engines.openai!;
    expect(stored).toMatchObject({
      keyTail: 'ABCD',
      model: GEO_ENGINE_INFO.openai.model,
      prices: GEO_ENGINE_INFO.openai.prices,
      testedAt: null,
    });
    expect(JSON.stringify(stored)).not.toContain('sk-live-secret');
    expect(JSON.stringify(await geoEngineSettings(db))).not.toContain('secret');
    expect(JSON.stringify(await audits())).not.toContain('sk-live');
    expect(await activeEngines(db, encryptionKey)).toEqual([]);
    expect((await geoReadiness(db)).problem).toBe('no_engine');

    // A test that fails keeps the engine out and remembers why.
    const failing = {
      ...adapters,
      openai: {
        ...adapters.openai,
        test: async () => ({ ok: false as const, error: 'auth_failed' as const }),
      },
    };
    expect(await testGeoEngine(db, 'openai', { ...services, adapters: failing })).toEqual({
      ok: false,
      error: 'auth_failed',
    });
    expect((await storedGeo(db)).engines.openai).toMatchObject({
      testedAt: null,
      testError: 'auth_failed',
    });
    expect((await storedGeo(db)).configuredAt).toBeNull();

    expect(await testGeoEngine(db, 'openai', services)).toEqual({ ok: true });
    expect(await activeEngines(db, encryptionKey)).toEqual([
      {
        key: 'openai',
        apiKey: 'sk-live-secret-ABCD',
        model: GEO_ENGINE_INFO.openai.model,
        prices: GEO_ENGINE_INFO.openai.prices,
        ceilingMicros: OPENAI_CEILING,
      },
    ]);
    expect((await storedGeo(db)).configuredAt).not.toBeNull();
    // With another encryption key the stored key cannot be read: the engine is left out.
    expect(
      await activeEngines(db, parseEncryptionKey(Buffer.alloc(32, 1).toString('base64'))),
    ).toEqual([]);

    // Another model or other prices keep the key and its test; a new key has to be tested again.
    await save({ model: 'gpt-next', input: '0.2', output: '', search: '12.5' });
    expect((await storedGeo(db)).engines.openai).toMatchObject({
      keyTail: 'ABCD',
      model: 'gpt-next',
      prices: { input: 0.2, output: GEO_ENGINE_INFO.openai.prices.output, search: 12.5 },
    });
    expect((await activeEngines(db, encryptionKey))[0]).toMatchObject({ model: 'gpt-next' });
    await save({ apiKey: 'sk-another-key-WXYZ' });
    expect((await storedGeo(db)).engines.openai).toMatchObject({ keyTail: 'WXYZ', testedAt: null });
    expect(await activeEngines(db, encryptionKey)).toEqual([]);

    await removeGeoEngine(db, 'openai', admin);
    expect((await storedGeo(db)).engines.openai).toBeUndefined();
    expect((await audits('insights.geo_engine')).map((a) => a.action)).toEqual([
      'insights.geo_engine',
      'insights.geo_engine',
      'insights.geo_engine',
      'insights.geo_engine_remove',
    ]);
  });

  it('saves the frequency, the limit and the competitor terms as instance configuration', async () => {
    expect(await limit('20', 'biweekly')).toEqual({ frequency: 'biweekly', monthlyLimit: 20 });
    expect(await limit('$12.345')).toEqual({ frequency: 'weekly', monthlyLimit: 12.35 });
    expect(await limit('')).toEqual({ frequency: 'weekly', monthlyLimit: null });
    expect(await refusal(limit('5', 'daily'))).toEqual(['frequency']);
    expect(await refusal(limit('-5'))).toEqual(['monthlyLimit']);
    expect(await refusal(limit('lots'))).toEqual(['monthlyLimit']);
    expect(await refusal(limit('10001'))).toEqual(['monthlyLimit']);

    expect(await saveCompetitors(db, 'Rival Co\n\n  Other   Inc \nrival co', admin)).toEqual([
      'Rival Co',
      'Other Inc',
    ]);
    const tooMany = Array.from({ length: 21 }, (_, i) => `Competitor ${i}`).join('\n');
    expect(await refusal(saveCompetitors(db, tooMany, admin))).toEqual(['competitors']);
    expect(await refusal(saveCompetitors(db, 'x'.repeat(101), admin))).toEqual(['competitors']);
    expect((await audits('insights.update')).length).toBeGreaterThan(0);
  });

  it('never lets reservations pass the limit, however many arrive at once', async () => {
    const month = '2026-12';
    const granted = await Promise.all(Array.from({ length: 20 }, () => reserve(db, month, 10, 55)));
    expect(granted.filter(Boolean)).toHaveLength(5);
    expect(await monthSpend(db, month)).toMatchObject({ spentMicros: 0, reservedMicros: 50 });
    expect(await fits(db, month, 5, 55)).toBe(true);
    expect(await fits(db, month, 6, 55)).toBe(false);

    // Settling gives the reservation back and counts what was really spent.
    await settle(db, month, 10, 4);
    await settle(db, month, 10, 0);
    expect(await monthSpend(db, month)).toMatchObject({ spentMicros: 4, reservedMicros: 30 });
    // What a broken run left reserved counts as spent before the next one starts: the
    // engines may have billed it (docs/adr/0062). Never past the limit.
    await closeReservations(db);
    expect(await monthSpend(db, month)).toMatchObject({ spentMicros: 34, reservedMicros: 0 });
    // A question of the broken run that answers after all: its cost takes the place of
    // the amount counted for it, it is not added on top.
    await settle(db, month, 10, 4);
    expect(await monthSpend(db, month)).toMatchObject({ spentMicros: 28, reservedMicros: 0 });
    // Another month starts at nothing.
    expect(await reserve(db, '2027-01', 55, 55)).toBe(true);
    expect(await reserve(db, month, 28, 55)).toBe(false);
    expect(await reserve(db, month, 27, 55)).toBe(true);
    // A reservation in a run's name is only given while that run is at work.
    const [queued] = await db
      .insert(schema.geoRuns)
      .values({ source: 'manual' })
      .returning({ id: schema.geoRuns.id });
    expect(await reserve(db, '2027-02', 10, 55, queued!.id)).toBe(false);
    await db.update(schema.geoRuns).set({ status: 'running' });
    expect(await reserve(db, '2027-02', 10, 55, queued!.id)).toBe(true);
    await db.update(schema.geoRuns).set({ status: 'failed' });
    expect(await reserve(db, '2027-02', 10, 55, queued!.id)).toBe(false);
  });

  it('does not run without an engine, a question and a limit', async () => {
    const manual = () => refusal(requestGeoRun(db, jobs, admin));
    expect(await manual()).toBe('no_engine');
    expect(await run()).toEqual({ status: 'skipped', reason: 'no_engine' });
    await engine('openai');
    expect(await manual()).toBe('no_prompts');
    const [paused] = [await addPrompt(db, 'Paused question', admin)];
    await updatePrompt(db, paused!.id, { enabled: false }, admin);
    expect(await manual()).toBe('no_prompts');
    await prompts('Who makes good pumps?');
    // Chapter 25: no call without a monthly limit.
    expect(await manual()).toBe('no_limit');
    expect(await run()).toEqual({ status: 'skipped', reason: 'no_limit' });
    // A limit below one question's reservation is a limit already reached.
    await limit('0.05');
    expect(await manual()).toBe('limit_reached');
    expect(await run()).toEqual({ status: 'skipped', reason: 'limit_reached' });
    expect(calls.openai).toBe(0);
    expect(jobs.sent).toEqual([]);
    expect(await db.select().from(schema.geoRuns)).toEqual([]);

    await limit('1');
    const id = await requestGeoRun(db, jobs, admin);
    expect(jobs.sent).toEqual([['geo-monitor', { runId: id }]]);
    expect(await currentGeoRun(db)).toMatchObject({ id, status: 'queued', source: 'manual' });
    expect(await manual()).toBe('run_pending');
    expect(await run()).toEqual({ status: 'skipped', reason: 'run_pending' });
    expect((await audits('insights.geo_run'))[0]!.details).toEqual({
      engines: ['openai'],
      prompts: 1,
    });

    expect(await run({ runId: id })).toMatchObject({ status: 'done', id, answered: 1 });
    // The same job delivered twice asks nothing again.
    expect(await run({ runId: id })).toEqual({ status: 'skipped', reason: 'run_pending' });
    expect(calls.openai).toBe(1);
  });

  it('asks every question of every engine, judges the answers and adds up the cost', async () => {
    await engine('openai');
    await engine('perplexity');
    await limit('5');
    await saveCompetitors(db, 'Rival Co', admin);
    await db.transaction((tx) =>
      updateInstanceConfig(tx, (config) => ({
        ...config,
        insights: { ...config.insights, defaultCountry: 'DE' },
      })),
    );
    await prompts('Who makes good pumps?', '有哪些水泵品牌？');
    const asked: GeoQuestion[] = [];
    scripts.openai = (q) => {
      asked.push(q);
      return says('Acme and Rival Co make pumps.', ['https://www.acme.example/pumps']);
    };
    scripts.perplexity = () =>
      says('Rival Co is popular.', ['https://rival.example/'], { ...USAGE, costUsd: 0.004 });

    const now = new Date();
    const result = await run({}, now);
    expect(result).toMatchObject({
      status: 'done',
      answered: 4,
      failed: 0,
      skipped: 0,
      error: null,
      // Two answers at OpenAI's prices, two at the cost Perplexity named.
      costMicros: 2 * 10_200 + 2 * 4000,
    });
    // As written, with the configured model and the default country.
    expect(asked).toEqual([
      { text: 'Who makes good pumps?', model: GEO_ENGINE_INFO.openai.model, country: 'DE' },
      { text: '有哪些水泵品牌？', model: GEO_ENGINE_INFO.openai.model, country: 'DE' },
    ]);
    const rows = await results();
    expect(rows).toHaveLength(4);
    expect(rows.find((r) => r.engine === 'openai')).toMatchObject({
      prompt: 'Who makes good pumps?',
      model: GEO_ENGINE_INFO.openai.model,
      error: null,
      mentioned: true,
      cited: true,
      competitors: ['Rival Co'],
      citations: [{ url: 'https://www.acme.example/pumps', title: '', host: 'acme.example' }],
      answer: 'Acme and Rival Co make pumps.',
      searches: 1,
      inputTokens: 1000,
      outputTokens: 200,
      costMicros: 10_200,
    });
    expect(rows.find((r) => r.engine === 'perplexity')).toMatchObject({
      mentioned: false,
      cited: false,
      competitors: ['Rival Co'],
      costMicros: 4000,
    });
    expect(await latestGeoRun(db)).toMatchObject({
      status: 'done',
      source: 'schedule',
      planned: 4,
      answered: 4,
    });
    expect(await monthSpend(db, monthOf(now))).toMatchObject({
      spentMicros: 28_400,
      reservedMicros: 0,
    });

    // The frequency: not again until the interval is (nearly) over.
    expect(await geoRunDue(db, new Date(now.getTime() + 6 * DAY))).toBe(false);
    expect(await run({}, new Date(now.getTime() + 6 * DAY))).toEqual({
      status: 'skipped',
      reason: 'not_due',
    });
    expect(await geoRunDue(db, new Date(now.getTime() + 6.6 * DAY))).toBe(true);
    await limit('5', 'monthly');
    expect(await geoRunDue(db, new Date(now.getTime() + 20 * DAY))).toBe(false);
    expect(await geoRunDue(db, new Date(now.getTime() + 29.6 * DAY))).toBe(true);
    // "Monitor now" does not wait for the interval.
    const id = await requestGeoRun(db, jobs, admin);
    expect(await run({ runId: id })).toMatchObject({ status: 'done', answered: 4 });
    expect(calls).toMatchObject({ openai: 4, perplexity: 4 });
  });

  it('stops at the monthly limit and never spends past it', async () => {
    await engine('openai');
    await prompts('Q1', 'Q2', 'Q3', 'Q4', 'Q5');
    scripts.openai = () => says('Acme.');
    // Each answer costs 10,200; each question reserves 58,048 first. After three answers
    // (30,600 spent) the fourth reservation would reach 88,648.
    await limit('0.08');
    const now = new Date();
    expect(await run({}, now)).toMatchObject({
      status: 'stopped',
      error: 'cost_limit',
      answered: 3,
      failed: 0,
      skipped: 2,
      costMicros: 30_600,
    });
    expect(calls.openai).toBe(3);
    const spend = await monthSpend(db, monthOf(now));
    expect(spend).toMatchObject({ spentMicros: 30_600, reservedMicros: 0 });
    expect(spend.spentMicros).toBeLessThanOrEqual(80_000);
    expect(await latestGeoRun(db)).toMatchObject({ status: 'stopped', error: 'cost_limit' });

    // Nothing more this month, on the schedule or by hand.
    const later = new Date(now.getTime() + 8 * DAY);
    if (monthOf(later) === monthOf(now)) {
      expect(await run({}, later)).toEqual({ status: 'skipped', reason: 'limit_reached' });
    }
    expect(await refusal(requestGeoRun(db, jobs, admin))).toBe('limit_reached');
    expect(calls.openai).toBe(3);
    // The next month starts at nothing. Its 9th is more than a week after any day of this
    // month, so the weekly run is due whatever today's date is.
    const nextMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 9));
    expect(await run({}, nextMonth)).toMatchObject({ status: 'stopped', answered: 3 });
    expect(await monthSpend(db, monthOf(nextMonth))).toMatchObject({ spentMicros: 30_600 });
    // A higher limit lets it go on.
    await limit('1');
    const id = await requestGeoRun(db, jobs, admin);
    expect(await run({ runId: id })).toMatchObject({ status: 'done', answered: 5, skipped: 0 });
  });

  it('holds the limit while all the engines ask at the same time', async () => {
    for (const key of GEO_ENGINES) await engine(key);
    await prompts('Q1', 'Q2', 'Q3');
    // The five reservations of a round add up to 251,252; 0.16 dollars cannot hold them all.
    await limit('0.16');
    const now = new Date();
    const month = monthOf(now);
    let highest = 0;
    const slow: Script = async () => {
      const spend = await monthSpend(db, month);
      highest = Math.max(highest, spend.spentMicros + spend.reservedMicros);
      await new Promise((resolve) => setTimeout(resolve, 20));
      return says('Acme.');
    };
    for (const key of GEO_ENGINES) scripts[key] = slow;

    const result = await run({}, now);
    expect(result).toMatchObject({ status: 'stopped', error: 'cost_limit' });
    if (result.status === 'skipped') throw new Error('the run was skipped');
    expect(result.answered).toBeGreaterThan(0);
    expect(result.answered + result.failed + result.skipped).toBe(15);
    expect(result.skipped).toBeGreaterThan(0);
    // At no moment was more set aside and spent than the limit, and nothing stays reserved.
    expect(highest).toBeGreaterThan(0);
    expect(highest).toBeLessThanOrEqual(160_000);
    const spend = await monthSpend(db, month);
    expect(spend.reservedMicros).toBe(0);
    expect(spend.spentMicros).toBeLessThanOrEqual(160_000);
    expect(spend.spentMicros).toBe(result.costMicros);
    expect(await results()).toHaveLength(result.answered);
  });

  it('counts a failed question by what it may have cost', async () => {
    for (const key of GEO_ENGINES) await engine(key);
    await limit('10');
    await prompts('Q1', 'Q2', 'Q3');
    // OpenAI: refused outright — not billed, and the engine is left for this run.
    scripts.openai = () => ({ ok: false, error: 'auth_failed' });
    // Anthropic: no answer in time — the whole reservation counts, the next question is asked.
    scripts.anthropic = (_q, call) =>
      call === 1 ? { ok: false, error: 'timeout' } : says('Acme.');
    // Perplexity: answered and billed, but nothing usable — counted by its usage.
    scripts.perplexity = (_q, call) =>
      call === 1
        ? { ok: false, error: 'no_answer', usage: { ...USAGE, costUsd: 0.002 } }
        : says('Acme.', [], { ...USAGE, costUsd: 0.003 });
    // Gemini: rate limited once, then fine — one more try, the same question.
    scripts.gemini = (_q, call) =>
      call === 1 ? { ok: false, error: 'rate_limited' } : says('Acme.');
    // DeepSeek: broke off after it had begun, with its usage — counted at its own prices.
    scripts.deepseek = (_q, call) =>
      call === 1 ? { ok: false, error: 'no_answer', usage: USAGE } : says('Acme.');

    const now = new Date();
    const result = await run({}, now);
    const anthropicCeiling = geoCeilingMicros(GEO_ENGINE_INFO.anthropic.prices);
    const geminiAnswer = geoCostMicros(GEO_ENGINE_INFO.gemini.prices, USAGE);
    // 1,000 tokens in at 0.3 and 200 out at 1.2 a million; the search costs nothing.
    const deepseekAnswer = geoCostMicros(GEO_ENGINE_INFO.deepseek.prices, USAGE);
    expect(deepseekAnswer).toBe(540);
    expect(result).toMatchObject({
      status: 'done',
      answered: 2 + 2 + 3 + 2,
      failed: 1 + 1 + 1 + 1,
      // OpenAI's two remaining questions.
      skipped: 2,
      costMicros:
        anthropicCeiling + 2 * 10_200 + (2000 + 2 * 3000) + 3 * geminiAnswer + 3 * deepseekAnswer,
    });
    expect(calls).toEqual({ openai: 1, anthropic: 3, perplexity: 3, gemini: 4, deepseek: 3 });
    const rows = await results();
    const failed = rows.filter((row) => row.error !== null);
    expect(failed.map((row) => [row.engine, row.error, row.costMicros]).sort()).toEqual([
      ['anthropic', 'timeout', anthropicCeiling],
      ['deepseek', 'no_answer', deepseekAnswer],
      ['openai', 'auth_failed', 0],
      ['perplexity', 'no_answer', 2000],
    ]);
    for (const row of failed) {
      expect(row).toMatchObject({ mentioned: false, cited: false, answer: null, citations: null });
    }
    expect(await monthSpend(db, monthOf(now))).toMatchObject({
      spentMicros: result.status === 'skipped' ? -1 : result.costMicros,
      reservedMicros: 0,
    });

    // Still failing after the second try: recorded once, both tries asked.
    calls.gemini = 0;
    scripts = { gemini: () => ({ ok: false, error: 'unavailable' }) };
    await removeGeoEngine(db, 'openai', admin);
    await removeGeoEngine(db, 'anthropic', admin);
    await removeGeoEngine(db, 'perplexity', admin);
    await removeGeoEngine(db, 'deepseek', admin);
    const id = await requestGeoRun(db, jobs, admin);
    expect(await run({ runId: id })).toMatchObject({
      status: 'failed',
      error: 'no_answers',
      answered: 0,
      failed: 3,
      costMicros: 0,
    });
    expect(calls.gemini).toBe(6);
  });

  it('survives an engine that throws and a run that broke off', async () => {
    await engine('openai');
    await limit('5');
    await prompts('Q1');
    scripts.openai = () => {
      throw new Error('adapter bug');
    };
    expect(await run()).toMatchObject({ status: 'failed', error: 'no_answers', failed: 1 });
    expect((await results())[0]).toMatchObject({ error: 'invalid_response', costMicros: 0 });

    // A run that stopped making progress counts as interrupted, and its reservation goes.
    await db.delete(schema.geoRuns);
    const [stuck] = await db
      .insert(schema.geoRuns)
      .values({
        status: 'running',
        source: 'schedule',
        startedAt: new Date(Date.now() - DAY),
        updatedAt: new Date(Date.now() - GEO_RUN_STALE_MS - 1000),
      })
      .returning({ id: schema.geoRuns.id });
    await reserve(db, monthOf(new Date()), OPENAI_CEILING, 5_000_000);
    expect(await currentGeoRun(db)).toBeNull();
    expect(await latestGeoRun(db)).toMatchObject({
      id: stuck!.id,
      status: 'failed',
      error: 'interrupted',
    });
    scripts.openai = () => says('Acme.');
    const id = await requestGeoRun(db, jobs, admin);
    expect(await run({ runId: id })).toMatchObject({ status: 'done', answered: 1 });
    const [closed] = await db.select().from(schema.geoRuns).where(eq(schema.geoRuns.id, stuck!.id));
    expect(closed).toMatchObject({ status: 'failed', error: 'interrupted' });
    // What the broken run had reserved counts as spent, next to the one new answer.
    expect(await monthSpend(db, monthOf(new Date()))).toMatchObject({
      spentMicros: OPENAI_CEILING + 10_200,
      reservedMicros: 0,
    });
  });

  // The review of 1.1 (docs/adr/0062), A1: an answer the database cannot take as it came.
  it('stores an answer with half an emoji or a NUL character instead of failing the run', async () => {
    await engine('openai');
    await engine('gemini');
    await limit('5');
    await prompts('Q1', 'Q2');
    // 299 letters and an emoji: a cut after 300 UTF-16 units leaves half of the pair.
    const title = `${'t'.repeat(299)}😀 and more`;
    const cut = title.slice(0, 300);
    expect(cut.isWellFormed()).toBe(false);
    scripts.openai = () => ({
      ok: true,
      answer: {
        text: `Acme\u0000 makes ${'x'.repeat(GEO_LIMITS.answerLength - 12)}😀 pumps`,
        citations: [{ url: 'https://www.acme.example/a\u0000b', title: cut }],
        usage: USAGE,
      },
    });
    scripts.gemini = () => says('Acme.');
    expect(await run()).toMatchObject({ status: 'done', answered: 4, failed: 0, error: null });
    const rows = (await results()).filter((row) => row.engine === 'openai');
    expect(rows).toHaveLength(2);
    expect(rows[0]!.error).toBeNull();
    expect(rows[0]!.answer!.startsWith('Acme makes x')).toBe(true);
    expect(rows[0]!.answer!.isWellFormed()).toBe(true);
    expect(rows[0]!.answer!.length).toBeLessThanOrEqual(GEO_LIMITS.answerLength);
    expect(rows[0]!.citations).toEqual([
      {
        url: 'https://www.acme.example/ab',
        title: `${'t'.repeat(299)}\ufffd`,
        host: 'acme.example',
      },
    ]);
    // The adapters cut the same way: a title of 299 letters and an emoji keeps no half pair.
    const { result } = await ask('openai', {
      output: [
        {
          type: 'message',
          content: [
            {
              type: 'output_text',
              text: 'Acme.\u0000',
              annotations: [{ type: 'url_citation', url: 'https://a.example/', title }],
            },
          ],
        },
      ],
    });
    if (!result.ok) throw new Error('no answer');
    expect(result.answer.text).toBe('Acme.');
    expect(result.answer.citations[0]!.title).toBe('t'.repeat(299));
  });

  /** Makes the database refuse result rows: all of one engine, or only those with an answer. */
  const refuseResults = async (condition: string) => {
    await db.execute(
      sql.raw(`create or replace function refuse_results() returns trigger language plpgsql as $$
        begin
          if ${condition} then raise exception 'refused by the test'; end if;
          return new;
        end $$`),
    );
    await db.execute(
      sql`create trigger refuse_results before insert on geo_results for each row execute function refuse_results()`,
    );
  };

  it('counts an answer that cannot be stored as failed and goes on', async () => {
    await engine('openai');
    await limit('5');
    await prompts('Q1', 'Q2', 'Q3');
    scripts.openai = () => says('Acme.');
    await refuseResults(`new.prompt = 'Q2' and new.answer is not null`);
    const now = new Date();
    expect(await run({}, now)).toMatchObject({
      status: 'done',
      answered: 2,
      failed: 1,
      skipped: 0,
      costMicros: 3 * 10_200,
    });
    expect((await results()).map((row) => [row.prompt, row.error, row.costMicros])).toEqual([
      ['Q1', null, 10_200],
      ['Q2', 'not_stored', 10_200],
      ['Q3', null, 10_200],
    ]);
    expect(await monthSpend(db, monthOf(now))).toMatchObject({
      spentMicros: 30_600,
      reservedMicros: 0,
    });
  });

  it('stops every engine and waits for them when the database refuses results', async () => {
    for (const key of GEO_ENGINES) await engine(key);
    await limit('5');
    await prompts('Q1', 'Q2', 'Q3', 'Q4', 'Q5', 'Q6');
    for (const key of GEO_ENGINES) {
      scripts[key] = async () => {
        await new Promise((resolve) => setTimeout(resolve, key === 'openai' ? 5 : 40));
        return says('Acme.');
      };
    }
    // OpenAI's rows are refused whatever they hold: nothing about this run can be trusted.
    await refuseResults(`new.engine = 'openai'`);
    const now = new Date();
    const result = await run({}, now);
    if (result.status === 'skipped') throw new Error('the run was skipped');
    expect(result).toMatchObject({ status: 'failed', error: 'unexpected' });
    const asked = { ...calls };
    // OpenAI was asked once; the others finished the question they were at and stopped.
    expect(asked.openai).toBe(1);
    for (const key of ['anthropic', 'perplexity', 'gemini', 'deepseek'] as const) {
      expect(asked[key]).toBeLessThanOrEqual(2);
    }
    expect(result.answered + result.failed + result.skipped).toBe(30);
    // Nothing goes on behind the closed run: no engine is asked later, nothing stays
    // reserved, and what was spent is what the run says, the lost answer included.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(calls).toEqual(asked);
    const spend = await monthSpend(db, monthOf(now));
    expect(spend.reservedMicros).toBe(0);
    expect(spend.spentMicros).toBe(result.costMicros);
    expect(result.costMicros).toBeGreaterThanOrEqual(10_200);
    expect(await currentGeoRun(db)).toBeNull();
    expect(await latestGeoRun(db)).toMatchObject({
      status: 'failed',
      error: 'unexpected',
      costMicros: result.costMicros,
    });
  });

  // B1: reservations a broken run left behind.
  it('counts what a broken run left reserved before it judges the month', async () => {
    await engine('openai');
    await prompts('Q1');
    scripts.openai = () => says('Acme.');
    const now = new Date();
    const month = monthOf(now);
    // 0.20 dollars: two reservations were left (116,096); a third question (58,048) fits.
    await limit('0.2');
    await reserve(db, month, OPENAI_CEILING, 200_000);
    await reserve(db, month, OPENAI_CEILING, 200_000);
    const id = await requestGeoRun(db, jobs, admin, now);
    expect(await monthSpend(db, month)).toMatchObject({
      spentMicros: 2 * OPENAI_CEILING,
      reservedMicros: 0,
    });
    expect(await run({ runId: id }, now)).toMatchObject({ status: 'done', answered: 1 });
    // With 20,000 more left behind, 146,296 are spent: another question does not fit, and the refusal leaves the
    // amounts as they are shown — nothing is hidden in a reservation.
    await reserve(db, month, 20_000, 200_000);
    expect(await refusal(requestGeoRun(db, jobs, admin, now))).toBe('limit_reached');
    const spend = await monthSpend(db, month);
    expect(spend).toMatchObject({
      spentMicros: 2 * OPENAI_CEILING + 10_200 + 20_000,
      reservedMicros: 0,
    });
    expect(spend.spentMicros).toBeLessThanOrEqual(200_000);
    // The daily look closes them too, although it starts nothing.
    await reserve(db, month, 5000, 200_000);
    expect(await run({}, now)).toEqual({ status: 'skipped', reason: 'limit_reached' });
    expect((await monthSpend(db, month)).reservedMicros).toBe(0);
  });

  // B2: nothing more on the schedule in a month in which a run stopped at the limit.
  it('starts no further run on the schedule in a month that reached the limit', async () => {
    // Gemini reserves 91,192 a question, Perplexity 21,144: 0.05 dollars hold only the latter.
    await engine('perplexity');
    await engine('gemini');
    await prompts('Q1');
    scripts.perplexity = () => says('Acme.', [], { ...USAGE, costUsd: 0.001 });
    await limit('0.05');
    const now = new Date(Date.UTC(2027, 2, 3, 7, 15));
    const first = await run({}, now);
    expect(first).toMatchObject({ status: 'stopped', error: 'cost_limit' });
    expect(calls.gemini).toBe(0);
    const rowsAfter = (await db.select().from(schema.geoRuns)).length;
    // The next days of the same month: no run, no row, no question — whether or not the
    // stopped run had asked anything.
    for (const days of [1, 2, 8, 20]) {
      const later = new Date(now.getTime() + days * DAY);
      expect(await run({}, later)).toEqual({ status: 'skipped', reason: 'limit_reached' });
    }
    expect(await db.select().from(schema.geoRuns)).toHaveLength(rowsAfter);
    const asked = { ...calls };
    // "Monitor now" is the admin's own decision and still works while a question fits.
    const id = await requestGeoRun(db, jobs, admin, now);
    await run({ runId: id }, now);
    // A lower or equal limit changes nothing; a higher one lets the schedule go on.
    await limit('0.04');
    const due = new Date(now.getTime() + 9 * DAY);
    expect(await run({}, due)).toEqual({ status: 'skipped', reason: 'limit_reached' });
    await limit('1');
    expect(await run({}, due)).toMatchObject({ status: 'done' });
    expect(calls.gemini).toBe(1);
    expect(calls.perplexity).toBeGreaterThan(asked.perplexity);
    // And the next month starts free again.
    await limit('0.05');
    await db.delete(schema.geoRuns);
    const stopped = await run({}, new Date(Date.UTC(2027, 3, 10, 7, 15)));
    expect(stopped).toMatchObject({ status: 'stopped', error: 'cost_limit' });
    expect(await run({}, new Date(Date.UTC(2027, 3, 20, 7, 15)))).toEqual({
      status: 'skipped',
      reason: 'limit_reached',
    });
    expect(await run({}, new Date(Date.UTC(2027, 4, 1, 7, 15)))).toMatchObject({
      status: 'stopped',
    });
  });

  // docs/adr/0063: the fifth engine is held by the same limit in the same way.
  it('holds DeepSeek to the monthly limit like every other engine', async () => {
    const DEEPSEEK_CEILING = geoCeilingMicros(GEO_ENGINE_INFO.deepseek.prices);
    expect(DEEPSEEK_CEILING).toBe(22_916);
    const answer = { inputTokens: 20_000, outputTokens: 800, searches: 3, costUsd: null };
    await engine('openai');
    await engine('deepseek');
    await prompts('Q1', 'Q2', 'Q3', 'Q4');
    scripts.deepseek = () => says('Acme.', [], answer);

    // Another engine failing does not take DeepSeek with it, nor the other way round.
    scripts.openai = () => ({ ok: false, error: 'billing' });
    await limit('10');
    const march = new Date(Date.UTC(2027, 2, 3, 7, 15));
    expect(await run({}, march)).toMatchObject({
      status: 'done',
      answered: 4,
      failed: 1,
      skipped: 3,
      costMicros: 4 * 6960,
    });
    scripts.openai = () => says('Acme.');
    scripts.deepseek = () => ({ ok: false, error: 'billing' });
    const id = await requestGeoRun(db, jobs, admin);
    expect(await run({ runId: id })).toMatchObject({ answered: 4, failed: 1, skipped: 3 });
    expect(calls).toMatchObject({ openai: 5, deepseek: 5 });
    await removeGeoEngine(db, 'openai', admin);
    scripts.deepseek = () => says('Acme.', [], answer);

    // Each question reserves 22,916 and costs 6,960: with 0.04 dollars the fourth
    // reservation (20,880 spent + 22,916) does not fit.
    await db.delete(schema.geoRuns);
    await limit('0.04');
    const april = new Date(Date.UTC(2027, 3, 5, 7, 15));
    calls.deepseek = 0;
    expect(await run({}, april)).toMatchObject({
      status: 'stopped',
      error: 'cost_limit',
      answered: 3,
      skipped: 1,
      costMicros: 3 * 6960,
    });
    expect(calls.deepseek).toBe(3);
    expect(await monthSpend(db, monthOf(april))).toEqual({
      month: '2027-04',
      spentMicros: 20_880,
      reservedMicros: 0,
    });
    // Nothing more on the schedule that month, and nothing by hand while no question fits.
    for (const days of [1, 8, 20]) {
      expect(await run({}, new Date(april.getTime() + days * DAY))).toEqual({
        status: 'skipped',
        reason: 'limit_reached',
      });
    }
    expect(await refusal(requestGeoRun(db, jobs, admin, april))).toBe('limit_reached');
    expect(calls.deepseek).toBe(3);

    // What a run that broke off left reserved counts as spent before the month is judged.
    const may = new Date(Date.UTC(2027, 4, 4, 7, 15));
    await db.delete(schema.geoRuns);
    await reserve(db, monthOf(may), DEEPSEEK_CEILING, 40_000);
    expect(await run({}, may)).toEqual({ status: 'skipped', reason: 'limit_reached' });
    expect(await monthSpend(db, monthOf(may))).toMatchObject({
      spentMicros: DEEPSEEK_CEILING,
      reservedMicros: 0,
    });

    // The switch, the limit and the engine are looked at again before every question.
    await limit('10');
    const june = new Date(Date.UTC(2027, 5, 7, 7, 15));
    calls.deepseek = 0;
    scripts.deepseek = (_q, call) => {
      if (call === 2) moduleOn = false;
      return says('Acme.', [], answer);
    };
    expect(await run({}, june)).toMatchObject({ answered: 2, skipped: 2, costMicros: 2 * 6960 });
    expect(calls.deepseek).toBe(2);
    moduleOn = true;
    await db.delete(schema.geoRuns);
    calls.deepseek = 0;
    scripts.deepseek = async (_q, call) => {
      if (call === 1) await removeGeoEngine(db, 'deepseek', admin);
      return says('Acme.', [], answer);
    };
    const july = new Date(Date.UTC(2027, 6, 6, 7, 15));
    expect(await run({}, july)).toMatchObject({ answered: 1, skipped: 3 });
    expect(calls.deepseek).toBe(1);
    expect((await monthSpend(db, monthOf(july))).reservedMicros).toBe(0);
  });

  // B7: what changes while a run works counts from the next question on.
  it('stops asking when the module is switched off or the limit goes while it runs', async () => {
    await engine('openai');
    await engine('gemini');
    await prompts('Q1', 'Q2', 'Q3', 'Q4');
    await limit('5');
    scripts.gemini = () => says('Acme.');
    scripts.openai = (_q, call) => {
      if (call === 2) moduleOn = false;
      return says('Acme.');
    };
    const off = await run();
    expect(off).toMatchObject({ status: 'failed', error: 'module_off' });
    expect(calls.openai).toBe(2);
    expect(calls.gemini).toBeLessThanOrEqual(3);
    if (off.status === 'skipped') throw new Error('the run was skipped');
    expect(off.answered).toBe(calls.openai + calls.gemini);
    expect(off.answered + off.skipped).toBe(8);

    // The limit is lowered below what is spent: the next reservation does not fit.
    moduleOn = true;
    await removeGeoEngine(db, 'gemini', admin);
    calls.openai = 0;
    scripts.openai = async (_q, call) => {
      if (call === 2) await limit('0.03');
      return says('Acme.');
    };
    let id = await requestGeoRun(db, jobs, admin);
    expect(await run({ runId: id })).toMatchObject({
      status: 'stopped',
      error: 'cost_limit',
      answered: 2,
      skipped: 2,
    });
    expect(calls.openai).toBe(2);

    // The limit is taken away altogether: no question without a limit (chapter 25).
    await limit('5');
    calls.openai = 0;
    scripts.openai = async (_q, call) => {
      if (call === 1) await limit('');
      return says('Acme.');
    };
    id = await requestGeoRun(db, jobs, admin);
    expect(await run({ runId: id })).toMatchObject({
      status: 'failed',
      error: 'limit_removed',
      answered: 1,
      skipped: 3,
    });
    expect(calls.openai).toBe(1);
  });

  it('leaves an engine whose key was removed or changed, and a question that was paused', async () => {
    await engine('openai');
    await engine('perplexity');
    await limit('5');
    await prompts('Q1', 'Q2', 'Q3');
    const [, second, third] = await listPrompts(db);
    scripts.perplexity = async (_q, call) => {
      // After its first answer Perplexity is taken out; OpenAI gets another key.
      if (call === 1) {
        await removeGeoEngine(db, 'perplexity', admin);
        await updatePrompt(db, third!.id, { enabled: false }, admin);
      }
      return says('Acme.');
    };
    scripts.openai = async (q) => {
      // Slower than Perplexity, so its second question sees the paused third one.
      await new Promise((resolve) => setTimeout(resolve, 60));
      if (q.text === 'Q2') {
        await saveGeoEngine(
          db,
          {
            engine: 'openai',
            apiKey: 'another-key-0002',
            model: '',
            input: '',
            output: '',
            search: '',
          },
          admin,
          encryptionKey,
        );
      }
      return says('Acme.');
    };
    expect(second!.text).toBe('Q2');
    expect(await run()).toMatchObject({ status: 'done', answered: 3, failed: 0, skipped: 3 });
    // Perplexity: Q1 only. OpenAI: Q1 and Q2; Q3 was paused (and the key had changed).
    expect(calls).toMatchObject({ perplexity: 1, openai: 2 });
  });

  // B8: a run nobody took in time is shown as interrupted, and stays that.
  it('never starts a run the page has shown as interrupted', async () => {
    await engine('openai');
    await limit('5');
    await prompts('Q1');
    scripts.openai = () => says('Acme.');
    const id = await requestGeoRun(db, jobs, admin);
    // No worker for a quarter of an hour.
    await db
      .update(schema.geoRuns)
      .set({ updatedAt: new Date(Date.now() - GEO_RUN_STALE_MS - 1000) });
    expect(await latestGeoRun(db)).toMatchObject({ id, status: 'failed', error: 'interrupted' });
    expect(await run({ runId: id })).toEqual({ status: 'skipped', reason: 'expired' });
    expect(calls.openai).toBe(0);
    const [row] = await db.select().from(schema.geoRuns).where(eq(schema.geoRuns.id, id));
    expect(row).toMatchObject({ status: 'failed', error: 'interrupted', costMicros: 0 });
    expect(await monthSpend(db, monthOf(new Date()))).toMatchObject({ spentMicros: 0 });
    // The same when a later request closed it first.
    const again = await requestGeoRun(db, jobs, admin);
    await db
      .update(schema.geoRuns)
      .set({ updatedAt: new Date(Date.now() - GEO_RUN_STALE_MS - 1000) })
      .where(eq(schema.geoRuns.id, again));
    const third = await requestGeoRun(db, jobs, admin);
    expect(await run({ runId: again })).toEqual({ status: 'skipped', reason: 'run_pending' });
    expect(await run({ runId: third })).toMatchObject({ status: 'done', answered: 1 });
    expect(calls.openai).toBe(1);
  });

  it('never lets two runs ask at the same time', async () => {
    await engine('openai');
    await limit('5');
    await prompts('Q1', 'Q2', 'Q3');
    let atOnce = 0;
    let most = 0;
    scripts.openai = async () => {
      atOnce += 1;
      most = Math.max(most, atOnce);
      await new Promise((resolve) => setTimeout(resolve, 30));
      atOnce -= 1;
      return says('Acme.');
    };
    // The daily job delivered three times at once: one run, the others have nothing to do.
    const daily = await Promise.all([run(), run(), run()]);
    expect(daily.filter((result) => result.status === 'done')).toHaveLength(1);
    expect(daily.filter((result) => result.status === 'skipped')).toHaveLength(2);
    expect(calls.openai).toBe(3);
    // A manual run's job delivered twice at once, next to the daily one.
    const id = await requestGeoRun(db, jobs, admin);
    const manual = await Promise.all([run({ runId: id }), run({ runId: id }), run()]);
    expect(manual.filter((result) => result.status === 'done')).toHaveLength(1);
    expect(calls.openai).toBe(6);
    expect(most).toBe(1);
    expect(await db.select().from(schema.geoRuns)).toHaveLength(2);
  });

  it('keeps a run that was closed as interrupted from spending when it comes back', async () => {
    await engine('openai');
    await limit('0.12');
    await prompts('Q1', 'Q2', 'Q3', 'Q4');
    const now = new Date();
    const month = monthOf(now);
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    scripts.openai = async (_q, call) => {
      // The first run hangs in its first question (a frozen process, a lost connection).
      if (call === 1) await held;
      return says('Acme.');
    };
    const first = run({}, now);
    await expect.poll(() => calls.openai).toBe(1);
    // Ten minutes without progress: the page calls it interrupted, an admin starts another.
    await db
      .update(schema.geoRuns)
      .set({ updatedAt: new Date(Date.now() - GEO_RUN_STALE_MS - 1000) });
    const id = await requestGeoRun(db, jobs, admin, now);
    // The hanging question was counted in full when the old run was closed.
    expect(await monthSpend(db, month)).toMatchObject({ spentMicros: OPENAI_CEILING });
    const second = await run({ runId: id }, now);
    // 58,048 + 10,200 are spent after its first answer: a second reservation passes 120,000.
    expect(second).toMatchObject({ status: 'stopped', error: 'cost_limit', answered: 1 });
    // The first run wakes up: its answer is counted at its real cost, it asks nothing more
    // and does not touch its row, which already says interrupted.
    release();
    expect(await first).toMatchObject({ status: 'failed', error: 'interrupted', answered: 1 });
    expect(calls.openai).toBe(2);
    const spend = await monthSpend(db, month);
    expect(spend).toMatchObject({ spentMicros: 2 * 10_200, reservedMicros: 0 });
    expect(spend.spentMicros).toBeLessThanOrEqual(120_000);
    const rows = await db.select().from(schema.geoRuns).orderBy(asc(schema.geoRuns.createdAt));
    expect(rows.map((row) => [row.status, row.error])).toEqual([
      ['failed', 'interrupted'],
      ['stopped', 'cost_limit'],
    ]);
  });

  it('reserves again before the second try of a question', async () => {
    await engine('openai');
    await prompts('Q1', 'Q2');
    // An unavailable engine that billed the first try: 40,000 by its usage.
    const billed: GeoUsage = { inputTokens: 0, outputTokens: 0, searches: 4, costUsd: null };
    scripts.openai = (_q, call) =>
      call === 1 ? { ok: false, error: 'unavailable', usage: billed } : says('Acme.');
    // 0.09 dollars: the first try fits (58,048); after it cost 40,000 a second does not.
    await limit('0.09');
    const now = new Date();
    expect(await run({}, now)).toMatchObject({
      status: 'stopped',
      error: 'cost_limit',
      answered: 0,
      failed: 1,
      skipped: 1,
      costMicros: 40_000,
    });
    expect(calls.openai).toBe(1);
    expect(await monthSpend(db, monthOf(now))).toMatchObject({
      spentMicros: 40_000,
      reservedMicros: 0,
    });
  });

  it('reports rates per engine and run, the competitors and the cited domains', async () => {
    await engine('openai');
    await engine('anthropic');
    await limit('5');
    await saveCompetitors(db, 'Rival Co\nOther Inc', admin);
    await prompts('Q1', 'Q2');
    const [first, second] = await listPrompts(db);
    const now = new Date();
    scripts.openai = (q) =>
      q.text === 'Q1'
        ? says('Acme, Rival Co.', [
            'https://acme.example/a',
            'https://acme.example/b',
            'https://wiki.example/',
          ])
        : says('Rival Co and Other Inc.', ['https://wiki.example/x']);
    scripts.anthropic = (q) =>
      q.text === 'Q1' ? says('Acme.') : { ok: false, error: 'unavailable' };
    await run({}, new Date(now.getTime() - 10 * DAY));
    scripts.openai = () => says('Acme.', ['https://www.acme.example/']);
    scripts.anthropic = () => says('Nothing.');
    await run({}, new Date(now.getTime() - 2 * DAY));

    const report = await citationReport(db, { days: 28, manage: true, now });
    expect(report).toMatchObject({
      days: 28,
      engines: ['openai', 'anthropic'],
      seen: ['openai', 'anthropic'],
      frequency: 'weekly',
      problem: null,
      running: null,
      latest: { status: 'done', answered: 4 },
    });
    expect(report.trend.map((point) => point.engines)).toEqual([
      {
        openai: { mentionRate: 0.5, citeRate: 0.5 },
        // One answer of two questions: the failed one is not part of the share.
        anthropic: { mentionRate: 1, citeRate: 0 },
      },
      {
        openai: { mentionRate: 1, citeRate: 1 },
        anthropic: { mentionRate: 0, citeRate: 0 },
      },
    ]);
    expect(report.totals).toEqual([
      {
        engine: 'openai',
        asked: 4,
        failed: 0,
        answered: 4,
        mentioned: 3,
        cited: 3,
        mentionRate: 0.75,
        citeRate: 0.75,
      },
      {
        engine: 'anthropic',
        asked: 4,
        failed: 1,
        answered: 3,
        mentioned: 1,
        cited: 0,
        mentionRate: 1 / 3,
        citeRate: 0,
      },
    ]);
    expect(report.competitors).toEqual([
      { name: 'Rival Co', answers: 2 },
      { name: 'Other Inc', answers: 1 },
    ]);
    // A domain counts once per answer, however many of its pages are linked.
    expect(report.domains).toEqual([
      { name: 'acme.example', answers: 3 },
      { name: 'wiki.example', answers: 2 },
    ]);
    expect(
      report.prompts.map((p) => [p.text, p.latest.map((l) => [l.engine, l.mentioned, l.cited])]),
    ).toEqual([
      [
        'Q1',
        [
          ['openai', true, true],
          ['anthropic', false, false],
        ],
      ],
      [
        'Q2',
        [
          ['openai', true, true],
          ['anthropic', false, false],
        ],
      ],
    ]);
    expect(report.cost).toMatchObject({ limitMicros: 5_000_000 });

    // Seven days: only the second run. Those who cannot manage see no money.
    const week = await citationReport(db, { days: 7, manage: false, now });
    expect(week.trend).toHaveLength(1);
    expect(week.totals.map((t) => t.asked)).toEqual([2, 2]);
    expect(week.competitors).toEqual([]);
    expect(week.cost).toBeNull();

    // A deleted question keeps counting; its page is gone.
    const detail = await promptDetail(db, second!.id);
    expect(detail!.engines.map((e) => [e.engine, e.results.map((r) => r.error)])).toEqual([
      ['openai', [null, null]],
      ['anthropic', [null, 'unavailable']],
    ]);
    expect(detail!.engines[0]!.results[0]).toMatchObject({
      answer: 'Acme.',
      citations: [{ host: 'acme.example' }],
      mentioned: true,
      cited: true,
    });
    await deletePrompt(db, second!.id, admin);
    expect(await promptDetail(db, second!.id)).toBeNull();
    expect(await promptDetail(db, 'nonsense')).toBeNull();
    const after = await citationReport(db, { days: 28, manage: true, now });
    expect(after.totals.map((t) => t.asked)).toEqual([4, 4]);
    expect(after.prompts.map((p) => p.id)).toEqual([first!.id]);
  });

  it('drops the answers’ text after 90 days and the results after 490', async () => {
    await engine('openai');
    await limit('5');
    await prompts('Q1');
    scripts.openai = () => says('Acme.', ['https://acme.example/']);
    const now = new Date();
    await run({}, new Date(now.getTime() - 500 * DAY));
    await run({}, new Date(now.getTime() - 100 * DAY));
    await run({}, new Date(now.getTime() - 10 * DAY));
    // `created_at` is when the row was written: move it with the run's own time.
    await db.execute(sql`update geo_runs set created_at = started_at`);

    expect(await cleanupGeoData(db, now)).toEqual({ geoAnswers: 2, geoRuns: 1 });
    const rows = await results();
    expect(
      rows.map((row) => [row.answer, row.citations === null, row.mentioned, row.cited]),
    ).toEqual([
      [null, true, true, true],
      ['Acme.', false, true, true],
    ]);
    expect(await cleanupGeoData(db, now)).toEqual({ geoAnswers: 0, geoRuns: 0 });
    // The month's spend is kept: it is what the limit is checked against.
    expect((await db.select().from(schema.geoSpend)).length).toBeGreaterThan(0);
  });

  it('shows in the system status once an engine and a limit are set', async () => {
    const source = async (now = new Date()) =>
      (await dataSourcesCheck(db, now)).sources.find((s) => s.key === GEO_SOURCE);
    expect(await source()).toBeUndefined();
    await engine('openai');
    expect(await source()).toBeUndefined();
    await limit('0.08');
    // Set up, never ran: fine for one interval and three days.
    expect(await source()).toMatchObject({ status: 'ok', reasons: [], lastSuccessAt: null });
    expect(await source(new Date(Date.now() + 9 * DAY))).toMatchObject({ status: 'ok' });
    expect(await source(new Date(Date.now() + 10.1 * DAY))).toMatchObject({
      status: 'warn',
      reasons: ['sync_late'],
    });
    await limit('0.08', 'monthly');
    expect(await source(new Date(Date.now() + 32 * DAY))).toMatchObject({ status: 'ok' });
    expect(await source(new Date(Date.now() + 34 * DAY))).toMatchObject({ status: 'warn' });

    await prompts('Q1');
    scripts.openai = () => says('Acme.');
    await run();
    expect(await source()).toMatchObject({ status: 'ok', reasons: [], error: null });
    expect((await source())!.lastSuccessAt).not.toBeNull();

    // Stopped at the limit: a warning that names it.
    await prompts('Q2', 'Q3', 'Q4', 'Q5');
    const id = await requestGeoRun(db, jobs, admin);
    expect(await run({ runId: id })).toMatchObject({ status: 'stopped' });
    expect(await source()).toMatchObject({
      status: 'warn',
      reasons: ['sync_failed'],
      error: 'cost_limit',
    });
    // Without a limit monitoring is off, by choice: not listed.
    await limit('');
    expect(await source()).toBeUndefined();
  });

  it('exports the dashboards’ five settings, nothing secret, and rebuilds them on an empty database', async () => {
    // Everything the dashboards can be set up with (chapter 3, "运营"; docs/adr/0061).
    await engine('openai');
    await prompts('Who makes good pumps?');
    await limit('12.5', 'monthly');
    await saveCompetitors(db, 'Globex\nInitech', admin);
    await updateInstanceConfig(db, (config) => ({
      ...config,
      insights: { ...config.insights, defaultCountry: 'DE', aiSources: ['chat.example.com'] },
    }));
    const exported = await exportInstanceConfig(db);
    expect(exported.insights).toEqual({
      defaultCountry: 'DE',
      aiSources: ['chat.example.com'],
      competitors: ['Globex', 'Initech'],
      monitoring: { frequency: 'monthly', monthlyLimit: 12.5 },
    });
    // Keys, models, prices and the question library are not configuration.
    const yaml = stringifyConfig(exported);
    for (const absent of ['secret-openai-0001', 'apiKey', 'openai', 'Who makes good pumps']) {
      expect(yaml).not.toContain(absent);
    }

    const targetPool = createPool(await freshTestDatabase(baseUrl!, 'insights_geo_export'), 2);
    try {
      await runMigrations(targetPool, migrationSets(migrations, migrationSetNames()));
      const target = createDatabase(targetPool);
      await initializeInstance(target, parseConfigYaml(yaml), { registry, source: 'config-file' });
      expect((await exportInstanceConfig(target)).insights).toEqual(exported.insights);
      // The new instance starts without engines and without questions.
      expect(await activeEngines(target, encryptionKey)).toEqual([]);
      expect(await listPrompts(target)).toEqual([]);
    } finally {
      await targetPool.end();
    }
  });
});
