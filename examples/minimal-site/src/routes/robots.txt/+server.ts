import { cms } from '#lib/server/cms.ts';
import { fromCms } from '#lib/server/content.ts';
import { fileResponse } from '#lib/server/seo-files.ts';
import type { RequestHandler } from './$types';

// robots.txt as the CMS writes it ("SEO → Robots 规则"): indexing on or off, AI crawlers turned
// away, the admin's own rules and the sitemap.
export const GET: RequestHandler = async ({ fetch, locals }) => {
  const robots = await fromCms(cms(fetch).getRobots(), locals);
  return fileResponse(robots.text, 'text/plain');
};
