// Stands in for the four engines of citation monitoring in the end-to-end tests and in local
// walk-throughs (docs/adr/0060): the list of models and the one call each adapter makes, under
// `/engines/<engine>`. The CMS is pointed at it with BLUEPAX_GEO_ENDPOINT; no request leaves
// the machine and nothing is spent.
//   node e2e/fake-engines.ts [port] [site] [brand] [competitor]   # on its own, for a dev server
// Any key works except one that contains `bad` (401). Each engine answers in its own way, so
// the panel has something to tell apart: OpenAI names the brand and cites the site, Anthropic
// names the competitor, Perplexity names both and cites the site, Gemini names neither. A
// question that contains `nobody` gets an answer without any of them from every engine.
// SIGUSR2 takes OpenAI's credit away and gives it back.
import { createServer, type Server } from 'node:http';
import { pathToFileURL } from 'node:url';

export const FAKE_ENGINES = ['openai', 'anthropic', 'perplexity', 'gemini'] as const;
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
      const [, root, name, , ...rest] = path.split('/');
      const engine = FAKE_ENGINES.find((key) => key === name);
      if (root !== 'engines' || !engine) return send(404, {});
      const reply = replies[engine];
      const call = `/${rest.join('/')}`;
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
      if (state.noCredit.has(engine)) return send(429, reply.refused(429, 'credit'));
      let body: Json;
      try {
        body = JSON.parse(raw) as Json;
      } catch {
        return send(400, { error: { message: 'not JSON' } });
      }
      const question = reply.question(body);
      state.asked.push({ engine, ...question });
      const said = answer(engine, question.text);
      return send(200, reply.answered(said.text, said.links, question.model));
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
