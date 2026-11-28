// One version snapshot of a page language (docs/adr/0020), read-only, with what differs from
// the version the editor edits now. Loading it into the working copy is the editor's
// `?/rollback` action.
import { error } from '@sveltejs/kit';
import { m } from '#lib/paraglide/messages.js';
import { requirePermission } from '#lib/server/guard.ts';
import { PageError } from '#lib/server/modules/pages/errors.ts';
import { getPage, getPageRevision, getTranslation } from '#lib/server/modules/pages/pages.ts';
import { PAGES_EDIT, currentSetup } from '#lib/server/pages-actions.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, params, url }) => {
  requirePermission(locals, PAGES_EDIT);
  const db = getDatabase();
  const locale = url.searchParams.get('locale') ?? '';
  try {
    const page = await getPage(db, params.id);
    const [revision, current, setup] = await Promise.all([
      getPageRevision(db, page.id, locale, params.revisionId),
      getTranslation(db, page.id, locale),
      currentSetup(),
    ]);
    return {
      page: { id: page.id, isHome: page.isHome },
      locale,
      dir: setup.languages.find((l) => l.code === locale)?.dir ?? 'ltr',
      routes: setup.routes,
      revision,
      version: current.updatedAt.toISOString(),
    };
  } catch (err) {
    if (
      err instanceof PageError &&
      (err.code === 'not_found' || err.code === 'revision_not_found')
    ) {
      error(404, m.error_not_found());
    }
    throw err;
  }
};
