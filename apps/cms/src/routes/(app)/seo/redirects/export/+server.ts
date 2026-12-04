import { requirePermission } from '#lib/server/guard.ts';
import { exportRedirects } from '#lib/server/modules/seo/redirects.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import { SEO_EDIT } from '#lib/server/seo-actions.ts';
import type { RequestHandler } from './$types';

// The whole table as CSV (`from,to,status`), which the import reads back.
export const GET: RequestHandler = async ({ locals }) => {
  requirePermission(locals, SEO_EDIT);
  const csv = await exportRedirects(getDatabase());
  const day = new Date().toISOString().slice(0, 10);
  return new Response(csv, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="redirects-${day}.csv"`,
      'Cache-Control': 'no-store',
    },
  });
};
