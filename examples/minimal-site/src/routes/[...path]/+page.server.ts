import { error, redirect } from '@sveltejs/kit';
import { pageParam } from '#lib/format.ts';
import { isLocalPath, redirectTarget } from '#lib/links.ts';
import { cms } from '#lib/server/cms.ts';
import { fromCms, viewOf } from '#lib/server/content.ts';
import type { PageServerLoad } from './$types';

// Every address goes to `/routes/resolve` (chapter 20, checklist step 2): the frontend follows the
// route templates the CMS sends instead of keeping its own list of addresses. The CMS's redirect
// table answers there too: a 301 (to a path or another site) or a 410 for deleted content. A 404
// is reported to the CMS's 404 log by hooks.server.ts, and so is the hit of a 301 entry.
export const load: PageServerLoad = async ({ url, fetch, locals }) => {
  const client = cms(fetch, url.pathname);
  const route = await fromCms(client.resolveRoute(url.pathname), locals);
  if (route.status === 301) {
    const target = redirectTarget(route.location, url.search);
    if (!target) error(404, 'Not found', { code: 'not_found' });
    // hooks.server.ts reports the hit ("看板 → SEO → 技术健康 → 301 命中").
    locals.redirectHit = true;
    // Entries of the redirect table may lead to another site; SvelteKit needs to be told.
    redirect(301, target, { external: !isLocalPath(target) });
  }
  if (route.status === 410) error(410, 'Gone', { code: 'gone' });
  if (route.status !== 200) error(404, 'Not found', { code: 'not_found' });
  const page = pageParam(url);
  if (page === null) error(404, 'Not found', { code: 'not_found' });
  return {
    view: await fromCms(viewOf(client, route, page, url.searchParams), locals),
    alternates: route.alternates,
  };
};
