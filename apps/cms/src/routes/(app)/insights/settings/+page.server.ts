import { fail } from '@sveltejs/kit';
import { BRAND_TERMS_MAX, COUNTRY_CODES } from '@bluepax/presets';
import { field, requirePermission } from '#lib/server/guard.ts';
import { clientIp } from '#lib/server/http.ts';
import {
  chooseGscProperty,
  GscError,
  gscSettings,
  removeGoogleKey,
  requestGscSync,
  saveGoogleKey,
  sendGscSync,
  testGsc,
} from '#lib/server/modules/insights/gsc.ts';
import { googleEndpoints } from '#lib/server/modules/insights/google.ts';
import {
  INSIGHTS_MANAGE,
  readInsights,
  saveInsights,
} from '#lib/server/modules/insights/settings.ts';
import type { Actor } from '#lib/server/modules/site/settings.ts';
import { InvalidInputError } from '#lib/server/modules/site/values.ts';
import { can } from '#lib/server/modules/users/auth.ts';
import {
  encryptionKey,
  getDatabase,
  getJobs,
  googleEndpointOverride,
} from '#lib/server/runtime.ts';
import { SITE_PERMISSION } from '#lib/server/site-actions.ts';
import type { Actions, PageServerLoad, RequestEvent } from './$types';

// Settings of the dashboards (chapter 14, "看板"; docs/adr/0055): admins only, and only while
// the module is on (404 otherwise). The Google service account and Search Console are set up
// here (docs/adr/0058); GA4 and the monitoring engines get their sections with the later 1.1
// features. Nothing the page loads holds a secret.
export const load: PageServerLoad = async ({ locals }) => {
  const user = requirePermission(locals, INSIGHTS_MANAGE);
  return {
    insights: await readInsights(getDatabase()),
    google: await gscSettings(getDatabase()),
    countries: [...COUNTRY_CODES],
    brandTermsMax: BRAND_TERMS_MAX,
    // Where the brand terms are edited, for those who may.
    siteSettings: can(user, SITE_PERMISSION) ? '/settings' : null,
  };
};

/** Google's answer to the connection test, on its way to the page. */
class GoogleRefused extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

/** Runs one of the Google actions; a refusal becomes a message of the page. */
async function google<T>(event: RequestEvent, saved: string, run: (actor: Actor) => Promise<T>) {
  const user = requirePermission(event.locals, INSIGHTS_MANAGE);
  try {
    const result = await run({ id: user.id, ip: clientIp(event) });
    return { saved, ...(result as object) };
  } catch (error) {
    if (error instanceof GoogleRefused) {
      return fail(400, { failed: 'google', error: `google_${error.code}` });
    }
    if (!(error instanceof GscError)) throw error;
    return fail(error.code === 'sync_pending' ? 409 : 400, { failed: 'google', error: error.code });
  }
}

export const actions: Actions = {
  // The service account key, pasted as the JSON file Google hands out.
  googleSave: async (event) => {
    const form = await event.request.formData();
    return google(event, 'google', async (actor) => {
      await saveGoogleKey(getDatabase(), field(form, 'key'), actor, encryptionKey());
    });
  },
  googleRemove: (event) =>
    google(event, 'google-removed', (actor) => removeGoogleKey(getDatabase(), actor)),
  // "Test connection": lists the properties the account can read.
  gscTest: (event) =>
    google(event, 'gsc-test', async () => {
      const test = await testGsc(getDatabase(), {
        encryptionKey: encryptionKey(),
        endpoints: googleEndpoints(googleEndpointOverride()),
      });
      if (!test.ok) throw new GoogleRefused(test.error);
      return { properties: test.properties.length, propertyLost: test.propertyLost };
    }),
  gscProperty: async (event) => {
    const form = await event.request.formData();
    return google(event, 'gsc-property', async (actor) => {
      const db = getDatabase();
      // A new choice starts its first sync right away.
      if (await chooseGscProperty(db, field(form, 'property'), actor)) {
        await sendGscSync(db, getJobs());
      }
    });
  },
  gscSync: (event) =>
    google(event, 'gsc-sync', (actor) => requestGscSync(getDatabase(), getJobs(), actor)),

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
