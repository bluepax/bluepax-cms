// The deliveries on "接入与 API" (chapter 18, docs/adr/0022): the list opens with the failed ones,
// `?deliveries=all` has every one. Needs PostgreSQL.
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
import { configFromPreset } from '@bluepax/presets';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { initializeInstance } from '#lib/server/instance.ts';
import { migrationSetNames, registry } from '#lib/server/modules.ts';
import { API_MANAGE } from '#lib/server/modules/api/manifest.ts';
import { testUser } from '#lib/server/testing.ts';
import { load } from './+page.server.ts';

const baseUrl = process.env.TEST_DATABASE_URL;
const migrations = fileURLToPath(
  new URL('../../../../../../packages/db/migrations', import.meta.url),
);

const runtime = vi.hoisted(() => ({ db: null as unknown }));
vi.mock('#lib/server/runtime.ts', () => ({
  getDatabase: () => runtime.db,
  encryptionKey: () => Buffer.alloc(32, 5),
}));

async function shown(search: string) {
  const data = (await load({
    url: new URL(`http://cms.test/integration${search}`),
    locals: { user: testUser('admin', [API_MANAGE]), sessionId: null },
  } as never)) as { failedOnly: boolean; deliveries: { state: string }[] };
  return { failedOnly: data.failedOnly, states: data.deliveries.map((d) => d.state).sort() };
}

describe.skipIf(!baseUrl)('the deliveries on the integration page', { timeout: 30_000 }, () => {
  let pool: ReturnType<typeof createPool>;
  let db: Database;

  beforeAll(async () => {
    pool = createPool(await freshTestDatabase(baseUrl!, 'deliveries'), 4);
    await runMigrations(pool, migrationSets(migrations, migrationSetNames()));
    db = createDatabase(pool);
    runtime.db = db;
    await initializeInstance(
      db,
      configFromPreset({
        type: 'blog',
        name: 'Acme',
        contentLanguages: ['en'],
        primaryLanguage: 'en',
        adminLocale: 'en',
        frontendBaseUrl: 'https://www.acme.example',
      }),
      { registry, source: 'config-file' },
    );
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
  });

  it('opens with the failed ones and shows every one when asked', async () => {
    await db.insert(schema.webhookDeliveries).values(
      (['pending', 'delivered', 'failed'] as const).map((status) => ({
        event: 'webhook.test',
        payload: {},
        status,
      })),
    );
    const failed = { failedOnly: true, states: ['failed'] };
    expect(await shown('')).toEqual(failed);
    expect(await shown('?deliveries=failed')).toEqual(failed);
    expect(await shown('?deliveries=all')).toEqual({
      failedOnly: false,
      states: ['delivered', 'failed', 'pending'],
    });
  });
});
