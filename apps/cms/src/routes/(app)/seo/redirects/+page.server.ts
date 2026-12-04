import { REDIRECT_SOURCES, type RedirectSource } from '@bluepax/db';
import { field, requirePermission } from '#lib/server/guard.ts';
import { SeoError } from '#lib/server/modules/seo/errors.ts';
import {
  CSV_MAX_BYTES,
  deleteRedirect,
  importRedirects,
  listRedirects,
  redirectCounts,
  type RedirectFilter,
} from '#lib/server/modules/seo/redirects.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import { SEO_EDIT, seoAction } from '#lib/server/seo-actions.ts';
import type { Actions, PageServerLoad } from './$types';

// The redirect table (docs/adr/0023): filters, the CSV import (the whole file or nothing) and
// deleting entries. Adding and editing have their own pages.
export const load: PageServerLoad = async ({ locals, url }) => {
  requirePermission(locals, SEO_EDIT);
  const db = getDatabase();
  const q = url.searchParams.get('q') ?? '';
  const status = url.searchParams.get('status');
  const source = url.searchParams.get('source');
  const filter: RedirectFilter = { q, page: Number(url.searchParams.get('page')) || 1 };
  if (status === '301' || status === '410') filter.status = Number(status) as 301 | 410;
  if ((REDIRECT_SOURCES as readonly string[]).includes(source ?? '')) {
    filter.source = source as RedirectSource;
  }
  const [list, counts] = await Promise.all([listRedirects(db, filter), redirectCounts(db)]);
  return {
    list,
    counts,
    q,
    status: filter.status ?? null,
    source: filter.source ?? null,
    maxBytes: CSV_MAX_BYTES,
  };
};

export const actions: Actions = {
  import: (event) =>
    seoAction(event, SEO_EDIT, 'import', async (form, actor) => {
      const file = form.get('file');
      if (!(file instanceof File) || file.size === 0) throw new SeoError('csv', { file: 'empty' });
      if (file.size > CSV_MAX_BYTES) throw new SeoError('csv', { file: 'too_large' });
      const bytes = new Uint8Array(await file.arrayBuffer());
      return { imported: await importRedirects(getDatabase(), bytes, actor) };
    }),
  delete: (event) =>
    seoAction(event, SEO_EDIT, 'delete', async (form, actor) => {
      await deleteRedirect(getDatabase(), field(form, 'id'), actor);
    }),
};
