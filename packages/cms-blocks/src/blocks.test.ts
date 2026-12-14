import { describe, expect, it } from 'vitest';
import {
  BLOCK_KEYS,
  blockCatalogRefs,
  blockMedia,
  blockSchemas,
  emptyBlockData,
  isLinkUrl,
  MODULE_BLOCKS,
  RICH_TEXT_MAX_CARDS,
  richTextCatalogItems,
  richTextSchema,
  richTextWithCardsSchema,
  type BlockContent,
} from './index.ts';

const image = '11111111-1111-4111-8111-111111111111';
const video = '22222222-2222-4222-8222-222222222222';

describe('blocks', () => {
  it('defines all 13 standard blocks with empty defaults', () => {
    expect(BLOCK_KEYS).toHaveLength(13);
    expect(Object.keys(blockSchemas)).toEqual([...BLOCK_KEYS]);
    for (const key of BLOCK_KEYS) expect(() => emptyBlockData(key), key).not.toThrow();
    expect(emptyBlockData('cards')).toEqual({ title: '', columns: 3, cards: [] });
    expect(MODULE_BLOCKS.catalog).toEqual(['category-entry', 'catalog-list']);
  });

  it('lets the service network block show everything or a selection', () => {
    const network = blockSchemas['service-network'];
    expect(emptyBlockData('service-network')).toEqual({
      title: '',
      showLegalEntities: true,
      showRegions: true,
      legalEntityIds: [],
      regionIds: [],
    });
    const id = '0b0e7a3e-6f0c-4f0e-9a43-2f6f2f1f6a01';
    expect(network.safeParse({ showRegions: false, legalEntityIds: [id] }).success).toBe(true);
    expect(network.safeParse({ regionIds: ['europe'] }).success).toBe(false);
    expect(network.safeParse({ offices: [id] }).success).toBe(false);
  });

  it('limits buttons, columns and unknown fields', () => {
    const hero = blockSchemas.hero;
    const button = { label: 'Go', url: '/en/start' };
    expect(hero.safeParse({ buttons: [button, button] }).success).toBe(true);
    expect(hero.safeParse({ buttons: [button, button, button] }).success).toBe(false);
    expect(hero.safeParse({ buttons: [{ label: '', url: '/x' }] }).success).toBe(false);
    expect(hero.safeParse({ html: '<script>' }).success).toBe(false);
    expect(blockSchemas.cards.safeParse({ columns: 5 }).success).toBe(false);
    expect(blockSchemas.stats.safeParse({ items: [{ value: '' }] }).success).toBe(false);
  });

  it('accepts paths, http(s), mailto and tel links only', () => {
    for (const url of ['/en/about', 'https://example.com/x', 'mailto:a@example.com', 'tel:+1555']) {
      expect(isLinkUrl(url), url).toBe(true);
    }
    for (const url of [
      '',
      'javascript:alert(1)',
      '//evil.example',
      'about us',
      'data:text/html,x',
    ]) {
      expect(isLinkUrl(url), url).toBe(false);
    }
  });

  it('lists the media a block uses', () => {
    const body = { type: 'doc', content: [{ type: 'image', attrs: { mediaId: image } }] };
    const blocks: BlockContent[] = [
      { type: 'hero', data: { ...emptyBlockData('hero'), background: video } },
      {
        type: 'text-media',
        data: { ...emptyBlockData('text-media'), image, body: richTextSchema.parse(body) },
      },
      {
        type: 'cards',
        data: {
          ...emptyBlockData('cards'),
          cards: [{ icon: image, title: '', description: '', url: '' }],
        },
      },
    ];
    expect(blocks.flatMap(blockMedia)).toEqual([
      { path: 'background', mediaId: video, kind: 'image-or-video' },
      { path: 'image', mediaId: image, kind: 'image' },
      { path: 'body', mediaId: image, kind: 'image' },
      { path: 'cards.0.icon', mediaId: image, kind: 'image' },
    ]);
  });

  it('lists the catalog items, categories and types a block names', () => {
    const item = '33333333-3333-4333-8333-333333333333';
    const other = '44444444-4444-4444-8444-444444444444';
    const category = '55555555-5555-4555-8555-555555555555';
    const card = (itemId: string) => ({ type: 'catalogItem', attrs: { itemId } });
    const body = richTextWithCardsSchema.parse({
      type: 'doc',
      content: [card(item), { type: 'paragraph' }, card(other), card(item)],
    });
    const list = emptyBlockData('catalog-list');
    expect(list).toEqual({ mode: 'manual', itemIds: [], categoryId: null, limit: 6 });
    const blocks: BlockContent[] = [
      { type: 'hero', data: { ...emptyBlockData('hero'), selector: { catalogType: 'products' } } },
      { type: 'hero', data: emptyBlockData('hero') },
      { type: 'category-entry', data: { catalogType: 'services' } },
      { type: 'category-entry', data: emptyBlockData('category-entry') },
      // Each mode names only its own field; the other one is kept but not shown.
      { type: 'catalog-list', data: { ...list, itemIds: [other, item], categoryId: category } },
      {
        type: 'catalog-list',
        data: { ...list, mode: 'category', itemIds: [other], categoryId: category },
      },
      { type: 'catalog-list', data: { ...list, mode: 'category' } },
      { type: 'rich-text', data: { ...emptyBlockData('rich-text'), body } },
      { type: 'text-media', data: { ...emptyBlockData('text-media'), body } },
    ];
    const refs = blocks.map(blockCatalogRefs);
    expect(refs.flatMap((ref, block) => ref.types.map((type) => ({ block, ...type })))).toEqual([
      { block: 0, path: 'selector.catalogType', key: 'products' },
      { block: 2, path: 'catalogType', key: 'services' },
    ]);
    expect(
      refs.flatMap((ref, block) => ref.categories.map((entry) => ({ block, ...entry }))),
    ).toEqual([{ block: 5, path: 'categoryId', id: category }]);
    expect(refs.flatMap((ref, block) => ref.items.map((entry) => ({ block, ...entry })))).toEqual([
      { block: 4, path: 'itemIds.0', id: other },
      { block: 4, path: 'itemIds.1', id: item },
      // A card that is there twice counts once.
      { block: 7, path: 'body', id: item },
      { block: 7, path: 'body', id: other },
      { block: 8, path: 'body', id: item },
      { block: 8, path: 'body', id: other },
    ]);
  });

  it('limits a catalog list to 24 items and 1–24 by category', () => {
    const schema = blockSchemas['catalog-list'];
    const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    expect(schema.safeParse({ itemIds: Array.from({ length: 24 }, (_, n) => id(n)) }).success).toBe(
      true,
    );
    expect(schema.safeParse({ itemIds: Array.from({ length: 25 }, (_, n) => id(n)) }).success).toBe(
      false,
    );
    for (const limit of [0, 25, 2.5])
      expect(schema.safeParse({ limit }).success, `${limit}`).toBe(false);
    for (const limit of [1, 24]) expect(schema.safeParse({ limit }).success, `${limit}`).toBe(true);
    expect(schema.safeParse({ mode: 'latest' }).success).toBe(false);
  });
});

