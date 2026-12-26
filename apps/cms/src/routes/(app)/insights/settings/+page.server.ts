import { fail, redirect } from '@sveltejs/kit';
import {
  AI_SOURCES_MAX,
  BRAND_TERMS_MAX,
  COMPETITOR_MAX_LENGTH,
  COMPETITORS_MAX,
  COUNTRY_CODES,
  MONITORING_FREQUENCIES,
  MONTHLY_LIMIT_MAX,
} from '@bluepax/presets';
import { field, requirePermission } from '#lib/server/guard.ts';
import { clientIp } from '#lib/server/http.ts';
import {
  Ga4Error,
  ga4Settings,
  removeGa4Property,
  requestGa4Backfill,
  requestGa4Sync,
  saveGa4Property,
  sendGa4Sync,
  testGa4,
} from '#lib/server/modules/insights/ga4.ts';
import {
  chooseGscProperty,
  GscError,
  gscSettings,
  requestGscBackfill,
  requestGscSync,
  sendGscSync,
  testGsc,
} from '#lib/server/modules/insights/gsc.ts';
import {
  GeoSettingsError,
  geoEngineSettings,
  limitMicros,
  removeGeoEngine,
  saveCompetitors,
  saveGeoEngine,
  saveMonitoring,
  testGeoEngine,
} from '#lib/server/modules/insights/geo.ts';
import { geoEndpoints } from '#lib/server/modules/insights/geo-engines.ts';
import {
  currentGeoRun,
  geoReadiness,
  GeoRunError,
  latestGeoRun,
  requestGeoRun,
} from '#lib/server/modules/insights/geo-run.ts';
import { monthOf, monthSpend } from '#lib/server/modules/insights/geo-spend.ts';
import {
  beginGoogleAuthorization,
  disconnectGoogle,
  GoogleAuthError,
  googleAuthSettings,
  removeGoogleClient,
  saveGoogleClient,
} from '#lib/server/modules/insights/google-auth.ts';
import { googleEndpoints } from '#lib/server/modules/insights/google.ts';
import {
  INSIGHTS_MANAGE,
  readInsights,
  saveAiSources,
  saveInsights,
} from '#lib/server/modules/insights/settings.ts';
import type { Actor } from '#lib/server/modules/site/settings.ts';
import { InvalidInputError } from '#lib/server/modules/site/values.ts';
import { can } from '#lib/server/modules/users/auth.ts';
import {
  cmsOrigin,
  encryptionKey,
  geoEndpointOverride,
  getDatabase,
  getJobs,
  googleEndpointOverride,
} from '#lib/server/runtime.ts';
import { SITE_PERMISSION } from '#lib/server/site-actions.ts';
import type { Actions, PageServerLoad, RequestEvent } from './$types';

