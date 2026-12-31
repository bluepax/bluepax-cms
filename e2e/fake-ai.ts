// Stands in for the providers of AI writing and translation in the tests and in local
// walk-throughs (docs/adr/0074): the list of models and the one call of each interface, under
// `/ai/<name>/…`. The CMS is pointed at it with BLUEPAX_AI_ENDPOINT; no request leaves the
// machine and nothing is spent.
//   node e2e/fake-ai.ts [port]   # on its own, for a dev server
// `<name>` is anything: a provider's base address is `<endpoint>/<name>/v1` (or whatever path
// follows — an imported engine gets the path of its official address). The interface is told
// by the call: `…/chat/completions` answers like OpenAI's API, `…/messages` like Anthropic's.
// Any key works except one that contains `bad` (401). Some names behave in their own way:
// `nolist` has no list of models (404), so the connection test has to send a message; `quiet`
// has none either and answers that message with tokens but no text, like a model that only
// thought; `thinker` thinks before it answers, as the models of the real providers do by
// default (docs/adr/0082): the thinking takes FAKE_AI_THINKING tokens of the limit, and a
// call that allows no more gets an answer without text that was cut off; `gemini` lists its models as `models/<name>`; `strict` refuses `max_tokens` and
// wants `max_completion_tokens`. A model whose name starts with `missing` does not exist
// (404); a message that contains `refuse` is declined; one that contains `long` is cut off at
// the token limit. A message that asks for a draft (it names the `<body>` section of the
// output format) is answered with a draft in that format, written from the brief's topic; a
// message that asks for an outline ("Answer with the outline only" / "只输出大纲") with a short
// outline. A draft whose brief contains `garble` comes back without its sections, and one
// whose brief contains `hostile` carries a script, an image from elsewhere and a link the
// brief never gave. A draft whose brief contains `unsourced` states figures and standard
// numbers: 50 l/min and ISO 9001 (which the tests' catalog and brand facts hold), and 75 bar,
// EN 12345, 500 customers and IP67, which nothing holds (docs/adr/0077). A message that asks
// for a translation (it carries numbered `<field id="1">` entries; docs/adr/0078) gets every
// field back under its number with `[<target language>] ` in front of its text, the numbered
// marks of rich text kept; a slug field gets the target language and the title. Fields that
// contain `garble` make the answer come back without any field, `dropfield` leaves the last
// field out, `hostile` adds a script and a link nobody asked for, `badmark` a numbered tag the source
// does not have, and `unsourced`
// adds 75 bar and EN 12345 to the field. SIGUSR2 takes the credit of `openai` away and gives
// it back. Four more names answer a call the way a careless gateway can (docs/adr/0081):
// `nousage` leaves the usage out, `zerousage` reports it as zeros, `nochoices` answers without
// any choice or content, and `cutoff` breaks the connection in the middle of the answer.
import { createServer, type Server } from 'node:http';
import { pathToFileURL } from 'node:url';

/** The models every list names (`nolist` and `quiet` have no list). */
export const FAKE_AI_MODELS = [
  'gpt-6.2-sol',
  'claude-opus-5-6',
  'gemini-helium',
  'deepseek-v4-pro',
  'fake-model',
] as const;

/** Tokens the `thinker` spends before its answer starts. */
export const FAKE_AI_THINKING = 5_000;

/** The usage every answer reports. */
export const FAKE_AI_USAGE = { input: 1000, output: 200 };

export interface FakeAiRequest {
  name: string;
  interface: 'openai' | 'anthropic';
  call: 'models' | 'complete';
  /** The key as it arrived. */
  key: string;
  model: string;
  body: Record<string, unknown> | null;
}

export interface FakeAi {
  server: Server;
  /** Changed by the test while it runs. */
  state: {
    /** Names that answer 503. */
    down: Set<string>;
    /** Names that answer 429 without `retry`: asked too often. */
    busy: Set<string>;
    /** Names whose account has run dry. */
    noCredit: Set<string>;
    /** Every request as it arrived. */
    requests: FakeAiRequest[];
  };
}

