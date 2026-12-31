// What AI translation takes out of a content item and puts back (chapter 14, "翻译的范围",
// "翻译的调用与写入"; docs/adr/0078): only words travel, and whatever a model answers can
// change words and nothing else.
import { describe, expect, it } from 'vitest';
import { AI_ERRORS, AI_TRANSLATION_ERRORS } from './ai.ts';
import {
  batchUnits,
  checkedTexts,
  cleanPlain,
  cleanSlug,
  collectSlots,
  cutText,
  decodeInline,
  encodeInline,
  fingerprintTexts,
  hasWords,
  parseFields,
  renderFields,
} from './ai-translation.ts';
import { fakeTranslation, isTranslationPrompt } from '../../../../e2e/fake-ai.ts';

type Mark = { type: string; attrs?: Record<string, unknown> };
const text = (value: string, marks?: Mark[]) => ({
  type: 'text',
  text: value,
  ...(marks && { marks }),
});
const link = { type: 'link', attrs: { href: '/en/pumps', target: null } };
const bold = { type: 'bold' };

describe('cleaning a translated field', () => {
  it('keeps one run of plain text', () => {
    expect(cleanPlain('  Hallo   Welt \n', 200)).toBe('Hallo Welt');
    expect(cleanPlain('Zeile eins<br>Zeile  zwei', 200, true)).toBe('Zeile eins\nZeile zwei');
    expect(cleanPlain('a\n\n\n\nb', 200, true)).toBe('a\n\nb');
    expect(cleanPlain('<script>alert(1)</script>Titel <b>fett</b>', 200)).toBe(
      'alert(1) Titel fett',
    );
    expect(cleanPlain('<!-- note -->A &amp; B &lt;3', 200)).toBe('A & B <3');
    expect(cleanPlain('1 < 2 und 3 > 2', 200)).toBe('1 < 2 und 3 > 2');
    expect(cleanPlain('Null\u0000Byte\u0007', 200)).toBe('NullByte');
    // Joiners of Arabic and Indic scripts are format characters, not control characters.
    expect(cleanPlain('می\u200cخواهم', 200)).toBe('می\u200cخواهم');
  });

  it('cuts at the limit of the field, on a code point', () => {
    expect(cleanPlain('abcdef', 3)).toBe('abc');
    expect(cutText('ab cd', 3)).toBe('ab');
    expect(cutText('😀😀😀', 4)).toBe('😀😀');
    expect(cutText('abc', 0)).toBe('abc');
  });

  it('makes a legal slug or nothing', () => {
    expect(cleanSlug('DE Pump Sizing: a guide!', 80)).toBe('de-pump-sizing-a-guide');
    expect(cleanSlug('Höhe der Pümpe', 80)).toBe('hohe-der-pumpe');
    expect(cleanSlug('<b>Über</b> uns', 80)).toBe('uber-uns');
    expect(cleanSlug('水泵选型', 80)).toBe('');
    expect(cleanSlug('a'.repeat(100), 10)).toBe('a'.repeat(10));
    expect(cleanSlug('abc-def-ghi', 8)).toBe('abc-def');
  });

  it('knows text without a word', () => {
    expect(hasWords('24/7')).toBe(false);
    expect(hasWords('  ')).toBe(false);
    expect(hasWords('50 l/min')).toBe(true);
    expect(hasWords('水泵')).toBe(true);
  });
});

