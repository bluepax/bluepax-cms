import type { Llms, Robots } from '@bluepax/cms-client/contract';
import { llms, robots } from '#lib/server/delivery/seo-data.ts';
import { requirePermission } from '#lib/server/guard.ts';
import { SEO_EDIT, seoPreviewContext } from '#lib/server/seo-actions.ts';
import type { PageServerLoad } from './$types';

// The llms.txt and robots.txt the frontend serves, as the Delivery API hands them out.
export const load: PageServerLoad = async (event) => {
  requirePermission(event.locals, SEO_EDIT);
  const ctx = await seoPreviewContext(event);
  const [llmsData, robotsData] = await Promise.all([llms(ctx), robots(ctx)]);
  return {
    llms: (llmsData.body as Llms).text,
    robots: (robotsData.body as Robots).text,
    baseUrl: ctx.config.frontend.baseUrl,
  };
};
