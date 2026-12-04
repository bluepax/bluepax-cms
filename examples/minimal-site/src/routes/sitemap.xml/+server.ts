import { sitemapIndexXml } from '@bluepax/cms-client';
import { cms } from '#lib/server/cms.ts';
import { fromCms } from '#lib/server/content.ts';
import { fileResponse, segmentPath } from '#lib/server/seo-files.ts';
import type { RequestHandler } from './$types';

// The sitemap index at `{frontend base URL}/sitemap.xml`, which robots.txt names: one segment
// per content type and 5 000 addresses.
export const GET: RequestHandler = async ({ url, fetch, locals }) => {
  const index = await fromCms(cms(fetch).getSitemapIndex(), locals);
  const xml = sitemapIndexXml(index, (segment) => `${url.origin}${segmentPath(segment)}`);
  return fileResponse(xml, 'application/xml');
};
