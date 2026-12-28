// The rules of the content scan that need no database (chapter 14, "内容体检" and
// "内容就绪度"; docs/adr/0056).
import type { BlockContent } from '@bluepax/cms-blocks';
import { DEFAULT_ROUTE_TEMPLATES } from '@bluepax/presets';
import { describe, expect, it } from 'vitest';
import {
  blockRefs,
  isInnerLink,
  isShort,
  linkTarget,
  richTextRefs,
  sectionsOf,
  textSize,
  titleKey,
  titleWidth,
  type LinkMap,
} from './content-rules.ts';

const paragraph = (text: string, href?: string) => ({
  type: 'paragraph',
  content: [
    { type: 'text', text, ...(href ? { marks: [{ type: 'link', attrs: { href } }] } : {}) },
  ],
});

describe('textSize', () => {
  it('counts words of spaced scripts and characters of unspaced ones', () => {
    expect(textSize('Hello, world — it’s a well-known fact.')).toEqual({ words: 6, characters: 0 });
    expect(textSize('搜索引擎优化')).toEqual({ words: 0, characters: 6 });
    expect(textSize('使用 BluePax CMS 发布内容')).toEqual({ words: 2, characters: 6 });
    expect(textSize('こんにちは 한국어 ภาษาไทย')).toEqual({ words: 0, characters: 15 });
    expect(textSize('مرحبا بالعالم')).toEqual({ words: 2, characters: 0 });
    expect(textSize('')).toEqual({ words: 0, characters: 0 });
  });

  it('judges mixed text against both limits', () => {
    expect(isShort({ words: 299, characters: 0 }, 300, 500)).toBe(true);
    expect(isShort({ words: 300, characters: 0 }, 300, 500)).toBe(false);
    expect(isShort({ words: 0, characters: 499 }, 300, 500)).toBe(true);
    expect(isShort({ words: 0, characters: 500 }, 300, 500)).toBe(false);
    // Half of each is enough; a little less of one is not.
    expect(isShort({ words: 150, characters: 250 }, 300, 500)).toBe(false);
    expect(isShort({ words: 149, characters: 250 }, 300, 500)).toBe(true);
  });
});

describe('titles', () => {
  it('counts wide characters twice', () => {
    expect(titleWidth('a'.repeat(60))).toBe(60);
    expect(titleWidth('标'.repeat(30))).toBe(60);
    expect(titleWidth('标题 A')).toBe(6);
    expect(titleWidth('  Ａ　')).toBe(2);
  });

  it('compares titles without case, extra spaces and width forms', () => {
    expect(titleKey('  About   Us ')).toBe(titleKey('about us'));
    expect(titleKey('ＡＢＣ')).toBe(titleKey('abc'));
    expect(titleKey('About')).not.toBe(titleKey('About us'));
  });
});

