import type { SitemapIndex } from '@bluepax/cms-client/contract';
import { sitemapIndex, sitemapUrl } from '#lib/server/delivery/seo-data.ts';
import { requirePermission } from '#lib/server/guard.ts';
import { listNotFound } from '#lib/server/modules/seo/not-found.ts';
import { redirectCounts } from '#lib/server/modules/seo/redirects.ts';
import { readSeoData } from '#lib/server/modules/seo/settings.ts';
import { SEO_EDIT, seoPreviewContext } from '#lib/server/seo-actions.ts';
import type { PageServerLoad } from './$types';

// The overview: what the sitemap lists per type, whether robots lets search engines in, the
// redirect table and the most reported 404s of the last 7 days.
export const load: PageServerLoad = async (event) => {
  requirePermission(event.locals, SEO_EDIT);
  const ctx = await seoPreviewContext(event);
  const [index, robots, defaults, redirects, notFound] = await Promise.all([
    sitemapIndex(ctx),
    readSeoData(ctx.db, 'seo.robots'),
    readSeoData(ctx.db, 'seo.defaults'),
    redirectCounts(ctx.db),
    listNotFound(ctx.db, { days: 7, pageSize: 5 }),
  ]);
  const sitemap = index.body as SitemapIndex;
  const types = new Map<string, { count: number; segments: number; lastModified: string | null }>();
  for (const segment of sitemap.segments) {
    const entry = types.get(segment.type) ?? { count: 0, segments: 0, lastModified: null };
    entry.count += segment.count;
    entry.segments += 1;
    if (
      segment.lastModified &&
      (!entry.lastModified || segment.lastModified > entry.lastModified)
    ) {
      entry.lastModified = segment.lastModified;
    }
    types.set(segment.type, entry);
  }
  return {
    sitemap: {
      url: sitemapUrl(ctx),
      types: [...types].map(([type, value]) => ({ type, ...value })),
      total: sitemap.segments.reduce((sum, s) => sum + s.count, 0),
    },
    robots: { index: robots.index, blocked: robots.blockedAiCrawlers.length },
    defaults: {
      languages: ctx.routing.languages,
      described: ctx.routing.languages.filter((code) => defaults.description[code]),
      image: defaults.image !== null,
    },
    redirects,
    notFound: {
      total: notFound.total,
      overflow: notFound.overflow,
      top: notFound.items.map((row) => ({
        path: row.path,
        hits: row.hits,
        redirect: row.redirect !== null,
      })),
    },
  };
};