type Json = Record<string, unknown>;

/** The topic of a brief as the built-in templates put it into a prompt. */
const topicOf = (prompt: string) =>
  /(?:Topic|选题)[:：]\s*(.+)/.exec(prompt)?.[1]?.trim() ?? 'A topic';

/** The first internal link a draft prompt offers: `- title: /path`. */
const linkOf = (prompt: string) => /^- (.+): (\/\S*)$/m.exec(prompt);

/**
 * The addresses a test wants a draft to link to, whatever the brief allows: every line
 * `linkprobe <href>` of the prompt (a test writes them into the brief's outline). The draft
 * gets one paragraph for each, `[probe-a](<href>)`, `[probe-b](…)` and so on in their order.
 */
const probesOf = (prompt: string) =>
  [...prompt.matchAll(/^linkprobe (\S+)$/gm)].map((match) => match[1]!);

/** What stands in for a model's outline. */
export function fakeOutline(prompt: string): string {
  const topic = topicOf(prompt);
  return [
    `What ${topic} is`,
    '- A direct answer',
    '- Why it matters',
    'How to choose',
    '- Three points',
  ].join('\n');
}

/** What stands in for a model's draft: every section of the output format. */
export function fakeDraft(prompt: string): string {
  const topic = topicOf(prompt);
  if (prompt.includes('garble')) return `Here is your article about ${topic}. Enjoy!`;
  const link = linkOf(prompt);
  const hostile = prompt.includes('hostile')
    ? [
        '',
        '<script>alert(1)</script>',
        '',
        '![a chart](https://elsewhere.example/chart.png)',
        '',
        'See [this offer](https://elsewhere.example/offer) and <b onclick="x()">this</b>.',
      ]
    : [];
  const unsourced = prompt.includes('unsourced');
  const figures = unsourced
    ? [
        '',
        '## The numbers',
        '',
        'The pump delivers 50 l/min at 75 bar and is certified to ISO 9001 and EN 12345.',
        '',
        'More than 500 customers have relied on it since 2019, in 3 steps. It is rated IP67 and runs at 75 bar all day.',
      ]
    : [];
  return [
    `<title>${topic}: a practical guide</title>`,
    `<slug>${topic}</slug>`,
    `<meta_description>What to know about ${topic}, in plain words.</meta_description>`,
    `<summary>A short guide to ${topic}.${unsourced ? ' Rated for 75 bar.' : ''}</summary>`,
    '<key_takeaways>',
    `- ${topic} starts with the question you need answered.`,
    '- Check the facts against the product data.',
    '- Keep it short.',
    '</key_takeaways>',
    '<image_alts>',
    `A diagram that explains ${topic}`,
    'A photo of the product in use',
    '</image_alts>',
    '<body>',
    `**${topic}** comes down to three things.`,
    '',
    '## What it is',
    '',
    `A paragraph about ${topic} with *emphasis*${link ? ` and a link to [${link[1]}](${link[2]})` : ''}.`,
    '',
    '- First point',
    '- Second point',
    '',
    '## How to choose',
    '',
    '| Option | Good for |',
    '| --- | --- |',
    '| A | Small sites |',
    '| B | Large sites |',
    ...figures,
    ...probesOf(prompt).flatMap((href, n) => [
      '',
      `[probe-${String.fromCharCode(97 + n)}](${href})`,
    ]),
    ...hostile,
    '</body>',
  ].join('\n');
}

/** The fields of a translation prompt: `<field id="1" kind="slug">…</field>`. */
const FIELD = /<field id="(\d+)"(?: kind="(slug|alt)")?>([\s\S]*?)<\/field>/g;

/** Whether a prompt asks for a translation: it carries numbered fields. */
export const isTranslationPrompt = (prompt: string) => /<field id="\d+"/.test(prompt);