// Settings of the dashboards (chapter 14, "看板"; docs/adr/0055): admins only, and only while
// the module is on (404 otherwise). The authorization of a Google account (docs/adr/0064) and
// Search Console are set up here (docs/adr/0058), GA4 and the AI referral sources too
// (docs/adr/0059), and the monitoring
// engines with the frequency and the monthly cost limit of citation monitoring (docs/adr/0060).
// Nothing the page loads holds a secret.
export const load: PageServerLoad = async ({ locals, url }) => {
  const user = requirePermission(locals, INSIGHTS_MANAGE);
  const db = getDatabase();
  const now = new Date();
  const insights = await readInsights(db);
  const ready = await geoReadiness(db, now);
  return {
    insights,
    geo: {
      engines: await geoEngineSettings(db),
      frequencies: [...MONITORING_FREQUENCIES],
      competitorsMax: COMPETITORS_MAX,
      competitorLength: COMPETITOR_MAX_LENGTH,
      limitMax: MONTHLY_LIMIT_MAX,
      month: monthOf(now),
      spentMicros: (await monthSpend(db, monthOf(now))).spentMicros,
      limitMicros: limitMicros(insights),
      prompts: ready.prompts,
      problem: ready.problem,
      running: await currentGeoRun(db, now),
      latest: await latestGeoRun(db, now),
    },
    googleAuth: await googleAuthSettings(db, cmsOrigin(url)),
    // How the trip to Google ended, when the callback sent the browser back here.
    googleResult: url.searchParams.get('google'),
    google: await gscSettings(getDatabase()),
    ga4: await ga4Settings(getDatabase()),
    aiSourcesMax: AI_SOURCES_MAX,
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

const googleServices = () => ({
  encryptionKey: encryptionKey(),
  endpoints: googleEndpoints(googleEndpointOverride()),
});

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
    if (error instanceof GoogleAuthError) {
      return fail(400, { failed: 'google', error: `auth_${error.code}` });
    }
    if (error instanceof Ga4Error) {
      return fail(error.code === 'sync_pending' ? 409 : 400, {
        failed: 'google',
        error: `ga4_${error.code}`,
      });
    }
    if (!(error instanceof GscError)) throw error;
    return fail(error.code === 'sync_pending' ? 409 : 400, { failed: 'google', error: error.code });
  }
}

/** Runs one of the monitoring actions; a refusal becomes a message of the page. */
async function geo<T>(event: RequestEvent, saved: string, run: (actor: Actor) => Promise<T>) {
  const user = requirePermission(event.locals, INSIGHTS_MANAGE);
  try {
    const result = await run({ id: user.id, ip: clientIp(event) });
    return { saved, ...(result as object) };
  } catch (error) {
    if (error instanceof GoogleRefused) {
      return fail(400, { failed: 'geo', error: `geo_engine_${error.code}` });
    }
    if (error instanceof GeoSettingsError) {
      return fail(400, { failed: 'geo', error: `geo_${error.code}` });
    }
    if (error instanceof GeoRunError) {
      return fail(error.code === 'run_pending' ? 409 : 400, {
        failed: 'geo',
        error: `geo_${error.code}`,
      });
    }
    if (!(error instanceof InvalidInputError)) throw error;
    return fail(400, { failed: saved, invalid: error.fields });
  }
}