describe('references', () => {
  it('finds links, images and item cards anywhere in a rich text', () => {
    const doc = {
      type: 'doc',
      content: [
        paragraph('one', '/en/a'),
        {
          type: 'bulletList',
          content: [{ type: 'listItem', content: [paragraph('two', 'https://other.example/x')] }],
        },
        {
          type: 'table',
          content: [
            {
              type: 'tableRow',
              content: [{ type: 'tableCell', content: [paragraph('three', '/en/a')] }],
            },
          ],
        },
        { type: 'image', attrs: { mediaId: 'm1' } },
        { type: 'image', attrs: { mediaId: 'm1' } },
      ],
    };
    expect(richTextRefs(doc)).toEqual({
      links: ['/en/a', 'https://other.example/x'],
      images: ['m1'],
      lists: false,
    });
    expect(
      richTextRefs({ type: 'doc', content: [{ type: 'catalogItem', attrs: { itemId: 'i' } }] })
        .lists,
    ).toBe(true);
    expect(richTextRefs(null)).toEqual({ links: [], images: [], lists: false });
  });

  it('reads the links of every block and only the images that carry meaning', () => {
    const empty = { type: 'doc', content: [] };
    const blocks = [
      {
        type: 'hero',
        data: {
          title: '',
          subtitle: '',
          background: 'bg',
          buttons: [{ label: 'Go', url: '/en/a' }],
          selector: null,
        },
      },
      {
        type: 'text-media',
        data: {
          title: '',
          body: { type: 'doc', content: [paragraph('x', '/en/b')] },
          image: 'picture',
          imagePosition: 'end',
          button: { label: 'More', url: '/en/c' },
        },
      },
      {
        type: 'cards',
        data: {
          title: '',
          columns: 3,
          cards: [
            { icon: 'icon', title: '', description: '', url: '/en/d' },
            { icon: null, title: '', description: '', url: '' },
          ],
        },
      },
      { type: 'logos', data: { title: '', logos: [{ name: 'L', image: 'logo', url: '/en/e' }] } },
      {
        type: 'contact-cta',
        data: {
          title: '',
          description: '',
          businessType: null,
          showForm: false,
          showIm: false,
          link: { label: 'Mail', url: 'mailto:a@example.com' },
        },
      },
      { type: 'rich-text', data: { title: '', body: empty } },
    ] as unknown as BlockContent[];
    expect(blockRefs(blocks)).toEqual({
      links: ['/en/a', '/en/c', '/en/b', '/en/d', '/en/e', 'mailto:a@example.com'],
      images: ['picture'],
      lists: false,
    });
  });

  it('counts blocks that list content as links to it, unless they are empty', () => {
    const lists = (block: unknown) => blockRefs([block as BlockContent]).lists;
    expect(lists({ type: 'latest-posts', data: { limit: 3, categoryId: null } })).toBe(true);
    expect(
      lists({
        type: 'featured-posts',
        data: { mode: 'manual', categoryId: null, postIds: [], limit: 3 },
      }),
    ).toBe(false);
    expect(
      lists({
        type: 'featured-posts',
        data: { mode: 'latest', categoryId: null, postIds: [], limit: 3 },
      }),
    ).toBe(true);
    expect(
      lists({
        type: 'catalog-list',
        data: { mode: 'manual', itemIds: [], categoryId: null, limit: 6 },
      }),
    ).toBe(false);
    expect(
      lists({
        type: 'catalog-list',
        data: { mode: 'category', itemIds: [], categoryId: 'c', limit: 6 },
      }),
    ).toBe(true);
    expect(lists({ type: 'category-entry', data: { catalogType: null } })).toBe(false);
    expect(lists({ type: 'category-entry', data: { catalogType: 'products' } })).toBe(true);
    expect(lists({ type: 'stats', data: { items: [] } })).toBe(false);
  });
});