describe('inline text of a paragraph', () => {
  const content = [
    text('The '),
    text('A1', [bold]),
    text(' pump, see '),
    text('our range', [link]),
    { type: 'hardBreak' },
    text('a < b & c'),
  ];

  it('numbers the marks and writes them back from the source', () => {
    const encoded = encodeInline(content);
    expect(encoded.text).toBe('The <m1>A1</m1> pump, see <m2>our range</m2><br>a &lt; b &amp; c');
    expect(encoded.plain).toBe('The A1 pump, see our range\ufffca < b & c');
    expect(decodeInline(encoded.text, encoded)).toEqual(content);
  });

  it('gives a model no way to change a link, add a tag or a mark', () => {
    const encoded = encodeInline(content);
    const answer =
      'Die <m1>A1</m1>-Pumpe, siehe <m2 href="https://elsewhere.example">unser Sortiment</m2>' +
      '<script>alert(1)</script> <a href="https://elsewhere.example/x">Angebot</a> <b>fett</b><br>';
    const nodes = decodeInline(answer, encoded);
    expect(nodes).toEqual([
      text('Die '),
      text('A1', [bold]),
      text('-Pumpe, siehe '),
      text('unser Sortiment', [link]),
      text(' alert(1) Angebot fett'),
    ]);
    expect(JSON.stringify(nodes)).not.toContain('elsewhere');
    expect(JSON.stringify(nodes)).not.toContain('script');
  });

  it('is empty for an answer without text', () => {
    expect(decodeInline('  <br> ', encodeInline([]))).toEqual([]);
    expect(decodeInline('<m1></m1>', encodeInline([text('A1', [bold])]))).toEqual([]);
  });

  // docs/adr/0081: an answer that does not carry the numbered tags of its source is refused
  // as a whole — nothing of it is written, and the run fails with `bad_format`.
  describe('the numbered tags of an answer', () => {
    const partner = { type: 'link', attrs: { href: 'https://partner.example/', target: null } };
    const source = [
      text('See '),
      text('our products', [link]),
      text(' or '),
      text('click here', [partner]),
      text('.'),
    ];
    const encoded = encodeInline(source);
    const decode = (answer: string) => decodeInline(answer, encoded);

    it('may come in another order, each around its own words', () => {
      expect(encoded.text).toBe('See <m1>our products</m1> or <m2>click here</m2>.');
      expect(decode('<m2>Hier klicken</m2> oder <m1>unsere Produkte</m1> ansehen.')).toEqual([
        text('Hier klicken', [partner]),
        text(' oder '),
        text('unsere Produkte', [link]),
        text(' ansehen.'),
      ]);
    });

    it.each([
      ['no tag at all', 'Siehe unsere Produkte oder hier klicken.'],
      ['a tag missing', 'Siehe <m1>unsere Produkte</m1> oder hier klicken.'],
      ['a tag twice', 'Siehe <m1>unsere</m1> <m1>Produkte</m1> oder <m2>hier klicken</m2>.'],
      ['a number the source has not', 'Siehe <m1>unsere Produkte</m1>, <m2>hier</m2> <m3>x</m3>.'],
      ['a number the source has not, alone', 'Siehe <m7>unsere Produkte</m7> oder <m9>hier</m9>.'],
      ['a tag that is not closed', 'Siehe <m1>unsere Produkte oder <m2>hier klicken</m2>.'],
      ['a tag open at the end', 'Siehe <m1>unsere Produkte</m1> oder <m2>hier klicken.'],
      ['a tag inside another', 'Siehe <m1>unsere <m2>hier</m2> Produkte</m1>.'],
      ['tags that cross', 'Siehe <m1>unsere <m2>Produkte</m1> hier</m2>.'],
      ['a closing tag of another number', 'Siehe <m1>unsere Produkte</m2> oder <m2>hier</m1>.'],
      ['a closing tag without its opening', 'Siehe unsere</m1> <m1>Produkte</m1> <m2>hier</m2>.'],
      ['a tag around nothing', 'Siehe <m1></m1>unsere Produkte oder <m2>hier klicken</m2>.'],
      ['a tag around a space', 'Siehe <m1> </m1>unsere Produkte oder <m2>hier klicken</m2>.'],
      ['a tag that closes itself', 'Siehe <m1/>unsere Produkte oder <m2>hier klicken</m2>.'],
    ])('refuses %s', (_, answer) => {
      expect(decode(answer)).toEqual([]);
    });

    it('counts a tag as often as the source has it', () => {
      const twice = encodeInline([text('A1', [bold]), text(' and '), text('B2', [bold])]);
      expect(twice.text).toBe('<m1>A1</m1> and <m1>B2</m1>');
      expect(decodeInline('<m1>A1</m1> und <m1>B2</m1>', twice)).toEqual([
        text('A1', [bold]),
        text(' und '),
        text('B2', [bold]),
      ]);
      expect(decodeInline('<m1>A1 und B2</m1>', twice)).toEqual([]);
      expect(decodeInline('<m1>A1</m1> <m1>und</m1> <m1>B2</m1>', twice)).toEqual([]);
    });

    it('refuses a tag in the answer to a text that had none', () => {
      const none = encodeInline([text('Plain words.')]);
      expect(decodeInline('Einfache Worte.', none)).toEqual([text('Einfache Worte.')]);
      expect(decodeInline('Einfache <m1>Worte</m1>.', none)).toEqual([]);
    });

    it('makes the slot say no, so the source paragraph stays', () => {
      const doc = { type: 'doc', content: [{ type: 'paragraph', content: source }] };
      const { content, slots } = collectSlots('post', { title: 'T', body: doc });
      const slot = slots.find((s) => s.key === 'body.0')!;
      expect(slot.apply('Siehe unsere Produkte oder <m1>hier klicken</m1>.')).toBe(false);
      expect(content.body).toEqual(doc);
      expect(slot.apply('Siehe <m1>unsere Produkte</m1> oder <m2>hier klicken</m2>.')).toBe(true);
    });
  });
});

