import { error, redirect } from '@sveltejs/kit';
import { m } from '#lib/paraglide/messages.js';
import { requirePermission } from '#lib/server/guard.ts';
import { mediaContext } from '#lib/server/media-actions.ts';
import { getMediaViews } from '#lib/server/modules/media/library.ts';
import { officeInput } from '#lib/server/modules/regions/forms.ts';
import { REGIONS_PERMISSION } from '#lib/server/modules/regions/manifest.ts';
import {
  deleteOffice,
  getOffice,
  listRegions,
  updateOffice,
} from '#lib/server/modules/regions/regions.ts';
import { contentLanguages } from '#lib/server/modules/site/settings.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import { settingsAction } from '#lib/server/site-actions.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, params, url }) => {
  requirePermission(locals, REGIONS_PERMISSION);
  const { db, storage } = mediaContext();
  const office = await getOffice(db, params.id);
  if (!office) error(404, m.error_not_found());
  const [regions, views] = await Promise.all([
    listRegions(db),
    getMediaViews(db, storage, office.logo ? [office.logo] : []),
  ]);
  const logo = views[0];
  return {
    office,
    regions: regions.map(({ id, name }) => ({ id, name })),
    logo: logo
      ? {
          id: logo.id,
          name: logo.name,
          mimeType: logo.mimeType,
          width: logo.width,
          height: logo.height,
          thumbUrl: logo.thumbUrl,
        }
      : null,
    created: url.searchParams.has('created'),
  };
};

export const actions: Actions = {
  update: (event) =>
    settingsAction(event, REGIONS_PERMISSION, 'update', async (form, actor) => {
      const { codes } = await contentLanguages(getDatabase());
      await updateOffice(mediaContext(), event.params.id, officeInput(form, codes), actor);
    }),
  delete: (event) =>
    settingsAction(event, REGIONS_PERMISSION, 'delete', async (_form, actor) => {
      await deleteOffice(getDatabase(), event.params.id, actor);
      redirect(303, '/regions?deleted=office');
    }),
};
