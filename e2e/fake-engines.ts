// Stands in for the five engines of citation monitoring in the end-to-end tests and in local
// walk-throughs (docs/adr/0060): the list of models and the one call each adapter makes, under
// `/engines/<engine>`. The CMS is pointed at it with BLUEPAX_GEO_ENDPOINT; no request leaves
// the machine and nothing is spent.
//   node e2e/fake-engines.ts [port] [site] [brand] [competitor]   # on its own, for a dev server
// Any key works except one that contains `bad` (401). Each engine answers in its own way, so
// the panel has something to tell apart: OpenAI names the brand and cites the site, Anthropic
// names the competitor, Perplexity names both and cites the site, Gemini names neither,
// DeepSeek names the brand without citing the site. A question that contains `nobody` gets an
// answer without any of them from every engine. DeepSeek's stand-in also refuses what the
// real API is documented to refuse (docs/adr/0063): an option on the search tool, a
// `tool_choice` that names it, `web_search_options`, another model than its two.
// SIGUSR2 takes OpenAI's credit away and gives it back.
import { createServer, type Server } from 'node:http';
import { pathToFileURL } from 'node:url';

export const FAKE_ENGINES = ['openai', 'anthropic', 'perplexity', 'gemini', 'deepseek'] as const;
export type FakeEngine = (typeof FAKE_ENGINES)[number];

export interface FakeEnginesOptions {
  /** The frontend's base URL: what the answers cite. */
  site: string;
  /** A brand term of the site, and a competitor term of the dashboards. */
  brand: string;
  competitor: string;
}

export interface FakeEngines {
  server: Server;
  /** Changed by the test while it runs. */
  state: {
    /** Engines that answer 503. */
    down: Set<FakeEngine>;
    /** Engines whose account has run dry: 429 with the engine's own wording. */
    noCredit: Set<FakeEngine>;
    /** How often each engine listed its models and was asked. */
    requests: Record<FakeEngine, { models: number; ask: number }>;
    /** Every question as it arrived. */
    asked: { engine: FakeEngine; text: string; model: string; country: string }[];
  };
}

type Json = Record<string, unknown>;

/** The usage every answer reports; Perplexity names its cost itself. */
export const FAKE_USAGE = { input: 1200, output: 300, searches: 1, perplexityCost: 0.004 };
/** DeepSeek bills what its searches found as input, so its prompts are longer. */
export const FAKE_DEEPSEEK_INPUT = 6000;