/** What stands in for a model's translation: every field, under its number. */
export function fakeTranslation(prompt: string): string {
  // The target language as the prompt names it, with its code last: `into German (de).`,
  // `into Chinese (China) (zh-CN).`, `本地化为德语 (de)。`.
  const target = /(?:into|本地化为)[^\n.。]*\(([A-Za-z0-9-]+)\)[.。]/.exec(prompt)?.[1] ?? 'xx';
  const fields = [...prompt.matchAll(FIELD)];
  if (fields.some((field) => field[3]!.includes('garble'))) {
    return 'Here is your translation. I hope it helps!';
  }
  const kept = fields.some((field) => field[3]!.includes('dropfield'))
    ? fields.slice(0, -1)
    : fields;
  return [
    'Sure, here are the fields:',
    ...kept.map(([, id, kind, text]) => {
      if (kind === 'slug')
        return `<field id="${Number(id)}">${target.toUpperCase()} ${text}!</field>`;
      const hostile = text!.includes('hostile')
        ? ' <script>alert(1)</script><a href="https://elsewhere.example/x">offer</a>'
        : '';
      const unsourced = text!.includes('unsourced') ? ' 75 bar EN 12345' : '';
      // A numbered tag the source does not have: the field is refused (docs/adr/0081, B6).
      const badmark = text!.includes('badmark') ? ' <m99>odd</m99>' : '';
      return `<field id="${Number(id)}">[${target}] ${text}${unsourced}${hostile}${badmark}</field>`;
    }),
  ].join('\n');
}