describe('rich text with catalog item cards', () => {
  const item = '33333333-3333-4333-8333-333333333333';
  const card = (attrs: unknown = { itemId: item }) => ({ type: 'catalogItem', attrs });
  const doc = (...content: unknown[]) => ({ type: 'doc', content });

  it('keeps cards at the top level, with the item only', () => {
    const parsed = richTextWithCardsSchema.parse(
      doc(card({ itemId: item, name: 'A name the editor showed' }), { type: 'paragraph' }),
    );
    expect(parsed).toEqual(doc({ type: 'catalogItem', attrs: { itemId: item } }));
    expect(richTextCatalogItems(parsed)).toEqual([item]);
    expect(richTextCatalogItems(richTextSchema.parse(doc()))).toEqual([]);
  });

  it('refuses cards inside other elements, cards of no item and too many cards', () => {
    const many = (count: number) => doc(...Array.from({ length: count }, () => card()));
    expect(richTextWithCardsSchema.safeParse(many(RICH_TEXT_MAX_CARDS)).success).toBe(true);
    for (const [name, value] of Object.entries({
      'too many': many(RICH_TEXT_MAX_CARDS + 1),
      'in a quote': doc({ type: 'blockquote', content: [card()] }),
      'in a list': doc({ type: 'bulletList', content: [{ type: 'listItem', content: [card()] }] }),
      'in a paragraph': doc({ type: 'paragraph', content: [card()] }),
      'no uuid': doc(card({ itemId: 'pump' })),
      'no item': doc(card({})),
      'with content': doc({ ...card(), content: [{ type: 'paragraph' }] }),
    })) {
      expect(richTextWithCardsSchema.safeParse(value).success, name).toBe(false);
    }
  });

  it('refuses cards where the field does not take them', () => {
    expect(richTextSchema.safeParse(doc(card())).success).toBe(false);
    expect(blockSchemas['rich-text'].safeParse({ body: doc(card()) }).success).toBe(true);
    expect(blockSchemas['text-media'].safeParse({ body: doc(card()) }).success).toBe(true);
  });
});