describe('the texts of a content item', () => {
  const body = {
    type: 'doc',
    content: [
      { type: 'heading', attrs: { level: 2 }, content: [text('Why it matters')] },
      { type: 'paragraph', content: [text('See '), text('the range', [link]), text('.')] },
      { type: 'image', attrs: { mediaId: 'media-1' } },
      { type: 'paragraph', content: [text('50')] },
      {
        type: 'bulletList',
        content: [
          { type: 'listItem', content: [{ type: 'paragraph', content: [text('First point')] }] },
        ],
      },
      { type: 'catalogItem', attrs: { itemId: 'item-1' } },
    ],
  };
  const seo = {
    metaTitle: 'Pumps | Example',
    metaDescription: 'All about pumps.',
    canonical: 'https://www.example.com/en/pumps',
    robots: 'index,follow',
    ogTitle: '',
    ogDescription: '',
    ogImage: 'media-2',
    summary: 'A short answer.',
    keywords: ['pump', '24/7'],
  };

  it('takes the words of a post and leaves everything else in place', () => {
    const post = {
      title: 'Pump sizing',
      slug: 'pump-sizing',
      excerpt: 'How to size a pump.',
      keyTakeaways: ['Start with the flow.', '50'],
      body,
      seo,
    };
    const { content, slots } = collectSlots('post', post);
    expect(slots.map((slot) => [slot.key, slot.kind, slot.text])).toEqual([
      ['title', 'plain', 'Pump sizing'],
      ['excerpt', 'plain', 'How to size a pump.'],
      ['keyTakeaways.0', 'plain', 'Start with the flow.'],
      ['body.0', 'inline', 'Why it matters'],
      ['body.1', 'inline', 'See <m1>the range</m1>.'],
      ['body.3', 'inline', 'First point'],
      ['seo.metaTitle', 'plain', 'Pumps | Example'],
      ['seo.metaDescription', 'plain', 'All about pumps.'],
      ['seo.summary', 'plain', 'A short answer.'],
      ['seo.keywords.0', 'plain', 'pump'],
    ]);
    for (const slot of slots) expect(slot.apply(`[de] ${slot.text}`)).toBe(true);
    // The source is not touched; the copy has new words and the same everything else.
    expect(post.title).toBe('Pump sizing');
    expect(content.title).toBe('[de] Pump sizing');
    expect(content.slug).toBe('pump-sizing');
    expect(content.keyTakeaways).toEqual(['[de] Start with the flow.', '50']);
    expect(content.seo).toEqual({
      ...seo,
      metaTitle: '[de] Pumps | Example',
      metaDescription: '[de] All about pumps.',
      summary: '[de] A short answer.',
      keywords: ['[de] pump', '24/7'],
    });
    const translated = content.body.content;
    expect(translated.map((node) => node.type)).toEqual(body.content.map((node) => node.type));
    expect(translated[1]!.content).toEqual([
      text('[de] See '),
      text('the range', [link]),
      text('.'),
    ]);
    expect(translated[2]).toEqual(body.content[2]);
    expect(translated[3]).toEqual(body.content[3]);
    expect(translated[5]).toEqual(body.content[5]);
  });

  it('keeps the source text where a translation is empty, and says so', () => {
    const { content, slots } = collectSlots('post', { title: 'Pump sizing', body, seo });
    expect(slots[0]!.apply('  <b></b> ')).toBe(false);
    expect(content.title).toBe('Pump sizing');
    const heading = slots.find((slot) => slot.key === 'body.0')!;
    expect(heading.apply('<br>')).toBe(false);
  });

  it('takes the words of the blocks of a page, not their settings', () => {
    const page = {
      title: 'Services',
      slug: 'services',
      seo,
      blocks: [
        {
          id: 'b1',
          type: 'hero',
          data: {
            title: 'We keep plants running',
            subtitle: '',
            background: 'media-3',
            buttons: [{ label: 'Contact us', url: '/en/contact', style: 'primary' }],
            selector: null,
          },
        },
        {
          id: 'b2',
          type: 'stats',
          data: { items: [{ value: '1200', unit: 'pumps', label: 'installed' }] },
        },
        { id: 'b3', type: 'rich-text', data: { title: 'Details', body } },
        { id: 'b4', type: 'unknown-block', data: { title: 'Stays' } },
      ],
    };
    const { content, slots } = collectSlots('page', page);
    expect(slots.filter((slot) => slot.field === 'blocks').map((slot) => slot.key)).toEqual([
      'blocks.0.title',
      'blocks.0.buttons.0.label',
      'blocks.1.items.0.unit',
      'blocks.1.items.0.label',
      'blocks.2.title',
      'blocks.2.body.0',
      'blocks.2.body.1',
      'blocks.2.body.3',
    ]);
    for (const slot of slots) slot.apply(`[de] ${slot.text}`);
    const [hero, stats, , unknown] = content.blocks;
    expect(hero!.data).toEqual({
      ...page.blocks[0]!.data,
      title: '[de] We keep plants running',
      buttons: [{ label: '[de] Contact us', url: '/en/contact', style: 'primary' }],
    });
    expect(stats!.data).toEqual({
      items: [{ value: '1200', unit: '[de] pumps', label: '[de] installed' }],
    });
    expect(unknown).toEqual(page.blocks[3]);
    expect(content.blocks.map((block) => block.id)).toEqual(['b1', 'b2', 'b3', 'b4']);
  });

  it('takes the words of a catalog item', () => {
    const item = {
      name: 'Pump A1',
      slug: 'pump-a1',
      description: body,
      applications: ['Water treatment', '24/7'],
      seo,
    };
    const { slots } = collectSlots('catalog_item', item);
    expect(slots.map((slot) => slot.key).slice(0, 5)).toEqual([
      'name',
      'description.0',
      'description.1',
      'description.3',
      'applications.0',
    ]);
    expect(checkedTexts('catalog_item', item)[0]).toEqual({ field: 'title', text: 'Pump A1' });
  });

  it('does no harm with content of an unknown form', () => {
    expect(collectSlots('post', {}).slots).toEqual([]);
    expect(collectSlots('page', { blocks: 'x', seo: null }).slots).toEqual([]);
    expect(collectSlots('catalog_item', { name: 7, description: 'text' }).slots).toEqual([]);
  });
});

