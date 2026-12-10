// The XML the SDK writes from the SEO data (docs/adr/0023): the sitemap index and segments with
// hreflang alternates, and RSS 2.0, with every value escaped.
import { describe, expect, it } from 'vitest';
import type { Feed, SitemapIndex, SitemapSegment } from './contract.ts';
import { escapeXml, rssXml, sitemapIndexXml, sitemapXml } from './seo.ts';

describe('escapeXml', () => {
  it('escapes markup and drops characters XML cannot carry', () => {
    expect(escapeXml(`<a href="x">Tom & Jerry's</a>`)).toBe(
      '&lt;a href=&quot;x&quot;&gt;Tom &amp; Jerry&apos;s&lt;/a&gt;',
    );
    expect(escapeXml('a\u0000b\u0008c\td\ne\u001ff￿g')).toBe('abc\td\nefg');
  });
});

describe('sitemap XML', () => {
  it('writes the index with one sitemap per segment', () => {
    const index: SitemapIndex = {
      pageSize: 5000,
      segments: [
        { type: 'page', page: 1, count: 2, lastModified: '2026-11-01T00:00:00.000Z' },
        { type: 'post', page: 2, count: 1, lastModified: null },
      ],
    };
    expect(
      sitemapIndexXml(index, (s) => `https://www.example.com/sitemaps/${s.type}-${s.page}.xml`),
    ).toBe(
      '<?xml version="1.0" encoding="UTF-8"?>\n' +
        '<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
        '  <sitemap><loc>https://www.example.com/sitemaps/page-1.xml</loc><lastmod>2026-11-01T00:00:00.000Z</lastmod></sitemap>\n' +
        '  <sitemap><loc>https://www.example.com/sitemaps/post-2.xml</loc></sitemap>\n' +
        '</sitemapindex>\n',
    );
  });

  it('writes a segment with hreflang alternates', () => {
    const segment: SitemapSegment = {
      type: 'page',
      page: 1,
      pageSize: 5000,
      total: 1,
      entries: [
        {
          loc: 'https://www.example.com/en/a?b=1&c=2',
          lastModified: null,
          alternates: [
            { hreflang: 'en', href: 'https://www.example.com/en/a?b=1&c=2' },
            { hreflang: 'x-default', href: 'https://www.example.com/en/a?b=1&c=2' },
          ],
        },
      ],
    };
    const xml = sitemapXml(segment);
    expect(xml).toContain('xmlns:xhtml="http://www.w3.org/1999/xhtml"');
    expect(xml).toContain(
      '<url><loc>https://www.example.com/en/a?b=1&amp;c=2</loc>' +
        '<xhtml:link rel="alternate" hreflang="en" href="https://www.example.com/en/a?b=1&amp;c=2"/>' +
        '<xhtml:link rel="alternate" hreflang="x-default" href="https://www.example.com/en/a?b=1&amp;c=2"/></url>',
    );
  });
});

describe('rssXml', () => {
  const feed: Feed = {
    locale: 'zh-CN',
    title: 'Notes & News',
    description: '',
    link: 'https://www.example.com/zh-cn',
    updated: '2026-11-02T08:00:00.000Z',
    items: [
      {
        id: '0b7c8a52-4f0d-4f43-9c1b-7f3f0c1f3a10',
        title: '<Hello>',
        url: 'https://www.example.com/zh-cn/blog/hello',
        summary: 'First',
        publishedAt: '2026-11-01T08:00:00.000Z',
        modifiedAt: null,
        authors: ['Ada'],
        categories: ['News'],
        image: {
          url: 'https://cms.example.com/uploads/og.jpg',
          width: 1200,
          height: 630,
          type: 'image/jpeg',
          alt: '',
        },
      },
    ],
  };

  it('writes RSS 2.0 with the channel, items and a self link', () => {
    const xml = rssXml(feed, { selfUrl: 'https://www.example.com/zh-cn/rss.xml' });
    expect(xml).toContain('<rss version="2.0"');
    expect(xml).toContain('<title>Notes &amp; News</title>');
    // Without a description the title stands in (RSS requires one).
    expect(xml).toContain('<description>Notes &amp; News</description>');
    expect(xml).toContain('<language>zh-cn</language>');
    expect(xml).toContain('<lastBuildDate>Mon, 02 Nov 2026 08:00:00 GMT</lastBuildDate>');
    expect(xml).toContain(
      '<atom:link href="https://www.example.com/zh-cn/rss.xml" rel="self" type="application/rss+xml"/>',
    );
    expect(xml).toContain(
      '<item><title>&lt;Hello&gt;</title><link>https://www.example.com/zh-cn/blog/hello</link>' +
        '<guid isPermaLink="false">0b7c8a52-4f0d-4f43-9c1b-7f3f0c1f3a10</guid>' +
        '<pubDate>Sun, 01 Nov 2026 08:00:00 GMT</pubDate><description>First</description>' +
        '<dc:creator>Ada</dc:creator><category>News</category>' +
        '<enclosure url="https://cms.example.com/uploads/og.jpg" type="image/jpeg" length="0"/></item>',
    );
  });

  it('leaves out what is missing', () => {
    const xml = rssXml({ ...feed, updated: null, items: [] });
    expect(xml).not.toContain('lastBuildDate');
    expect(xml).not.toContain('atom:link href');
    expect(xml).not.toContain('<item>');
  });
});