export function createFakeEngines(options: FakeEnginesOptions): FakeEngines {
  const site = options.site.replace(/\/$/, '');
  const state: FakeEngines['state'] = {
    down: new Set(),
    noCredit: new Set(),
    requests: {
      openai: { models: 0, ask: 0 },
      anthropic: { models: 0, ask: 0 },
      perplexity: { models: 0, ask: 0 },
      gemini: { models: 0, ask: 0 },
      deepseek: { models: 0, ask: 0 },
    },
    asked: [],
  };

  /** What an engine answers: its text and the links it rests on. */
  const answer = (engine: FakeEngine, question: string) => {
    const other = { url: 'https://en.wikipedia.org/wiki/Example', title: 'Example' };
    const own = { url: `${site}/en`, title: options.brand };
    const rival = { url: 'https://www.rival.example/products', title: options.competitor };
    if (question.toLowerCase().includes('nobody')) {
      return { text: 'There is no well-known answer to this. [1]', links: [other] };
    }
    switch (engine) {
      case 'openai':
        return { text: `${options.brand} is a good choice. [1]`, links: [own] };
      case 'anthropic':
        return { text: `Many buyers pick ${options.competitor}. [1]`, links: [rival] };
      case 'perplexity':
        return {
          text: `${options.brand} [1] and ${options.competitor} [2] are both named often.`,
          links: [own, rival],
        };
      case 'gemini':
        return { text: 'It depends on what you need. [1]', links: [other] };
      case 'deepseek':
        return { text: `${options.brand} is one of several makers.`, links: [other] };
    }
  };
  const annotations = (links: { url: string; title: string }[]) =>
    links.map((link) => ({ type: 'url_citation', url: link.url, title: link.title }));

  const replies: Record<
    FakeEngine,
    {
      key(headers: Record<string, string | string[] | undefined>): string;
      path: string;
      question(body: Json): { text: string; model: string; country: string };
      refused(status: number, reason: 'key' | 'credit' | 'down'): Json;
      answered(text: string, links: { url: string; title: string }[], model: string): Json;
      /** The address has no version segment after the engine's name. */
      unversioned?: boolean;
      /** The status of an account without credit; 429 unless named. */
      creditStatus?: number;
      /** Why the real API would refuse this request as it is written; null when it would not. */
      invalid?(body: Json): string | null;
    }
  > = {
    openai: {
      key: (headers) => String(headers.authorization ?? '').replace(/^Bearer /, ''),
      path: '/responses',
      question: (body) => {
        const tool = ((body.tools as Json[] | undefined) ?? [])[0] ?? {};
        return {
          text: String(body.input ?? ''),
          model: String(body.model ?? ''),
          country: String((tool.user_location as Json | undefined)?.country ?? ''),
        };
      },
      refused: (_status, reason) => ({
        error:
          reason === 'key'
            ? { code: 'invalid_api_key', message: 'Incorrect API key provided.' }
            : reason === 'credit'
              ? { code: 'insufficient_quota', message: 'You exceeded your current quota.' }
              : { code: 'server_error', message: 'The server had an error.' },
      }),
      answered: (text, links, model) => ({
        id: 'resp_fake',
        model,
        output: [
          { type: 'web_search_call', status: 'completed', action: { type: 'search' } },
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text, annotations: annotations(links) }],
          },
        ],
        usage: { input_tokens: FAKE_USAGE.input, output_tokens: FAKE_USAGE.output },
      }),
    },
    anthropic: {
      key: (headers) => String(headers['x-api-key'] ?? ''),
      path: '/messages',
      question: (body) => {
        const tool = ((body.tools as Json[] | undefined) ?? [])[0] ?? {};
        const message = ((body.messages as Json[] | undefined) ?? [])[0] ?? {};
        return {
          text: String(message.content ?? ''),
          model: String(body.model ?? ''),
          country: String((tool.user_location as Json | undefined)?.country ?? ''),
        };
      },
      refused: (_status, reason) => ({
        type: 'error',
        error:
          reason === 'key'
            ? { type: 'authentication_error', message: 'invalid x-api-key' }
            : reason === 'credit'
              ? { type: 'billing_error', message: 'Your credit balance is too low.' }
              : { type: 'overloaded_error', message: 'Overloaded' },
      }),
      answered: (text, links, model) => ({
        id: 'msg_fake',
        type: 'message',
        role: 'assistant',
        model,
        content: [
          { type: 'server_tool_use', id: 'srvtoolu_fake', name: 'web_search', input: {} },
          { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_fake', content: [] },
          {
            type: 'text',
            text,
            citations: links.map((link) => ({
              type: 'web_search_result_location',
              url: link.url,
              title: link.title,
              cited_text: link.title,
            })),
          },
        ],
        stop_reason: 'end_turn',
        usage: {
          input_tokens: FAKE_USAGE.input,
          output_tokens: FAKE_USAGE.output,
          server_tool_use: { web_search_requests: FAKE_USAGE.searches },
        },
      }),
    },
    perplexity: {
      key: (headers) => String(headers.authorization ?? '').replace(/^Bearer /, ''),
      path: '/agent',
      question: (body) => {
        const tool = ((body.tools as Json[] | undefined) ?? [])[0] ?? {};
        return {
          text: String(body.input ?? ''),
          model: String(body.model ?? body.effort ?? ''),
          country: String((tool.user_location as Json | undefined)?.country ?? ''),
        };
      },
      refused: (_status, reason) => ({
        error:
          reason === 'key'
            ? { type: 'invalid_api_key', message: 'Invalid API key.' }
            : reason === 'credit'
              ? { type: 'insufficient_credit', message: 'Not enough credit.' }
              : { type: 'server_error', message: 'Unavailable.' },
      }),
      answered: (text, links) => ({
        id: 'agent_fake',
        output: [
          {
            type: 'search_results',
            results: links.map((link, index) => ({ id: index + 1, ...link })),
          },
          { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] },
        ],
        usage: {
          input_tokens: FAKE_USAGE.input,
          output_tokens: FAKE_USAGE.output,
          tool_calls_details: { search_web: { invocation: FAKE_USAGE.searches } },
          cost: { total_cost: FAKE_USAGE.perplexityCost },
        },
      }),
    },
    gemini: {
      key: (headers) => String(headers['x-goog-api-key'] ?? ''),
      path: '/interactions',
      question: (body) => ({
        text: String(body.input ?? ''),
        model: String(body.model ?? ''),
        country: '',
      }),
      refused: (status, reason) => ({
        error:
          reason === 'key'
            ? { code: status, status: 'INVALID_ARGUMENT', message: 'API key not valid.' }
            : reason === 'credit'
              ? { code: status, status: 'RESOURCE_EXHAUSTED', message: 'Check your billing.' }
              : { code: status, status: 'UNAVAILABLE', message: 'Unavailable.' },
      }),
      answered: (text, links, model) => ({
        id: 'interaction_fake',
        model,
        status: 'completed',
        steps: [
          { type: 'google_search_call' },
          {
            type: 'model_output',
            content: [{ type: 'text', text, annotations: annotations(links) }],
          },
        ],
        usage: {
          total_input_tokens: FAKE_USAGE.input,
          total_output_tokens: FAKE_USAGE.output,
          grounding_tool_count: [{ type: 'google_search', count: FAKE_USAGE.searches }],
        },
      }),
    },
    deepseek: {
      key: (headers) => String(headers.authorization ?? '').replace(/^Bearer /, ''),
      path: '/chat/completions',
      unversioned: true,
      creditStatus: 402,
      question: (body) => ({
        text: String(((body.messages as Json[] | undefined) ?? [])[0]?.content ?? ''),
        model: String(body.model ?? ''),
        country: '',
      }),
      invalid: (body) => {
        if (body.model !== 'deepseek-flash' && body.model !== 'deepseek-v4-pro') {
          return 'Model Not Exist';
        }
        const messages = body.messages;
        if (!Array.isArray(messages) || messages.length === 0) return 'messages is required';
        if ('web_search_options' in body) {
          return '`web_search_options` is not supported; declare the tools in `tools`';
        }
        const tools = (body.tools as Json[] | undefined) ?? [];
        const search = tools.filter((tool) => tool.type === 'deepseek_web_search');
        if (search.length > 1) return 'tools: `deepseek_web_search` is declared twice';
        if (search.length === 1 && tools.length > 1) {
          return 'tools: other tools cannot be used together with `deepseek_web_search`';
        }
        for (const option of Object.keys(search[0] ?? {})) {
          if (option !== 'type') return `\`${option}\` is not supported by \`deepseek_web_search\``;
        }
        const choice = body.tool_choice;
        if (typeof choice === 'object' && choice !== null) {
          return 'tool_choice: `deepseek_web_search` cannot be forced';
        }
        const format = (body.response_format as Json | undefined)?.type;
        if (format !== undefined && format !== 'text') return 'response_format must be text';
        if (body.logprobs || body.top_logprobs) return 'logprobs is not supported with web tools';
        const limit = body.max_tokens;
        if (
          limit !== undefined &&
          !(typeof limit === 'number' && Number.isInteger(limit) && limit >= 1 && limit <= 393_216)
        ) {
          return 'max_tokens must be between 1 and 393216';
        }
        return null;
      },
      refused: (_status, reason) => ({
        error:
          reason === 'key'
            ? {
                message: 'Authentication Fails, Your api key is invalid',
                type: 'authentication_error',
                param: null,
                code: 'invalid_request_error',
              }
            : reason === 'credit'
              ? { message: 'Insufficient Balance', type: 'unknown_error', param: null, code: null }
              : { message: 'Server Overloaded', type: 'server_error', param: null, code: null },
      }),
      answered: (text, links, model) => ({
        id: 'chatcmpl_fake',
        object: 'chat.completion',
        model,
        choices: [
          {
            index: 0,
            finish_reason: 'stop',
            message: {
              role: 'assistant',
              content: text,
              // Left out altogether when the answer cites nothing.
              ...(links.length > 0 && {
                annotations: links.map((link) => ({
                  type: 'url_citation',
                  url_citation: { ...link, start_index: 0, end_index: [...text].length },
                })),
              }),
              server_tool_calls: [
                {
                  index: 0,
                  calls: [
                    {
                      index: 0,
                      id: 'call_fake',
                      type: 'deepseek_web_search',
                      kind: 'search',
                      action: { type: 'search', queries: ['fake'] },
                      status: 'completed',
                      // Found, not cited: the adapter must not take these for citations.
                      sources: [{ type: 'url', url: `${site}/found-only`, title: 'Found' }],
                    },
                  ],
                },
              ],
            },
          },
        ],
        usage: {
          prompt_tokens: FAKE_DEEPSEEK_INPUT,
          prompt_cache_hit_tokens: 0,
          prompt_cache_miss_tokens: FAKE_DEEPSEEK_INPUT,
          completion_tokens: FAKE_USAGE.output,
          total_tokens: FAKE_DEEPSEEK_INPUT + FAKE_USAGE.output,
          server_tool_use: { tool_search: FAKE_USAGE.searches },
        },
      }),
    },
  };

  const server = createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk) => (raw += String(chunk)));
    request.on('end', () => {
      const send = (status: number, body: unknown) => {
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(JSON.stringify(body));
      };
      const path = new URL(request.url ?? '/', 'http://engines.test').pathname;
      const [, root, name, ...after] = path.split('/');
      const engine = FAKE_ENGINES.find((key) => key === name);
      if (root !== 'engines' || !engine) return send(404, {});
      const reply = replies[engine];
      // What follows the engine's name is its API version, except where there is none.
      const call = `/${(reply.unversioned ? after : after.slice(1)).join('/')}`;
      const key = reply.key(request.headers);
      // Gemini answers a wrong key with 400, the others with 401.
      if (key === '' || key.includes('bad')) {
        return send(engine === 'gemini' ? 400 : 401, reply.refused(400, 'key'));
      }
      if (request.method === 'GET' && call === '/models') {
        state.requests[engine].models += 1;
        return send(200, { data: [{ id: 'fake-model' }], models: [{ name: 'models/fake-model' }] });
      }
      if (request.method !== 'POST' || call !== reply.path) return send(404, {});
      state.requests[engine].ask += 1;
      if (state.down.has(engine)) return send(503, reply.refused(503, 'down'));
      if (state.noCredit.has(engine)) {
        const status = reply.creditStatus ?? 429;
        return send(status, reply.refused(status, 'credit'));
      }
      let body: Json;
      try {
        body = JSON.parse(raw) as Json;
      } catch {
        return send(400, { error: { message: 'not JSON' } });
      }
      const problem = reply.invalid?.(body) ?? null;
      if (problem !== null) {
        return send(400, {
          error: { message: problem, type: 'invalid_request_error', param: null, code: null },
        });
      }
      const question = reply.question(body);
      state.asked.push({ engine, ...question });
      const said = answer(engine, question.text);
      const answered = reply.answered(said.text, said.links, question.model);
      if (engine === 'deepseek') {
        // The real API sends empty lines while a request waits, before the JSON body.
        response.writeHead(200, { 'content-type': 'application/json' });
        return response.end(`\n\n${JSON.stringify(answered)}`);
      }
      return send(200, answered);
    });
  });
  return { server, state };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.argv[2] ?? 7174);
  const engines = createFakeEngines({
    site: process.argv[3] ?? 'http://localhost:5180',
    brand: process.argv[4] ?? 'Bluepax',
    competitor: process.argv[5] ?? 'Rivalco',
  });
  // SIGUSR2 takes OpenAI's credit away and gives it back.
  process.on('SIGUSR2', () => {
    if (!engines.state.noCredit.delete('openai')) engines.state.noCredit.add('openai');
    console.log(`openai without credit: ${engines.state.noCredit.has('openai')}`);
  });
  engines.server.listen(port, '127.0.0.1', () =>
    console.log(`fake engines on http://127.0.0.1:${port}/engines`),
  );
}
