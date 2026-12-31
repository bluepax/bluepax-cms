import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { migrationSets, pendingMigrations, runMigrations } from './migrate.ts';
import { freshTestDatabase } from './testing.ts';

// Integration test: needs a PostgreSQL server; TEST_DATABASE_URL names a database it may create others next to.
const baseUrl = process.env.TEST_DATABASE_URL;
const root = fileURLToPath(new URL('../migrations', import.meta.url));

describe.skipIf(!baseUrl)('runMigrations', { timeout: 30_000 }, () => {
  let url: string;
  const pools: pg.Pool[] = [];
  const pool = (): pg.Pool => {
    const p = new pg.Pool({ connectionString: url, max: 2 });
    pools.push(p);
    return p;
  };

  beforeAll(async () => {
    url = await freshTestDatabase(baseUrl!, 'migrate');
  });

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
  });

  it('only builds sets that have a journal and always starts with core', () => {
    // `tracking` keeps its settings in the instance configuration and has no migrations; `pages` has.
    expect(migrationSets(root, ['tracking', 'core']).map((s) => s.name)).toEqual(['core']);
    expect(migrationSets(root, ['pages', 'core']).map((s) => s.name)).toEqual(['core', 'pages']);
  });

  it('applies pending migrations once, even when two processes start together', async () => {
    const sets = migrationSets(root, []);
    const beforeMigrate = vi.fn(async () => {});

    const [a, b] = await Promise.all([
      runMigrations(pool(), sets, { beforeMigrate }),
      runMigrations(pool(), sets, { beforeMigrate }),
    ]);

    const applied = [a, b].filter((r) => r.length > 0);
    expect(applied).toHaveLength(1);
    expect(applied[0]).toEqual([{ name: 'core', count: 14 }]);
    expect(beforeMigrate).toHaveBeenCalledTimes(1);
    // Nothing was applied before: a new database needs no backup.
    expect(beforeMigrate).toHaveBeenCalledWith([{ name: 'core', count: 14 }], { fresh: true });

    const p = pool();
    expect(await pendingMigrations(p, sets)).toEqual([{ name: 'core', count: 0 }]);
    const tables = await p.query<{ tablename: string }>(
      "select tablename from pg_tables where schemaname = 'public' order by tablename",
    );
    expect(tables.rows.map((r) => r.tablename)).toEqual([
      'audit_log',
      'backup_runs',
      'drafts',
      'instance_modules',
      'notification_log',
      'offline_addresses',
      'password_resets',
      'publish_schedules',
      'revisions',
      'role_permissions',
      'roles',
      'sessions',
      'settings',
      'users',
    ]);
  });

  it('tells the backup that a database with applied migrations is not fresh', async () => {
    // `media` comes right after `core` and only depends on it.
    const beforeMigrate = vi.fn(async () => {});
    const applied = await runMigrations(pool(), migrationSets(root, ['media']), { beforeMigrate });
    expect(applied.map((p) => p.name)).toEqual(['media']);
    expect(beforeMigrate).toHaveBeenCalledWith(applied, { fresh: false });
  });

  it('stops before migrating when the backup fails', async () => {
    const sets = migrationSets(root, ['media', 'pages']);
    const beforeMigrate = vi.fn(async () => {
      throw new Error('disk full');
    });
    const before = await pendingMigrations(pool(), sets);
    expect(before.find((p) => p.name === 'pages')?.count).toBeGreaterThan(0);
    await expect(runMigrations(pool(), sets, { beforeMigrate })).rejects.toThrow('disk full');
    expect(await pendingMigrations(pool(), sets)).toEqual(before);
  });

  it('does nothing when the database is up to date', async () => {
    const beforeMigrate = vi.fn(async () => {});
    expect(await runMigrations(pool(), migrationSets(root, []), { beforeMigrate })).toEqual([]);
    expect(beforeMigrate).not.toHaveBeenCalled();
  });

  it('runs afterMigrate inside the lock after the migrations, also when none was pending', async () => {
    const p = pool();
    const order: string[] = [];
    const lockHeld = async () => {
      // Another session cannot take the lock while runMigrations holds it.
      const r = await p.query<{ ok: boolean }>(
        "select pg_try_advisory_lock(x'626c7565706178'::bigint) as ok",
      );
      if (r.rows[0]?.ok) {
        await p.query("select pg_advisory_unlock(x'626c7565706178'::bigint)");
      }
      return !r.rows[0]?.ok;
    };
    const sets = migrationSets(root, ['media', 'pages']);
    await runMigrations(p, sets, {
      beforeMigrate: async () => {
        order.push('before');
      },
      afterMigrate: async () => {
        order.push(`after:${(await pendingMigrations(p, sets)).every((s) => s.count === 0)}`);
        order.push(`locked:${await lockHeld()}`);
      },
    });
    await runMigrations(p, sets, {
      afterMigrate: async () => {
        order.push('after-again');
      },
    });
    expect(order).toEqual(['before', 'after:true', 'locked:true', 'after-again']);
  });

  it('releases the lock when afterMigrate fails', async () => {
    const sets = migrationSets(root, []);
    await expect(
      runMigrations(pool(), sets, {
        afterMigrate: async () => {
          throw new Error('queue schema failed');
        },
      }),
    ).rejects.toThrow('queue schema failed');
    expect(await runMigrations(pool(), sets)).toEqual([]);
  });
});