describe('linkTarget', () => {
  const paths = new Set(['/en', '/en/about', '/en/blog/guide', '/zh-cn/products/pumps/a100']);
  const map: LinkMap = {
    baseUrl: 'https://www.example.com',
    paths,
    sections: sectionsOf(paths),
    redirects: new Map([
      ['/en/old', { status: 301, to: '/en/about' }],
      ['/en/gone', { status: 410, to: null }],
      // Content comes first (chapter 16): an entry under a live address does nothing.
      ['/en/about', { status: 301, to: '/en/elsewhere' }],
    ]),
    templates: DEFAULT_ROUTE_TEMPLATES,
    languages: new Set(['en', 'zh-cn']),
    reserved: new Set(['search']),
  };
  const kind = (url: string) => linkTarget(url, map).kind;

  it('leaves other sites, mail and phone alone', () => {
    for (const url of [
      'https://other.example/en/nope',
      'http://example.com/en/nope',
      'mailto:a@example.com',
      'tel:+15550100',
      '//other.example/x',
    ]) {
      expect(kind(url), url).toBe('external');
    }
  });

  it('finds live content by path, whatever the case, query, fragment or trailing slash', () => {
    for (const url of [
      '/en/about',
      '/EN/About/',
      '/en/about?utm=1#team',
      'https://www.example.com/en/about',
      'https://WWW.example.com/en/blog/guide#top',
      '/',
      'https://www.example.com',
      '/en',
    ]) {
      expect(kind(url), url).toBe('content');
    }
    expect(linkTarget('/en/about#x', map)).toEqual({ kind: 'content', path: '/en/about' });
  });

  it('tells redirected, deleted and unknown addresses apart', () => {
    expect(linkTarget('/en/old', map)).toEqual({
      kind: 'redirected',
      path: '/en/old',
      to: '/en/about',
    });
    expect(linkTarget('/en/gone', map)).toEqual({ kind: 'broken', path: '/en/gone', status: 410 });
    expect(linkTarget('/en/nope', map)).toEqual({ kind: 'broken', path: '/en/nope', status: 404 });
    expect(linkTarget('/en/blog/nope', map)).toMatchObject({ kind: 'broken', status: 404 });
    // Not a content language.
    expect(linkTarget('/fr/about', map)).toMatchObject({ kind: 'broken', status: 404 });
    expect(linkTarget('/en/%zz', map)).toMatchObject({ kind: 'broken', status: 404 });
  });

  it('never calls the frontend’s own sections broken', () => {
    for (const url of [
      '/en/blog', // the start of the post template
      '/en/blog/category',
      '/en/authors',
      '/zh-cn/products', // above a live address
      '/zh-cn/products/pumps',
      '/en/search', // a reserved slug
      '/search',
      '/sitemap.xml',
      '/en/feed.xml',
      '/uploads/2026/12/file.pdf',
    ]) {
      expect(kind(url), url).toBe('frontend');
    }
  });

  it('takes a file for the frontend’s whatever its name is written like', () => {
    // A space, written `%20`, is in no address content answers at: still a file, not a 404.
    for (const url of [
      '/downloads/Product%20Sheet.pdf',
      '/downloads/Product Sheet.pdf',
      'https://www.example.com/files/a%09b.zip?v=2',
    ]) {
      expect(kind(url), url).toBe('frontend');
    }
    // Without an extension it stays what it was.
    expect(kind('/en/no%20such%20page')).toBe('broken');
    expect(kind('/en/%zz')).toBe('broken');
  });

  it('counts as an internal link only what leads to other content of the site', () => {
    const linked = { ...map, home: '/en' };
    const inner = (url: string, own: string) => isInnerLink(linkTarget(url, linked), own, linked);
    expect(inner('/en/about', '/en/blog/guide')).toBe(true);
    expect(inner('/en/blog', '/en/blog/guide')).toBe(true);
    // Itself: directly, by an old address of its own, and the home page by `/`.
    expect(inner('/en/about#team', '/en/about')).toBe(false);
    expect(inner('/en/old', '/en/about')).toBe(false);
    expect(inner('/en/old', '/en/blog/guide')).toBe(true);
    expect(inner('/', '/en')).toBe(false);
    expect(inner('/', '/en/about')).toBe(true);
    // Files, broken links, other sites, and old addresses that leave the site.
    expect(inner('/sitemap.xml', '/en/about')).toBe(false);
    expect(inner('/uploads/2026/12/file.pdf', '/en/about')).toBe(false);
    expect(inner('/en/nope', '/en/about')).toBe(false);
    expect(inner('https://other.example/', '/en/about')).toBe(false);
    const away = {
      ...linked,
      redirects: new Map([
        ['/en/partner', { status: 301, to: 'https://other.example/x' }],
        ['/en/old', { status: 301, to: '/en/about' }],
        ['/en/older', { status: 301, to: '/en/old?x=1' }],
        ['/en/file', { status: 301, to: '/downloads/sheet.pdf' }],
      ]),
    };
    const from = (url: string) => isInnerLink(linkTarget(url, away), '/en/about', away);
    expect(from('/en/partner')).toBe(false);
    expect(from('/en/file')).toBe(false);
    // An old address that leads to another old one is followed on: back to the page itself.
    expect(from('/en/older')).toBe(false);
    expect(isInnerLink(linkTarget('/en/older', away), '/en/blog/guide', away)).toBe(true);
  });

  it('reads a base URL with a path', () => {
    const under = { ...map, baseUrl: 'https://www.example.com/site/' };
    expect(linkTarget('https://www.example.com/site/en/about', under).kind).toBe('content');
    expect(linkTarget('https://www.example.com/en/about', under).kind).toBe('external');
    expect(linkTarget('https://www.example.com/site', under)).toEqual({
      kind: 'content',
      path: '/',
    });
  });
});
