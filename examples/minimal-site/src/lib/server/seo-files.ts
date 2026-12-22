// The SEO files of this frontend (chapter 20, checklist step 4; docs/adr/0023): the CMS sends the
// data of `/seo/*` and `/feed`, the SDK writes the sitemap and RSS XML, robots.txt and llms.txt
// come finished. Crawlers may keep them for five minutes; the CMS client revalidates with ETags.
import { SITEMAP_TYPES, type SitemapType } from '@bluepax/cms-client';

export function fileResponse(body: string, type: string): Response {
  return new Response(body, {
    headers: { 'Content-Type': `${type}; charset=utf-8`, 'Cache-Control': 'public, max-age=300' },
  });
}

/** Where this frontend serves a sitemap segment: `/sitemaps/post-1.xml`. */
export function segmentPath(segment: { type: SitemapType; page: number }): string {
  return `/sitemaps/${segment.type}-${segment.page}.xml`;
}

/** The segment a file name of `segmentPath` names, or null. */
export function segmentOf(file: string): { type: SitemapType; page: number } | null {
  const match = /^([A-Za-z]+)-([1-9]\d{0,5})\.xml$/.exec(file);
  const type = SITEMAP_TYPES.find((t) => t === match?.[1]);
  return match && type ? { type, page: Number(match[2]) } : null;
}
