// What a model answers is text from outside (chapter 14, "生成草稿"; docs/adr/0076): the
// conversion of a Markdown body into rich text keeps only what rich text has, and the reading
// of a draft answer keeps only fields a post takes.
import { richTextWithCardsSchema, type RichTextDoc } from '@bluepax/cms-blocks';
import { describe, expect, it } from 'vitest';
import { AI_BRIEF_LIMITS } from '#lib/ai.ts';
import { DRAFT_FORMAT, OUTLINE_FORMAT, parseDraft, parseOutline, slugOf } from './draft-format.ts';
import { markdownToRichText } from './markdown.ts';

import { fakeDraft, fakeOutline } from '../../../../../../../e2e/fake-ai.ts';

const md = (source: string, link: (href: string) => string | null = () => null) =>
  markdownToRichText(source, { link });
const text = (value: string, ...marks: unknown[]) =>
  marks.length > 0 ? { type: 'text', text: value, marks } : { type: 'text', text: value };
const p = (...content: unknown[]) => ({ type: 'paragraph', content });
const bold = { type: 'bold' };
const italic = { type: 'italic' };

/** Every node type and mark type in a document. */
function kinds(doc: RichTextDoc): Set<string> {
  const found = new Set<string>();
  const visit = (value: unknown) => {
    if (typeof value !== 'object' || value === null) return;
    const node = value as { type?: string; marks?: { type: string }[]; content?: unknown[] };
    if (node.type) found.add(node.type);
    for (const mark of node.marks ?? []) found.add(`mark:${mark.type}`);
    for (const child of node.content ?? []) visit(child);
  };
  visit(doc);
  return found;
}
const allText = (doc: RichTextDoc) => JSON.stringify(doc);

