import { fileURLToPath } from 'node:url';
import {
  createDatabase,
  createPool,
  migrationSets,
  runMigrations,
  schema,
  type Database,
} from '@bluepax/db';
import { freshTestDatabase } from '@bluepax/db/testing';
import {
  configFromPreset,
  parseConfigYaml,
  stringifyConfig,
  TRACKING_CODE_MAX_BYTES,
} from '@bluepax/presets';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { listAudit } from '../../audit.ts';
import { activeModules, exportInstanceConfig, initializeInstance } from '../../instance.ts';
import { migrationSetNames, registry } from '../../modules.ts';
import { rotateWebhookSecret, saveWebhookSettings } from '../api/webhooks.ts';
import { InvalidInputError } from '../site/values.ts';
import {
  conversionEventSwitches,
  readTracking,
  saveTracking,
  siteTracking,
  type TrackingInput,
} from './settings.ts';

// Chapter 13, "追踪" (docs/adr/0035): what an admin can store, what is refused, what is warned
// about, and what the audit log and the configuration export keep. Integration test: needs a
// PostgreSQL server (TEST_DATABASE_URL).
const baseUrl = process.env.TEST_DATABASE_URL;
const migrations = fileURLToPath(
  new URL('../../../../../../../packages/db/migrations', import.meta.url),
);

const ALL_EVENTS = ['im_click', 'phone_click', 'email_click', 'search'];
const empty: TrackingInput = {
  gtmContainerId: '',
  headCode: '',
  bodyCode: '',
  events: ALL_EVENTS,
  cspDomains: [],
};