export const actions: Actions = {
  // The OAuth client of the instance's own Google Cloud project (docs/adr/0064).
  googleClientSave: async (event) => {
    const form = await event.request.formData();
    return google(event, 'google-client', async (actor) => {
      await saveGoogleClient(
        getDatabase(),
        { clientId: field(form, 'clientId'), clientSecret: field(form, 'clientSecret') },
        actor,
        googleServices(),
      );
    });
  },
  googleClientRemove: (event) =>
    google(event, 'google-client-removed', (actor) =>
      removeGoogleClient(getDatabase(), actor, googleServices()),
    ),
  // "Sign in with Google": sends the browser to Google; the callback route finishes it.
  googleConnect: async (event) => {
    let location = '';
    const services = googleServices();
    const result = await google(event, 'google-connect', async () => {
      const user = requirePermission(event.locals, INSIGHTS_MANAGE);
      location = await beginGoogleAuthorization(
        getDatabase(),
        user,
        cmsOrigin(event.url),
        services,
      );
    });
    // Another site, and the only one this action may send the browser to.
    if (location) redirect(303, location, { external: [new URL(services.endpoints.auth).origin] });
    return result;
  },
  googleDisconnect: (event) =>
    google(event, 'google-disconnected', (actor) =>
      disconnectGoogle(getDatabase(), actor, googleServices()),
    ),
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

  // The latest 90 days once more, for days an earlier sync left out (docs/adr/0062).
  gscBackfill: (event) =>
    google(event, 'gsc-backfill', (actor) => requestGscBackfill(getDatabase(), getJobs(), actor)),

  // GA4 (docs/adr/0059): the property ID is typed in, then tested, then synced.
  ga4Property: async (event) => {
    const form = await event.request.formData();
    let changed = false;
    const result = await google(event, 'ga4-property', async (actor) => {
      changed = await saveGa4Property(getDatabase(), field(form, 'property'), actor);
    });
    return 'saved' in result && !changed ? { saved: 'ga4-property-unchanged' } : result;
  },
  ga4Test: async (event) => {
    let started = false;
    const result = await google(event, 'ga4-test', async () => {
      const db = getDatabase();
      const test = await testGa4(db, {
        encryptionKey: encryptionKey(),
        endpoints: googleEndpoints(googleEndpointOverride()),
      });
      if (!test.ok) throw new GoogleRefused(`ga4_${test.error}`);
      // The first test that passes starts the first sync right away.
      if (test.started) await sendGa4Sync(db, getJobs());
      started = test.started;
    });
    return 'saved' in result && started ? { saved: 'ga4-started' } : result;
  },
  ga4Sync: (event) =>
    google(event, 'ga4-sync', (actor) => requestGa4Sync(getDatabase(), getJobs(), actor)),

  ga4Backfill: (event) =>
    google(event, 'ga4-backfill', (actor) => requestGa4Backfill(getDatabase(), getJobs(), actor)),
  ga4Remove: (event) =>
    google(event, 'ga4-removed', (actor) => removeGa4Property(getDatabase(), actor)),
  // The host names added to the built-in AI assistants.
  aiSources: async (event) => {
    const user = requirePermission(event.locals, INSIGHTS_MANAGE);
    const form = await event.request.formData();
    try {
      await saveAiSources(getDatabase(), field(form, 'aiSources'), {
        id: user.id,
        ip: clientIp(event),
      });
      return { saved: 'ai-sources' };
    } catch (error) {
      if (!(error instanceof InvalidInputError)) throw error;
      return fail(400, { failed: 'ai-sources', invalid: error.fields });
    }
  },

  // The monitoring engines (docs/adr/0060): a key, a model and prices each; tested by listing
  // the engine's models, which costs nothing.
  geoEngineSave: async (event) => {
    const form = await event.request.formData();
    return geo(event, 'geo-engine', async (actor) => {
      await saveGeoEngine(
        getDatabase(),
        {
          engine: field(form, 'engine'),
          apiKey: field(form, 'apiKey'),
          model: field(form, 'model'),
          input: field(form, 'input'),
          output: field(form, 'output'),
          search: field(form, 'search'),
        },
        actor,
        encryptionKey(),
      );
    });
  },
  geoEngineTest: async (event) => {
    const form = await event.request.formData();
    return geo(event, 'geo-engine-test', async () => {
      const test = await testGeoEngine(getDatabase(), field(form, 'engine'), {
        encryptionKey: encryptionKey(),
        endpoints: geoEndpoints(geoEndpointOverride()),
      });
      if (!test.ok) throw new GoogleRefused(test.error);
    });
  },
  geoEngineRemove: async (event) => {
    const form = await event.request.formData();
    return geo(event, 'geo-engine-removed', (actor) =>
      removeGeoEngine(getDatabase(), field(form, 'engine'), actor),
    );
  },
  geoMonitoring: async (event) => {
    const form = await event.request.formData();
    return geo(event, 'geo-monitoring', async (actor) => {
      await saveMonitoring(
        getDatabase(),
        { frequency: field(form, 'frequency'), monthlyLimit: field(form, 'monthlyLimit') },
        actor,
      );
    });
  },
  geoCompetitors: async (event) => {
    const form = await event.request.formData();
    return geo(event, 'geo-competitors', async (actor) => {
      await saveCompetitors(getDatabase(), field(form, 'competitors'), actor);
    });
  },
  // "Monitor now": a run outside the frequency, under the same limit.
  geoRun: (event) =>
    geo(event, 'geo-run', async (actor) => {
      await requestGeoRun(getDatabase(), getJobs(), actor);
    }),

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