// docs/adr/0081: what "possibly out of date" compares — the words and figures of a language,
// in order, and nothing of how they are marked or spaced.
describe('the fingerprint texts of a content item', () => {
  const para = (...content: unknown[]) => ({ type: 'paragraph', content });
  const doc = (...content: unknown[]) => ({ type: 'doc', content });
  const cell = (value: string) => ({ type: 'tableCell', content: [para(text(value))] });
  const table = (...values: string[]) => ({
    type: 'table',
    content: [{ type: 'tableRow', content: values.map(cell) }],
  });
  const body = (...paragraphs: unknown[]) =>
    doc({ type: 'heading', attrs: { level: 2 }, content: [text('Why it matters')] }, ...paragraphs);
  const base = [
    para(text('See '), text('the range', [link]), text(' today.')),
    table('Flow', '500'),
    para(text('Second paragraph.')),
  ];
  const post = (rich: unknown, more: Record<string, unknown> = {}) => ({
    title: 'Pump sizing',
    slug: 'pump-sizing',
    excerpt: 'How to size a pump.',
    keyTakeaways: ['Know your flow', '24/7'],
    body: rich,
    seo: { metaTitle: 'Pumps', keywords: ['pump', '2024'] },
    ...more,
  });
  const item = (rich: unknown, more: Record<string, unknown> = {}) => ({
    name: 'Pump A1',
    slug: 'pump-a1',
    description: rich,
    applications: ['Water treatment', '24/7'],
    seo: { metaTitle: 'Pump A1' },
    ...more,
  });
  const stats = (value: string) => ({
    id: 'b2',
    type: 'stats',
    data: { items: [{ value, unit: 'pumps', label: 'installed' }] },
  });
  const richBlock = (rich: unknown) => ({
    id: 'b3',
    type: 'rich-text',
    data: { title: 'Details', body: rich },
  });
  const page = (...blocks: unknown[]) => ({ title: 'Services', slug: 'services', blocks });
  const hero = { id: 'b1', type: 'hero', data: { title: 'We keep plants running' } };

  const variants = {
    figure: [
      para(text('See '), text('the range', [link]), text(' today.')),
      table('Flow', '800'),
      para(text('Second paragraph.')),
    ],
    bold: [
      para(text('See the '), text('range', [bold]), text(' today.')),
      table('Flow', '500'),
      para(text('Second '), text('paragraph', [bold]), text('.')),
    ],
    link: [
      para(
        text('See '),
        text('the range', [{ type: 'link', attrs: { href: '/en/other', target: '_blank' } }]),
        text(' today.'),
      ),
      table('Flow', '500'),
      para(text('Second paragraph.')),
    ],
    unlinked: [para(text('See the range today.')), table('Flow', '500'), base[2]],
    space: [
      para(text('  See  '), text('the range', [link]), text(' today. ')),
      table(' Flow', '500  '),
      para(),
      para(text('Second\u00a0 paragraph.')),
      para(text('   ')),
    ],
    order: [base[2], base[1], base[0]],
    words: [base[0], base[1], para(text('Another paragraph.'))],
  };
  type Variant = keyof typeof variants;
  const same: Variant[] = ['bold', 'link', 'unlinked', 'space'];
  const different: Variant[] = ['figure', 'order', 'words'];

  const kinds = [
    ['post', (paragraphs: unknown[]) => post(body(...paragraphs))],
    ['catalog_item', (paragraphs: unknown[]) => item(body(...paragraphs))],
    ['page', (paragraphs: unknown[]) => page(hero, stats('1200'), richBlock(body(...paragraphs)))],
  ] as const;

  for (const [type, make] of kinds) {
    const original = fingerprintTexts(type, make(base));
    it.each(same)(`of a ${type} are the same after a change of %s only`, (variant) => {
      expect(fingerprintTexts(type, make(variants[variant]))).toEqual(original);
    });
    it.each(different)(`of a ${type} differ after a change of %s`, (variant) => {
      expect(fingerprintTexts(type, make(variants[variant]))).not.toEqual(original);
    });
  }

  it('are the plain texts in the order of the document, figures included', () => {
    expect(fingerprintTexts('post', post(body(...base)))).toEqual([
      'Pump sizing',
      'How to size a pump.',
      'Know your flow',
      '24/7',
      'Why it matters',
      'See the range today.',
      'Flow',
      '500',
      'Second paragraph.',
      'Pumps',
      'pump',
      '2024',
    ]);
    expect(fingerprintTexts('page', page(hero, stats('1200')))).toEqual([
      'Services',
      'We keep plants running',
      '1200',
      'pumps',
      'installed',
    ]);
  });

  it('see a figure that changed where no letter stands', () => {
    const of = (content: unknown, type: 'post' | 'page' | 'catalog_item') =>
      fingerprintTexts(type, content);
    // The value of a stats block.
    expect(of(page(hero, stats('1500')), 'page')).not.toEqual(
      of(page(hero, stats('1200')), 'page'),
    );
    // A takeaway, an application and a keyword made of figures.
    expect(of(post(body(), { keyTakeaways: ['Know your flow', '24/5'] }), 'post')).not.toEqual(
      of(post(body()), 'post'),
    );
    expect(
      of(item(body(), { applications: ['Water treatment', '24/5'] }), 'catalog_item'),
    ).not.toEqual(of(item(body()), 'catalog_item'));
    expect(of(post(body(), { title: '2025' }), 'post')).not.toEqual(
      of(post(body(), { title: '2024' }), 'post'),
    );
  });

  it('see blocks that changed places, and not what is no text', () => {
    const a = page(hero, stats('1200'), richBlock(body(...base)));
    const b = page(stats('1200'), hero, richBlock(body(...base)));
    expect(fingerprintTexts('page', b)).not.toEqual(fingerprintTexts('page', a));
    const settings = page(
      { ...hero, data: { ...hero.data, background: 'media-9', selector: null } },
      stats('1200'),
      richBlock(body(...base, { type: 'image', attrs: { mediaId: 'media-1' } })),
    );
    expect(fingerprintTexts('page', settings)).toEqual(fingerprintTexts('page', a));
    expect(fingerprintTexts('post', { ...post(body(...base)), slug: 'another' })).toEqual(
      fingerprintTexts('post', post(body(...base))),
    );
  });

  it('leave the slots sent to a model as they were: figures are not among them', () => {
    const { slots } = collectSlots('page', page(hero, stats('1200')));
    expect(slots.map((slot) => slot.text)).toEqual([
      'Services',
      'We keep plants running',
      'pumps',
      'installed',
    ]);
    expect(fingerprintTexts('post', {})).toEqual([]);
    expect(fingerprintTexts('page', { blocks: 'x', seo: null })).toEqual([]);
    expect(fingerprintTexts('catalog_item', { name: 7, description: 'text' })).toEqual([]);
  });
});

