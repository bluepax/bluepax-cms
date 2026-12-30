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
    expect(decodeInline(encoded.text, encoded.marks)).toEqual(content);
  });

  it('gives a model no way to change a link, add a tag or a mark', () => {
    const { marks } = encodeInline(content);
    const answer =
      'Die <m1>A1</m1>-Pumpe, siehe <m2 href="https://elsewhere.example">unser Sortiment</m2>' +
      '<script>alert(1)</script> <a href="https://elsewhere.example/x">Angebot</a> <m9>fremd</m9><br>';
    const nodes = decodeInline(answer, marks);
    expect(nodes).toEqual([
      text('Die '),
      text('A1', [bold]),
      text('-Pumpe, siehe '),
      text('unser Sortiment', [link]),
      text(' alert(1) Angebot fremd'),
    ]);
    expect(JSON.stringify(nodes)).not.toContain('elsewhere');
    expect(JSON.stringify(nodes)).not.toContain('script');
  });

  it('is empty for an answer without text', () => {
    expect(decodeInline('  <br> ', [])).toEqual([]);
    expect(decodeInline('<m1></m1>', [[bold]])).toEqual([]);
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