export function createFakeAi(): FakeAi {
  const state: FakeAi['state'] = {
    down: new Set(),
    busy: new Set(),
    noCredit: new Set(),
    requests: [],
  };

  const server = createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk) => (raw += String(chunk)));
    request.on('end', () => {
      const send = (status: number, body: unknown) => {
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(JSON.stringify(body));
      };
      const path = new URL(request.url ?? '/', 'http://ai.test').pathname;
      const [, root, name = '', ...after] = path.split('/');
      if (root !== 'ai' || name === '') return send(404, {});
      const call = after.join('/');
      const anthropic =
        call.endsWith('messages') || typeof request.headers['x-api-key'] === 'string';
      const kind = anthropic ? 'anthropic' : 'openai';
      const key = anthropic
        ? String(request.headers['x-api-key'] ?? '')
        : String(request.headers.authorization ?? '').replace(/^Bearer /, '');
      const refuse = (status: number, type: string, message: string) =>
        send(
          status,
          anthropic
            ? { type: 'error', error: { type, message } }
            : { error: { message, type, param: null, code: type } },
        );
      if (key === '' || key.includes('bad')) {
        return refuse(401, anthropic ? 'authentication_error' : 'invalid_api_key', 'Invalid key');
      }
      if (anthropic && typeof request.headers['anthropic-version'] !== 'string') {
        return refuse(400, 'invalid_request_error', 'anthropic-version: header is required');
      }

      if (request.method === 'GET' && call.endsWith('models')) {
        state.requests.push({ name, interface: kind, call: 'models', key, model: '', body: null });
        if (name === 'nolist' || name === 'quiet') return send(404, {});
        const prefix = name === 'gemini' ? 'models/' : '';
        return send(200, {
          object: 'list',
          data: FAKE_AI_MODELS.map((id) => ({ id: `${prefix}${id}`, object: 'model' })),
          has_more: false,
        });
      }
      const completes = anthropic ? call.endsWith('messages') : call.endsWith('chat/completions');
      if (request.method !== 'POST' || !completes) return send(404, {});

      let body: Json;
      try {
        body = JSON.parse(raw) as Json;
      } catch {
        return refuse(400, 'invalid_request_error', 'not JSON');
      }
      const model = typeof body.model === 'string' ? body.model : '';
      state.requests.push({ name, interface: kind, call: 'complete', key, model, body });
      if (state.down.has(name)) {
        return refuse(503, anthropic ? 'overloaded_error' : 'server_error', 'Overloaded');
      }
      if (state.busy.has(name)) return refuse(429, 'rate_limit_error', 'Rate limit reached');
      if (state.noCredit.has(name)) {
        return anthropic
          ? refuse(400, 'invalid_request_error', 'Your credit balance is too low')
          : refuse(429, 'insufficient_quota', 'You exceeded your current quota');
      }
      if (name === 'strict' && 'max_tokens' in body) {
        return refuse(
          400,
          'invalid_request_error',
          "Unsupported parameter: 'max_tokens'. Use 'max_completion_tokens' instead.",
        );
      }
      if (model.startsWith('missing')) {
        return refuse(404, anthropic ? 'not_found_error' : 'model_not_found', `model: ${model}`);
      }
      if (name === 'cutoff') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.write('{"id":"fake","choices":[{"index":0,"mess', () => response.destroy());
        return;
      }
      if (name === 'nochoices') {
        return send(200, anthropic ? { id: 'msg_fake', type: 'message' } : { choices: [] });
      }
      const messages = Array.isArray(body.messages) ? (body.messages as Json[]) : [];
      const last = String(messages.at(-1)?.content ?? '');
      const declined = last.includes('refuse');
      const limit = Number(body.max_completion_tokens ?? body.max_tokens ?? 0);
      const thinks = name === 'thinker';
      /** The limit ran out while the model was still thinking. */
      const spent = thinks && limit <= FAKE_AI_THINKING;
      const cut = spent || last.includes('long');
      const text =
        name === 'quiet' || spent
          ? ''
          : isTranslationPrompt(last)
            ? fakeTranslation(last)
            : last.includes('<body>')
              ? fakeDraft(last)
              : /Answer with the outline only|只输出大纲/.test(last)
                ? fakeOutline(last)
                : `Echo: ${last}`;
      if (anthropic) {
        return send(200, {
          id: 'msg_fake',
          type: 'message',
          role: 'assistant',
          model,
          content: declined
            ? []
            : [
                ...(thinks
                  ? [{ type: 'thinking', thinking: 'Let me see.', signature: 'fake' }]
                  : []),
                ...(spent ? [] : [{ type: 'text', text }]),
              ],
          stop_reason: declined ? 'refusal' : cut ? 'max_tokens' : 'end_turn',
          ...(name !== 'nousage' && {
            usage: {
              input_tokens: name === 'zerousage' ? 0 : FAKE_AI_USAGE.input,
              output_tokens: declined || name === 'zerousage' ? 0 : FAKE_AI_USAGE.output,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 0,
            },
          }),
        });
      }
      if (name === 'nousage' || name === 'zerousage') {
        return send(200, {
          id: 'chatcmpl_fake',
          object: 'chat.completion',
          model,
          choices: [
            {
              index: 0,
              finish_reason: declined ? 'content_filter' : cut ? 'length' : 'stop',
              message: { role: 'assistant', content: declined ? null : text, refusal: null },
            },
          ],
          ...(name === 'zerousage' && {
            usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
          }),
        });
      }
      return send(200, {
        id: 'chatcmpl_fake',
        object: 'chat.completion',
        model,
        choices: [
          {
            index: 0,
            finish_reason: declined ? 'content_filter' : cut ? 'length' : 'stop',
            message: {
              role: 'assistant',
              content: declined ? null : text,
              ...(thinks && { reasoning_content: 'Let me see.' }),
              refusal: null,
            },
          },
        ],
        usage: {
          prompt_tokens: FAKE_AI_USAGE.input,
          completion_tokens: declined ? 0 : FAKE_AI_USAGE.output,
          total_tokens: FAKE_AI_USAGE.input + (declined ? 0 : FAKE_AI_USAGE.output),
        },
      });
    });
  });
  return { server, state };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.argv[2] ?? 7175);
  const ai = createFakeAi();
  // SIGUSR2 takes the credit of `openai` away and gives it back.
  process.on('SIGUSR2', () => {
    if (!ai.state.noCredit.delete('openai')) ai.state.noCredit.add('openai');
    console.log(`openai without credit: ${ai.state.noCredit.has('openai')}`);
  });
  ai.server.listen(port, '127.0.0.1', () => console.log(`fake AI on http://127.0.0.1:${port}/ai`));
}
