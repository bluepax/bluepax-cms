import { fail } from '@sveltejs/kit';
import { BRAND_TERMS_MAX, COUNTRY_CODES } from '@bluepax/presets';
import { field, requirePermission } from '#lib/server/guard.ts';
import { clientIp } from '#lib/server/http.ts';
import {
  INSIGHTS_MANAGE,
  readInsights,
  saveInsights,
} from '#lib/server/modules/insights/settings.ts';
import { InvalidInputError } from '#lib/server/modules/site/values.ts';
import { can } from '#lib/server/modules/users/auth.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import { SITE_PERMISSION } from '#lib/server/site-actions.ts';
import type { Actions, PageServerLoad } from './$types';

// Settings of the dashboards (chapter 14, "看板"; docs/adr/0055): admins only, and only while
// the module is on (404 otherwise). The credentials of data sources and the monitoring engines
// get their sections here with the later 1.1 features.
export const load: PageServerLoad = async ({ locals }) => {
  const user = requirePermission(locals, INSIGHTS_MANAGE);
  return {
    insights: await readInsights(getDatabase()),
    countries: [...COUNTRY_CODES],
    brandTermsMax: BRAND_TERMS_MAX,
    // Where the brand terms are edited, for those who may.
    siteSettings: can(user, SITE_PERMISSION) ? '/settings' : null,
  };
};

export const actions: Actions = {
  save: async (event) => {
    const user = requirePermission(event.locals, INSIGHTS_MANAGE);
    const form = await event.request.formData();
    try {
      await saveInsights(
        getDatabase(),
        { defaultCountry: field(form, 'defaultCountry') },
        { id: user.id, ip: clientIp(event) },
      );
      return { saved: 'insights' };
    } catch (error) {
      if (!(error instanceof InvalidInputError)) throw error;
      return fail(400, { failed: 'insights', invalid: error.fields });
    }
  },
};
