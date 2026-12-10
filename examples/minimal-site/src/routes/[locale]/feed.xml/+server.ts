import { isCmsError, rssXml } from '@bluepax/cms-client';
import { error } from '@sveltejs/kit';
import { cms } from '#lib/server/cms.ts';
import { fromCms } from '#lib/server/content.ts';
import { fileResponse } from '#lib/server/seo-files.ts';
import type { RequestHandler } from './$types';

// The RSS feed of a language, e.g. `/en/feed.xml`: its latest 20 posts. The layout links it
// from every page of the language.
export const GET: RequestHandler = async ({ params, url, fetch, locals }) => {
  const feed = await fromCms(
    cms(fetch)
      .getFeed({ locale: params.locale })
      .catch((cause: unknown) => {
        if (isCmsError(cause) && cause.code === 'invalid_locale') {
          error(404, 'Not found', { code: 'not_found' });
        }
        throw cause;
      }),
    locals,
  );
  return fileResponse(
    rssXml(feed, { selfUrl: `${url.origin}${url.pathname}` }),
    'application/rss+xml',
  );
};