describe('the fields on their way', () => {
  it('renders numbered fields and reads them back, whatever stands around them', () => {
    const units = [
      { id: '1', kind: 'plain' as const, text: 'A < B & C' },
      { id: '2', kind: 'inline' as const, text: 'See <m1>this</m1>' },
      { id: '3', kind: 'slug' as const, text: 'Pump sizing' },
      { id: '4', kind: 'alt' as const, text: 'A pump' },
    ];
    const rendered = renderFields(units);
    expect(rendered).toBe(
      [
        '<field id="1">A &lt; B &amp; C</field>',
        '<field id="2">See <m1>this</m1></field>',
        '<field id="3" kind="slug">Pump sizing</field>',
        '<field id="4" kind="alt">A pump</field>',
      ].join('\n'),
    );
    const answer = `Sure!\n<field id="2">Siehe <m1>dies</m1></field>\n<FIELD id='1' x="y">eins</FIELD>\n<field id="1">doppelt</field><field id="N">no</field>`;
    const fields = parseFields(answer);
    expect([...fields]).toEqual([
      ['2', 'Siehe <m1>dies</m1>'],
      ['1', 'eins'],
    ]);
    expect(parseFields('no fields at all').size).toBe(0);
  });

  it('batches by length, a long field on its own', () => {
    const unit = (n: number) => ({ text: 'x'.repeat(n) });
    expect(batchUnits([unit(100), unit(100), unit(100)], 300).map((b) => b.length)).toEqual([2, 1]);
    expect(batchUnits([unit(1000), unit(10)], 300).map((b) => b.length)).toEqual([1, 1]);
    expect(batchUnits([], 300)).toEqual([]);
  });

  it('is what the stand-in answers to', () => {
    const prompt = `Translate into German (de).\n<fields>\n${renderFields([
      { id: '1', kind: 'plain', text: 'Pump sizing' },
      { id: '2', kind: 'slug', text: 'Pump sizing' },
    ])}\n</fields>\nAnswer as <field id="N">translation</field>.`;
    expect(isTranslationPrompt(prompt)).toBe(true);
    expect(isTranslationPrompt('Write <body> please')).toBe(false);
    const fields = parseFields(fakeTranslation(prompt));
    expect(fields.get('1')).toBe('[de] Pump sizing');
    expect(cleanSlug(fields.get('2')!, 80)).toBe('de-pump-sizing');
  });
});

describe('the reasons a translation can fail with', () => {
  it('have a message each, in both languages', async () => {
    for (const locale of ['en', 'zh'] as const) {
      const messages = (await import(`../../messages/${locale}.json`)) as {
        default: Record<string, string>;
      };
      for (const code of AI_TRANSLATION_ERRORS) {
        const own = messages.default[`ai_translation_error_${code}`];
        const shared = (AI_ERRORS as readonly string[]).includes(code)
          ? messages.default[`ai_call_error_${code}`]
          : messages.default[`ai_draft_error_${code}`];
        expect(own ?? shared, `${locale} ${code}`).toBeTruthy();
      }
    }
  });
});
