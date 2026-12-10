import { sitemapXml } from '@bluepax/cms-client';
import { error } from '@sveltejs/kit';
import { cms } from '#lib/server/cms.ts';
import { fromCms } from '#lib/server/content.ts';
import { fileResponse, segmentOf } from '#lib/server/seo-files.ts';
import type { RequestHandler } from './$types';

// One segment of the sitemap, e.g. `/sitemaps/post-1.xml`, with the addresses of every language
// and their hreflang alternates.
export const GET: RequestHandler = async ({ params, fetch, locals }) => {
  const segment = segmentOf(params.file);
  if (!segment) error(404, 'Not found', { code: 'not_found' });
  const data = await fromCms(
    cms(fetch).getSitemapSegment(segment.type, { page: segment.page }),
    locals,
  );
  return fileResponse(sitemapXml(data), 'application/xml');
};
