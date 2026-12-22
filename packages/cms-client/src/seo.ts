// XML of the sitemap and the RSS feed from the `/seo/sitemap` and `/feed` data (docs/spec/README.md
// chapter 17, "SEO 数据与事件"; docs/adr/0023). The CMS sends data, the frontend serves the files:
// `/sitemap.xml` (the index), one file per segment and an RSS file per language. robots.txt and
// llms.txt come finished in the `text` of their endpoints.
import type { Feed, SitemapIndex, SitemapSegment } from './contract.ts';
import type { SitemapType } from './seo-constants.ts';

/** Text for XML content and attribute values. */
export function escapeXml(value: string): string {
  return (
    value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;')
      // XML 1.0 has no place for C0 controls other than tab, LF and CR, nor U+FFFE / U+FFFF.
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '')
  );
}

const XML_HEADER = '<?xml version="1.0" encoding="UTF-8"?>\n';

/**
 * The sitemap index (`/sitemap.xml`). `segmentUrl` gives the absolute URL at which the frontend
 * serves a segment, e.g. `https://www.example.com/sitemaps/post-1.xml`.
 */
export function sitemapIndexXml(
  index: SitemapIndex,
  segmentUrl: (segment: { type: SitemapType; page: number }) => string,
): string {
  const items = index.segments.map((segment) => {
    const lastmod = segment.lastModified
      ? `<lastmod>${escapeXml(segment.lastModified)}</lastmod>`
      : '';
    return `  <sitemap><loc>${escapeXml(segmentUrl(segment))}</loc>${lastmod}</sitemap>\n`;
  });
  return `${XML_HEADER}<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${items.join('')}</sitemapindex>\n`;
}

/** One segment of the sitemap, with `xhtml:link` alternates per language. */
export function sitemapXml(segment: SitemapSegment): string {
  const items = segment.entries.map((entry) => {
    const lastmod = entry.lastModified ? `<lastmod>${escapeXml(entry.lastModified)}</lastmod>` : '';
    const links = entry.alternates
      .map(
        (a) =>
          `<xhtml:link rel="alternate" hreflang="${escapeXml(a.hreflang)}" href="${escapeXml(a.href)}"/>`,
      )
      .join('');
    return `  <url><loc>${escapeXml(entry.loc)}</loc>${lastmod}${links}</url>\n`;
  });
  return `${XML_HEADER}<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">\n${items.join('')}</urlset>\n`;
}

/** RFC 822 dates, as RSS 2.0 wants them. */
function rssDate(iso: string): string {
  return new Date(iso).toUTCString();
}

/**
 * An RSS 2.0 feed of a language. `selfUrl` is the absolute URL the frontend serves it at (the
 * `atom:link rel="self"` feed readers expect).
 */
export function rssXml(feed: Feed, options: { selfUrl?: string } = {}): string {
  const head = [
    `<title>${escapeXml(feed.title)}</title>`,
    `<link>${escapeXml(feed.link)}</link>`,
    `<description>${escapeXml(feed.description || feed.title)}</description>`,
    `<language>${escapeXml(feed.locale.toLowerCase())}</language>`,
    ...(feed.updated ? [`<lastBuildDate>${rssDate(feed.updated)}</lastBuildDate>`] : []),
    ...(options.selfUrl
      ? [`<atom:link href="${escapeXml(options.selfUrl)}" rel="self" type="application/rss+xml"/>`]
      : []),
  ];
  const items = feed.items.map((item) => {
    const parts = [
      `<title>${escapeXml(item.title)}</title>`,
      `<link>${escapeXml(item.url)}</link>`,
      `<guid isPermaLink="false">${escapeXml(item.id)}</guid>`,
      ...(item.publishedAt ? [`<pubDate>${rssDate(item.publishedAt)}</pubDate>`] : []),
      ...(item.summary ? [`<description>${escapeXml(item.summary)}</description>`] : []),
      ...item.authors.map((name) => `<dc:creator>${escapeXml(name)}</dc:creator>`),
      ...item.categories.map((name) => `<category>${escapeXml(name)}</category>`),
      ...(item.image
        ? [
            `<enclosure url="${escapeXml(item.image.url)}" type="${escapeXml(item.image.type)}" length="0"/>`,
          ]
        : []),
    ];
    return `    <item>${parts.join('')}</item>\n`;
  });
  return `${XML_HEADER}<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:dc="http://purl.org/dc/elements/1.1/">\n  <channel>\n    ${head.join('\n    ')}\n${items.join('')}  </channel>\n</rss>\n`;
}