describe('markdown to rich text', () => {
  it('turns headings into H2–H4 and joins the lines of a paragraph', () => {
    expect(md('# One\n\n## Two\n### Three\n#### Four\n###### Six\n\nA line\nand another.')).toEqual(
      {
        type: 'doc',
        content: [
          { type: 'heading', attrs: { level: 2 }, content: [text('One')] },
          { type: 'heading', attrs: { level: 2 }, content: [text('Two')] },
          { type: 'heading', attrs: { level: 3 }, content: [text('Three')] },
          { type: 'heading', attrs: { level: 4 }, content: [text('Four')] },
          { type: 'heading', attrs: { level: 4 }, content: [text('Six')] },
          p(text('A line and another.')),
        ],
      },
    );
  });

  it('keeps bold and italic, also nested, and drops the marks in a heading', () => {
    expect(md('Plain **bold** and *italic* and **bold with _both_ inside**.').content).toEqual([
      p(
        text('Plain '),
        text('bold', bold),
        text(' and '),
        text('italic', italic),
        text(' and '),
        text('bold with ', bold),
        text('both', bold, italic),
        text(' inside', bold),
        text('.'),
      ),
    ]);
    expect(md('## A **loud** heading').content).toEqual([
      { type: 'heading', attrs: { level: 2 }, content: [text('A loud heading')] },
    ]);
    // Underscores inside a word and stars around spaces are text.
    expect(md('snake_case_name and 2 * 3 * 4').content).toEqual([
      p(text('snake_case_name and 2 * 3 * 4')),
    ]);
    expect(md('An escaped \\*star\\* stays.').content).toEqual([
      p(text('An escaped *star* stays.')),
    ]);
  });

  it('keeps a link only when its address is accepted, and its words either way', () => {
    const link = (href: string) => (href === '/en/blog/pumps' ? href : null);
    expect(
      md(
        'See [our pumps](/en/blog/pumps), [a rival](https://rival.example/x) and [**bold** words](/en/blog/pumps "t").',
        link,
      ).content,
    ).toEqual([
      p(
        text('See '),
        text('our pumps', { type: 'link', attrs: { href: '/en/blog/pumps' } }),
        text(', a rival and '),
        text('bold', { type: 'link', attrs: { href: '/en/blog/pumps' } }, bold),
        text(' words', { type: 'link', attrs: { href: '/en/blog/pumps' } }),
        text('.'),
      ),
    ]);
    const hostile = md(
      '[click](javascript:alert(1)) and <https://elsewhere.example/a>.',
      () => null,
    );
    expect(kinds(hostile).has('mark:link')).toBe(false);
  });

  it('builds lists, nested lists and numbered lists that start elsewhere', () => {
    expect(md('- One\n- Two\n  - Inner\n- Three').content).toEqual([
      {
        type: 'bulletList',
        content: [
          { type: 'listItem', content: [p(text('One'))] },
          {
            type: 'listItem',
            content: [
              p(text('Two')),
              { type: 'bulletList', content: [{ type: 'listItem', content: [p(text('Inner'))] }] },
            ],
          },
          { type: 'listItem', content: [p(text('Three'))] },
        ],
      },
    ]);
    expect(md('3. Third\n4. Fourth\n\nAfter.').content).toEqual([
      {
        type: 'orderedList',
        attrs: { start: 3 },
        content: [
          { type: 'listItem', content: [p(text('Third'))] },
          { type: 'listItem', content: [p(text('Fourth'))] },
        ],
      },
      p(text('After.')),
    ]);
    expect(md('1. One\n\n2. Two').content).toHaveLength(1);
  });

  it('builds tables with a header row and as many cells in every row', () => {
    const doc = md('| Model | Flow |\n| --- | ---: |\n| A1 | 50 l/min |\n| A2 |\n\nAfter.');
    expect(doc.content).toEqual([
      {
        type: 'table',
        content: [
          {
            type: 'tableRow',
            content: [
              { type: 'tableHeader', content: [p(text('Model'))] },
              { type: 'tableHeader', content: [p(text('Flow'))] },
            ],
          },
          {
            type: 'tableRow',
            content: [
              { type: 'tableCell', content: [p(text('A1'))] },
              { type: 'tableCell', content: [p(text('50 l/min'))] },
            ],
          },
          {
            type: 'tableRow',
            content: [
              { type: 'tableCell', content: [p(text('A2'))] },
              { type: 'tableCell', content: [{ type: 'paragraph' }] },
            ],
          },
        ],
      },
      p(text('After.')),
    ]);
  });

  it('builds quotes', () => {
    expect(md('> A quote\n> over two lines.\n\nAfter.').content).toEqual([
      { type: 'blockquote', content: [p(text('A quote over two lines.'))] },
      p(text('After.')),
    ]);
  });

  it('keeps nothing of images, HTML, code blocks and rules', () => {
    const doc = md(
      [
        'Before ![a chart](https://elsewhere.example/c.png) after.',
        '',
        '<script>',
        'alert(document.cookie)',
        '</script>',
        '',
        '<img src="https://elsewhere.example/p.gif" onerror="x()">',
        '',
        'A <b onclick="x()">bold</b> word and <!-- a comment --> `inline code`.',
        '',
        '```js',
        'fetch("https://elsewhere.example")',
        '```',
        '',
        '---',
        '',
        '<iframe src="https://elsewhere.example"></iframe>',
        'End.',
      ].join('\n'),
    );
    expect(doc.content).toEqual([
      p(text('Before after.')),
      p(text('A bold word and inline code.')),
      p(text('End.')),
    ]);
    const serialized = allText(doc);
    for (const gone of ['elsewhere', 'script', 'alert', 'onclick', 'onerror', 'iframe', 'fetch']) {
      expect(serialized, gone).not.toContain(gone);
    }
  });

  // docs/adr/0081: raw HTML that is never closed costs its own line, not the rest of the body.
  it('drops only the line of raw HTML that has no closing tag', () => {
    const doc = md(
      [
        'Before.',
        '',
        '<svg onload=x>',
        '',
        'The first paragraph after it.',
        '',
        '## A heading after it',
        '',
        '<script>',
        'And the last paragraph.',
      ].join('\n'),
    );
    expect(doc.content).toEqual([
      p(text('Before.')),
      p(text('The first paragraph after it.')),
      { type: 'heading', attrs: { level: 2 }, content: [text('A heading after it')] },
      p(text('And the last paragraph.')),
    ]);
    expect(allText(doc)).not.toContain('onload');
    // One that is closed still goes with everything in it, and what follows the other stays.
    const mixed = md('<pre>\ncode\n</pre>\n\n<pre>\n\nKept.\n\n<svg>\n<path d="x"/>\n</svg>\nEnd.');
    expect(mixed.content).toEqual([p(text('Kept.')), p(text('End.'))]);
    // Many of them do not make the conversion slow.
    const started = performance.now();
    const many = md(`${'<svg onload=x>\n'.repeat(20_000)}\nStill here.`);
    expect(many.content).toEqual([p(text('Still here.'))]);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  // docs/adr/0081: a text node never ends in half a character.
  it('splits a long text between characters, not inside one', () => {
    for (const lead of ['', 'a']) {
      const doc = md(`${lead}${'😀'.repeat(12_000)} **${lead}${'😀'.repeat(6_000)}**`);
      const texts: string[] = [];
      const visit = (value: unknown) => {
        const node = value as { text?: string; content?: unknown[] };
        if (typeof node.text === 'string') texts.push(node.text);
        for (const child of node.content ?? []) visit(child);
      };
      visit(doc);
      expect(texts.length).toBeGreaterThan(2);
      for (const value of texts) {
        expect(value.isWellFormed()).toBe(true);
        expect(value.length).toBeLessThanOrEqual(10_000);
      }
      expect(texts.join('')).toBe(`${lead}${'😀'.repeat(12_000)} ${lead}${'😀'.repeat(6_000)}`);
      expect(richTextWithCardsSchema.safeParse(doc).success).toBe(true);
    }
    // Half a character in the answer itself does not get through either.
    expect(md('A lone \ud83d half.').content).toEqual([p(text('A lone \ufffd half.'))]);
  });

  it('produces only what rich text accepts, whatever it is given', () => {
    const nasty = [
      '- a\n  - b\n    - c\n      - d\n        - e\n          - f',
      '> > > > > deep quote',
      '| a |\n|---|\n' + '| x |\n'.repeat(400),
      '**unclosed and *mixed** up*',
      '[[nested] link](x) [empty]() ![]() <<>> <a',
      '#'.repeat(50) + ' many hashes',
      '1. one\n   | t | u |\n   |---|---|\n   | 1 | 2 |',
      '\u0000null\tand\ttabs\r\nand returns',
      'word '.repeat(5_000),
      '- item\n\n\n\n- far item\n\n    indented code?\n',
      '* * *\n___\n***',
      '',
    ];
    const allowed = new Set([
      'doc',
      'paragraph',
      'heading',
      'bulletList',
      'orderedList',
      'listItem',
      'blockquote',
      'table',
      'tableRow',
      'tableCell',
      'tableHeader',
      'text',
      'mark:bold',
      'mark:italic',
      'mark:link',
    ]);
    for (const source of [...nasty, nasty.join('\n\n')]) {
      const doc = md(source, (href) => (href.startsWith('/') ? href : null));
      expect(richTextWithCardsSchema.safeParse(doc).success, source.slice(0, 40)).toBe(true);
      for (const kind of kinds(doc)) expect(allowed.has(kind), kind).toBe(true);
    }
  });
});

describe('reading a draft answer', () => {
  const options = { link: () => null, fallbackSlug: 'fallback' };
  const answer = (parts: Record<string, string>) =>
    Object.entries(parts)
      .map(([tag, value]) => `<${tag}>${value}</${tag}>`)
      .join('\n');

  it('reads every section of the format', () => {
    const result = parseDraft(
      answer({
        title: ' How to size a pump ',
        slug: 'How to Size a Pump!',
        meta_description: 'Sizing a pump\nin three steps.',
        summary: 'A short guide.',
        key_takeaways: '\n- Know the flow.\n2. Know the head.\n• Check the curve.\n',
        image_alts: 'A pump curve\n\nA cutaway drawing',
        body: '\nThe answer first.\n\n## Flow\n\nText.\n',
      }),
      options,
    );
    expect(result).toEqual({
      ok: true,
      draft: {
        title: 'How to size a pump',
        slug: 'how-to-size-a-pump',
        description: 'Sizing a pump in three steps.',
        summary: 'A short guide.',
        keyTakeaways: ['Know the flow.', 'Know the head.', 'Check the curve.'],
        imageAlts: ['A pump curve', 'A cutaway drawing'],
        body: {
          type: 'doc',
          content: [
            p(text('The answer first.')),
            { type: 'heading', attrs: { level: 2 }, content: [text('Flow')] },
            p(text('Text.')),
          ],
        },
      },
    });
  });

  it('needs a title and a body, and nothing else', () => {
    expect(parseDraft('Here is your article. Enjoy!', options)).toEqual({
      ok: false,
      error: 'bad_format',
    });
    expect(parseDraft(answer({ title: 'T' }), options)).toEqual({ ok: false, error: 'bad_format' });
    expect(parseDraft(answer({ body: 'Text.' }), options)).toEqual({
      ok: false,
      error: 'bad_format',
    });
    expect(parseDraft(answer({ title: ' ', body: 'Text.' }), options)).toEqual({
      ok: false,
      error: 'bad_format',
    });
    // A body that holds nothing rich text keeps is no body.
    expect(parseDraft(answer({ title: 'T', body: '![x](y)\n\n```\ncode\n```' }), options)).toEqual({
      ok: false,
      error: 'bad_format',
    });
    const minimal = parseDraft(`Sure!\n<TITLE>T</TITLE>\n<body>Text.`, options);
    expect(minimal).toMatchObject({
      ok: true,
      draft: {
        title: 'T',
        slug: 'fallback',
        description: '',
        summary: '',
        keyTakeaways: [],
        imageAlts: [],
      },
    });
  });

  it('cuts every field to what a post takes and strips tags from the plain ones', () => {
    const result = parseDraft(
      answer({
        title: `<b>**${'T'.repeat(300)}**</b>`,
        slug: '中文标题',
        meta_description: 'd'.repeat(900),
        summary: `<script>alert(1)</script>${'s'.repeat(1_500)}`,
        key_takeaways: Array.from({ length: 30 }, (_, n) => `Point ${n} ${'x'.repeat(400)}`).join(
          '\n',
        ),
        image_alts: Array.from({ length: 30 }, (_, n) => `Image ${n} ${'y'.repeat(400)}`).join(
          '\n',
        ),
        body: 'Text with </body> inside.\n\nAnd more.',
      }),
      options,
    );
    if (!result.ok) throw new Error('expected a draft');
    const { draft } = result;
    expect(draft.title).toBe('T'.repeat(200));
    expect(draft.slug).toBe('fallback');
    expect(draft.description).toHaveLength(500);
    expect(draft.summary).toHaveLength(1_000);
    expect(draft.summary).not.toContain('<');
    expect(draft.keyTakeaways).toHaveLength(10);
    expect(draft.keyTakeaways.every((entry) => entry.length <= 300)).toBe(true);
    expect(draft.imageAlts).toHaveLength(AI_BRIEF_LIMITS.altSuggestions);
    expect(draft.imageAlts.every((entry) => entry.length <= AI_BRIEF_LIMITS.altLength)).toBe(true);
    // The body ends at the last closing tag.
    expect(draft.body.content).toHaveLength(2);
  });

  // docs/adr/0081: a cut never leaves half a character — PostgreSQL refuses such text.
  it('cuts between characters, so no field ends in half of one', () => {
    const wellFormed = (draft: unknown) => {
      const visit = (value: unknown): void => {
        if (typeof value === 'string') expect(value.isWellFormed(), value.slice(-20)).toBe(true);
        else if (Array.isArray(value)) value.forEach(visit);
        else if (value && typeof value === 'object') Object.values(value).forEach(visit);
      };
      visit(draft);
    };
    // Every limit, with the character that takes two units astride it and just before it.
    for (const short of [1, 2]) {
      const at = (max: number) => `${'x'.repeat(max - short)}😀 and more`;
      const result = parseDraft(
        answer({
          title: at(200),
          meta_description: at(500),
          summary: at(1_000),
          key_takeaways: `${at(300)}\n- ${at(300)}`,
          image_alts: `${at(AI_BRIEF_LIMITS.altLength)}\n${at(AI_BRIEF_LIMITS.altLength)}`,
          body: `${at(10_000)}\n\n| ${at(10_000)} |\n|---|\n| b |`,
        }),
        options,
      );
      if (!result.ok) throw new Error('expected a draft');
      const { draft } = result;
      wellFormed(draft);
      expect(draft.title).toBe(short === 1 ? 'x'.repeat(199) : `${'x'.repeat(198)}😀`);
      expect(draft.description).toHaveLength(short === 1 ? 499 : 500);
      expect(draft.summary).toHaveLength(short === 1 ? 999 : 1_000);
      expect(draft.keyTakeaways.map((entry) => entry.length)).toEqual(
        short === 1 ? [299, 299] : [300, 300],
      );
      expect(draft.imageAlts).toHaveLength(2);
    }
    // Half a character the answer itself carries is replaced.
    const lone = parseDraft(
      answer({
        title: 'Half \ud83d title',
        meta_description: 'Half \ude00 description',
        summary: 'Half \ud83d summary',
        key_takeaways: 'Half \ud83d point',
        image_alts: 'Half \ud83d image',
        body: 'Half \ud83d body.',
      }),
      options,
    );
    if (!lone.ok) throw new Error('expected a draft');
    wellFormed(lone.draft);
    expect(lone.draft.title).toBe('Half \ufffd title');

    const outline = parseOutline(`${'x'.repeat(AI_BRIEF_LIMITS.outlineLength - 1)}😀 more`);
    expect(outline).toBe('x'.repeat(AI_BRIEF_LIMITS.outlineLength - 1));
    expect(parseOutline('A \ud83d\n- b').isWellFormed()).toBe(true);
  });

  it('makes a legal slug or none', () => {
    expect(slugOf('  Café au Lait — 2026 Edition ')).toBe('cafe-au-lait-2026-edition');
    expect(slugOf('--a--b--')).toBe('a-b');
    expect(slugOf('泵的选型')).toBe('');
    expect(slugOf('x'.repeat(300)).length).toBeLessThanOrEqual(90);
    expect(slugOf(`${'x'.repeat(89)}-y`)).toBe('x'.repeat(89));
  });

  it('reads an outline as plain text, without a fence around it, cut to the limit', () => {
    expect(parseOutline('```text\nA\n- b\n```')).toBe('A\n- b');
    expect(parseOutline('  A\r\n- b  ')).toBe('A\n- b');
    expect(parseOutline('x'.repeat(9_000))).toHaveLength(AI_BRIEF_LIMITS.outlineLength);
  });

  it('has the format in both prompt languages, naming every section', () => {
    for (const language of ['en', 'zh'] as const) {
      for (const tag of [
        'title',
        'slug',
        'meta_description',
        'summary',
        'key_takeaways',
        'image_alts',
        'body',
      ]) {
        expect(DRAFT_FORMAT[language]).toContain(`<${tag}>`);
        expect(DRAFT_FORMAT[language]).toContain(`</${tag}>`);
      }
      expect(OUTLINE_FORMAT[language].length).toBeGreaterThan(20);
    }
  });

  it('reads what the stand-in answers', () => {
    const prompt = `Topic: Pump sizing\n- Our pumps: /en/blog/pumps\n${DRAFT_FORMAT.en}`;
    const good = parseDraft(fakeDraft(prompt), {
      link: (href) => (href === '/en/blog/pumps' ? href : null),
      fallbackSlug: 'fallback',
    });
    if (!good.ok) throw new Error('expected a draft');
    expect(good.draft).toMatchObject({
      title: 'Pump sizing: a practical guide',
      slug: 'pump-sizing',
      keyTakeaways: [
        'Pump sizing starts with the question you need answered.',
        'Check the facts against the product data.',
        'Keep it short.',
      ],
      imageAlts: ['A diagram that explains Pump sizing', 'A photo of the product in use'],
    });
    expect(kinds(good.draft.body)).toEqual(
      new Set([
        'doc',
        'paragraph',
        'heading',
        'bulletList',
        'listItem',
        'table',
        'tableRow',
        'tableHeader',
        'tableCell',
        'text',
        'mark:bold',
        'mark:italic',
        'mark:link',
      ]),
    );
    expect(parseDraft(fakeDraft(`Topic: garble\n${DRAFT_FORMAT.en}`), options)).toEqual({
      ok: false,
      error: 'bad_format',
    });
    const hostile = parseDraft(fakeDraft(`Topic: hostile\n${DRAFT_FORMAT.en}`), options);
    if (!hostile.ok) throw new Error('expected a draft');
    expect(allText(hostile.draft.body)).not.toMatch(/elsewhere|script|alert|onclick/);
    expect(allText(hostile.draft.body)).toContain('this offer');
    expect(fakeOutline('选题：泵的选型')).toContain('泵的选型');
  });
});