describe('rich text', () => {
  const text = (value: string, marks?: unknown[]) => ({
    type: 'text',
    text: value,
    ...(marks && { marks }),
  });
  const paragraph = (...content: unknown[]) => ({ type: 'paragraph', content });

  it('keeps semantic elements and drops editor attributes', () => {
    const doc = {
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: 3, id: 'x' }, content: [text('Title')] },
        paragraph(
          text('See ', [{ type: 'bold' }]),
          text('this', [
            {
              type: 'link',
              attrs: { href: '/en/a', target: '_blank', rel: 'noopener', class: null },
            },
          ]),
          { type: 'hardBreak' },
        ),
        {
          type: 'orderedList',
          attrs: { start: 1, type: null },
          content: [{ type: 'listItem', content: [paragraph(text('One'))] }],
        },
        { type: 'blockquote', content: [paragraph(text('Quote'))] },
        {
          type: 'table',
          content: [
            {
              type: 'tableRow',
              content: [
                {
                  type: 'tableHeader',
                  attrs: { colspan: 1, rowspan: 1, colwidth: [120] },
                  content: [paragraph(text('A'))],
                },
                {
                  type: 'tableCell',
                  attrs: { colspan: 2, rowspan: 1, colwidth: null },
                  content: [paragraph()],
                },
              ],
            },
          ],
        },
      ],
    };
    expect(richTextSchema.parse(doc)).toEqual({
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: 3 }, content: [text('Title')] },
        paragraph(
          text('See ', [{ type: 'bold' }]),
          text('this', [{ type: 'link', attrs: { href: '/en/a' } }]),
          { type: 'hardBreak' },
        ),
        { type: 'orderedList', content: [{ type: 'listItem', content: [paragraph(text('One'))] }] },
        { type: 'blockquote', content: [paragraph(text('Quote'))] },
        {
          type: 'table',
          content: [
            {
              type: 'tableRow',
              content: [
                { type: 'tableHeader', content: [paragraph(text('A'))] },
                { type: 'tableCell', attrs: { colspan: 2 }, content: [{ type: 'paragraph' }] },
              ],
            },
          ],
        },
      ],
    });
  });

  it('stores an editor document without content as empty', () => {
    expect(
      richTextSchema.parse({ type: 'doc', content: [{ type: 'paragraph', content: [] }] }),
    ).toEqual({
      type: 'doc',
      content: [],
    });
    expect(richTextSchema.parse(undefined)).toEqual({ type: 'doc', content: [] });
    // The editor's empty paragraphs around the content are dropped, those inside it stay.
    expect(
      richTextSchema.parse({
        type: 'doc',
        content: [
          { type: 'paragraph' },
          paragraph(text('a')),
          { type: 'paragraph' },
          paragraph(text('b')),
          { type: 'paragraph' },
        ],
      }),
    ).toEqual({
      type: 'doc',
      content: [paragraph(text('a')), { type: 'paragraph' }, paragraph(text('b'))],
    });
  });

  it('refuses other elements, styles, levels and links', () => {
    const refused = [
      { type: 'doc', content: [{ type: 'heading', attrs: { level: 1 }, content: [text('H1')] }] },
      { type: 'doc', content: [{ type: 'codeBlock', content: [text('x')] }] },
      {
        type: 'doc',
        content: [{ type: 'paragraph', attrs: { style: 'color:red' }, content: [text('x')] }],
      },
      {
        type: 'doc',
        content: [paragraph(text('x', [{ type: 'textStyle', attrs: { color: 'red' } }]))],
      },
      {
        type: 'doc',
        content: [paragraph(text('x', [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }]))],
      },
      { type: 'doc', content: [{ type: 'image', attrs: { mediaId: 'not-a-uuid' } }] },
      { type: 'doc', content: [{ type: 'html', html: '<b>x</b>' }] },
    ];
    for (const doc of refused)
      expect(richTextSchema.safeParse(doc).success, JSON.stringify(doc)).toBe(false);
  });

  it('refuses documents nested too deeply', () => {
    let node: unknown = paragraph(text('deep'));
    for (let i = 0; i < 20; i++) node = { type: 'blockquote', content: [node] };
    expect(richTextSchema.safeParse({ type: 'doc', content: [node] }).success).toBe(false);
  });
});
