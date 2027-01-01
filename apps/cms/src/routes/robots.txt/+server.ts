// The robots.txt of the CMS's own domain (chapter 21; docs/adr/0086): media files while the site
// may be indexed, nothing else. The frontend's robots.txt is another one (`GET /seo/robots`).
import { cmsRobots, cmsRobotsText } from '#lib/server/modules/media/indexing.ts';
import { getDatabase, isReady } from '#lib/server/runtime.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async () => {
  const text = (await isReady())
    ? await cmsRobots(getDatabase())
    : cmsRobotsText({ index: false, blockedAiCrawlers: [] });
  return new Response(text, {
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      // Short, so that a CDN in front follows the switch soon.
      'Cache-Control': 'public, max-age=300',
    },
  });
};