describe.skipIf(!baseUrl)('tracking settings', { timeout: 30_000 }, () => {
  let pool: ReturnType<typeof createPool>;
  let db: Database;
  let actor: { id: string; ip: string | null };
  let active: Set<string>;

  const save = (input: Partial<TrackingInput>) =>
    saveTracking(db, registry, active as never, { ...empty, ...input }, actor);

  const invalid = async (input: Partial<TrackingInput>) => {
    const error = await save(input).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(InvalidInputError);
    return (error as InvalidInputError).fields;
  };

  const siteUpdates = async () =>
    (
      await db
        .select({ id: schema.webhookDeliveries.id })
        .from(schema.webhookDeliveries)
        .where(eq(schema.webhookDeliveries.event, 'site.updated'))
    ).length;

  const audits = async () =>
    (await listAudit(db, { limit: 50 })).filter((entry) => entry.action === 'tracking.update');

  beforeAll(async () => {
    pool = createPool(await freshTestDatabase(baseUrl!, 'tracking_settings'), 2);
    await runMigrations(pool, migrationSets(migrations, migrationSetNames()));
    db = createDatabase(pool);
    const { adminId } = await initializeInstance(
      db,
      configFromPreset({
        type: 'blog',
        name: 'Example Blog',
        contentLanguages: ['en'],
        primaryLanguage: 'en',
        adminLocale: 'en',
        frontendBaseUrl: 'https://www.example.com',
      }),
      {
        registry,
        source: 'wizard',
        admin: {
          email: 'owner@example.com',
          displayName: 'Owner',
          password: 'a long enough password',
          locale: 'en',
        },
      },
    );
    actor = { id: adminId!, ip: '203.0.113.7' };
    active = (await activeModules(db, registry)) as Set<string>;
    await saveWebhookSettings(
      db,
      { url: 'https://www.example.com/hook', allowPrivate: false },
      actor,
    );
    await rotateWebhookSecret(db, Buffer.alloc(32, 5), actor);
  });

  afterAll(async () => {
    await pool?.end();
  });

  it('starts empty, with every event of the active modules on', async () => {
    const tracking = await readTracking(db);
    expect(tracking).toEqual({
      gtmContainerId: '',
      headCode: '',
      bodyCode: '',
      disabledEvents: [],
      cspDomains: [],
    });
    expect(
      conversionEventSwitches(tracking, registry, active as never).map((e) => [
        e.key,
        e.module,
        e.enabled,
      ]),
    ).toEqual([
      ['im_click', 'site', true],
      ['phone_click', 'site', true],
      ['email_click', 'site', true],
      ['search', 'api', true],
    ]);
  });

  it('stores the settings, audits the change without the code and announces site.updated', async () => {
    const before = await siteUpdates();
    const headCode = '<script>\n  window.secretSnippet = "do not log";\n</script>\n';
    const { tracking, warnings } = await save({
      gtmContainerId: ' gtm-ab12cd3 ',
      headCode,
      bodyCode: '<!-- body -->',
      events: ['search', 'phone_click'],
      cspDomains: ['HTTPS://Px.Example.com', '*.example.org:8443', 'px.example.com'],
    });
    expect(warnings).toEqual([]);
    expect(tracking).toEqual({
      gtmContainerId: 'GTM-AB12CD3',
      headCode,
      bodyCode: '<!-- body -->',
      disabledEvents: ['email_click', 'im_click'],
      cspDomains: ['https://px.example.com', 'https://*.example.org:8443'],
    });
    expect(await readTracking(db)).toEqual(tracking);
    expect(await siteUpdates()).toBe(before + 1);

    const [entry] = await audits();
    expect(entry).toMatchObject({
      action: 'tracking.update',
      actorEmail: 'owner@example.com',
      targetType: 'settings',
      targetId: 'tracking',
      ip: '203.0.113.7',
      details: {
        changed: ['gtmContainerId', 'headCode', 'bodyCode', 'disabledEvents', 'cspDomains'],
        gtmContainerId: 'GTM-AB12CD3',
        cspDomains: ['https://px.example.com', 'https://*.example.org:8443'],
        disabledEvents: ['email_click', 'im_click'],
      },
    });
    expect(JSON.stringify(entry)).not.toContain('secretSnippet');
    expect(JSON.stringify(entry)).not.toContain('<!-- body -->');

    // Saving the same again changes nothing: no audit entry, no event.
    const count = (await audits()).length;
    await save({
      gtmContainerId: 'GTM-AB12CD3',
      headCode,
      bodyCode: '<!-- body -->',
      events: ['search', 'phone_click'],
      cspDomains: ['px.example.com', '*.example.org:8443'],
    });
    expect((await audits()).length).toBe(count);
    expect(await siteUpdates()).toBe(before + 1);

    // One field: the entry names only that one.
    await save({
      gtmContainerId: 'GTM-AB12CD3',
      headCode,
      bodyCode: '',
      events: ['search', 'phone_click'],
      cspDomains: ['px.example.com', '*.example.org:8443'],
    });
    expect((await audits())[0]!.details).toMatchObject({ changed: ['bodyCode'] });
    expect(await siteUpdates()).toBe(before + 2);
  });

  it('gives the frontend the events that are on and GTM’s host with the listed ones', async () => {
    expect(siteTracking(await readTracking(db), registry, active as never)).toMatchObject({
      gtmContainerId: 'GTM-AB12CD3',
      events: ['phone_click', 'search'],
      cspDomains: [
        'https://www.googletagmanager.com',
        'https://px.example.com',
        'https://*.example.org:8443',
      ],
    });
    // No container: nothing is added, and the ID is null rather than empty.
    await save({ cspDomains: ['www.googletagmanager.com', 'px.example.com'] });
    expect(siteTracking(await readTracking(db), registry, active as never)).toEqual({
      gtmContainerId: null,
      headCode: '',
      bodyCode: '',
      events: ALL_EVENTS,
      cspDomains: ['https://www.googletagmanager.com', 'https://px.example.com'],
    });
    // Listed and set: once.
    await save({ gtmContainerId: 'GTM-AB12CD3', cspDomains: ['www.googletagmanager.com'] });
    expect(siteTracking(await readTracking(db), registry, active as never).cspDomains).toEqual([
      'https://www.googletagmanager.com',
    ]);
  });

  it('keeps the switches of events whose module is off', async () => {
    await save({ events: ['im_click'] });
    expect((await readTracking(db)).disabledEvents).toEqual([
      'email_click',
      'phone_click',
      'search',
    ]);
    // A registry in which `api` (and its `search` event) is not active: the form lists three
    // events, and saving it leaves the switch of `search` alone.
    const withoutApi = new Set([...active].filter((id) => id !== 'api'));
    expect(
      conversionEventSwitches(await readTracking(db), registry, withoutApi as never).map(
        (e) => e.key,
      ),
    ).toEqual(['im_click', 'phone_click', 'email_click']);
    await saveTracking(
      db,
      registry,
      withoutApi as never,
      { ...empty, events: ['im_click', 'phone_click', 'email_click'] },
      actor,
    );
    expect((await readTracking(db)).disabledEvents).toEqual(['search']);
    // Unknown keys in the form are ignored: only listed events can be switched.
    await save({ events: [...ALL_EVENTS, 'made_up'] });
    expect((await readTracking(db)).disabledEvents).toEqual([]);
  });

  it('warns when custom code repeats the container ID, and saves all the same', async () => {
    const loader =
      "<script>(function(w,d,s,l,i){})(window,document,'script','dataLayer','gtm-ab12cd3');</script>";
    const first = await save({ gtmContainerId: 'GTM-AB12CD3', headCode: loader });
    expect(first.warnings).toEqual(['head_repeats_container']);
    expect((await readTracking(db)).headCode).toBe(loader);

    const both = await save({
      gtmContainerId: 'GTM-AB12CD3',
      headCode: loader,
      bodyCode:
        '<noscript><iframe src="https://www.googletagmanager.com/ns.html?id=GTM-AB12CD3"></iframe></noscript>',
    });
    expect(both.warnings).toEqual(['head_repeats_container', 'body_repeats_container']);

    // Another container in the code, or no container set: nothing to warn about.
    expect((await save({ gtmContainerId: 'GTM-ZZZZ999', headCode: loader })).warnings).toEqual([]);
    expect((await save({ headCode: loader })).warnings).toEqual([]);
  });

  it('refuses what cannot be stored and names the fields', async () => {
    await save({ gtmContainerId: 'GTM-AB12CD3', headCode: '<!-- kept -->' });
    const stored = await readTracking(db);
    const count = (await audits()).length;

    expect(await invalid({ gtmContainerId: 'UA-12345-6' })).toEqual(['gtmContainerId']);
    expect(await invalid({ gtmContainerId: 'GTM-AB' })).toEqual(['gtmContainerId']);
    expect(await invalid({ gtmContainerId: 'GTM-AB12CD3"><script>' })).toEqual(['gtmContainerId']);

    expect(await invalid({ headCode: 'x'.repeat(TRACKING_CODE_MAX_BYTES + 1) })).toEqual([
      'headCode',
    ]);
    // The limit counts bytes: 7,000 three-byte characters are over it.
    expect(await invalid({ bodyCode: '追'.repeat(7000) })).toEqual(['bodyCode']);
    expect(await invalid({ bodyCode: 'a\u0000b' })).toEqual(['bodyCode']);
    await save({ headCode: 'x'.repeat(TRACKING_CODE_MAX_BYTES), bodyCode: 'tab\tand\nbreaks\r\n' });
    await save({ gtmContainerId: 'GTM-AB12CD3', headCode: '<!-- kept -->' });

    for (const host of [
      '*',
      'https://*',
      'http://px.example.com',
      'px.example.com/path',
      "'unsafe-inline'",
      'data:',
      '203.0.113.9',
      'localhost',
      'a.*.example.com',
      'px.example.com:99999',
      'px.example.com; script-src *',
    ]) {
      expect(await invalid({ cspDomains: ['ok.example.com', host] }), host).toEqual([
        'cspDomains.1',
      ]);
    }
    expect(
      await invalid({ cspDomains: Array.from({ length: 51 }, (_, i) => `h${i}.example.com`) }),
    ).toEqual(['cspDomains']);
    await save({
      gtmContainerId: 'GTM-AB12CD3',
      headCode: '<!-- kept -->',
      cspDomains: Array.from({ length: 50 }, (_, i) => `h${i}.example.com`),
    });
    await save({ gtmContainerId: 'GTM-AB12CD3', headCode: '<!-- kept -->' });

    // Nothing of the refused input was stored or audited beyond the accepted saves.
    expect(await readTracking(db)).toEqual(stored);
    expect((await audits()).length).toBe(count + 4);
  });

  it('is part of the configuration export and comes back from it unchanged', async () => {
    const headCode = '<script>\n  var a = "x: y";\n  // “引号” & <b>\n</script>\n';
    await save({
      gtmContainerId: 'GTM-AB12CD3',
      headCode,
      bodyCode: '<noscript>#</noscript>',
      events: ['search'],
      cspDomains: ['*.example.org'],
    });
    const config = await exportInstanceConfig(db);
    expect(config.tracking).toEqual({
      gtmContainerId: 'GTM-AB12CD3',
      headCode,
      bodyCode: '<noscript>#</noscript>',
      disabledEvents: ['email_click', 'im_click', 'phone_click'],
      cspDomains: ['https://*.example.org'],
    });
    expect(parseConfigYaml(stringifyConfig(config))).toEqual(config);
  });
});
