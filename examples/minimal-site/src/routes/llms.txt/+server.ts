import { cms } from '#lib/server/cms.ts';
import { fromCms } from '#lib/server/content.ts';
import { fileResponse } from '#lib/server/seo-files.ts';
import type { RequestHandler } from './$types';

// llms.txt (llmstxt.org) as the CMS writes it: the site, then per language the home page, pages,
// the latest posts and the categories.
export const GET: RequestHandler = async ({ fetch, locals }) => {
  const llms = await fromCms(cms(fetch).getLlms(), locals);
  return fileResponse(llms.text, 'text/plain');
};
