// The distribution origin of media (docs/spec/README.md chapter 10, "分发源"; docs/adr/0030): the
// APIs point media URLs at the CMS (`local`) or at R2's public domain (`r2`). The local copy stays
// the primary one either way; with R2 as the origin each file whose R2 copy is not synced yet
// (and every SVG) still points at the CMS.
import { allQueries, type Database, type Executor } from '@bluepax/db';
import type { MediaOrigin, StorageConfig } from '@bluepax/presets';
import { sql } from 'drizzle-orm';
import { MediaError } from './errors.ts';
import type { Actor } from './library.ts';
import { mirrorState, type MirrorState } from './mirror.ts';
import { R2_SETTINGS_KEY, r2PublicBaseUrl } from './r2.ts';
import { readStorageConfig, writeMediaOrigin } from './storage.ts';

/** Where the APIs point media URLs; read once per request. */
export interface MediaDistribution {
  origin: MediaOrigin;
  /** R2's public domain while it is the origin, without a trailing slash; null otherwise. */
  r2BaseUrl: string | null;
}

export const LOCAL_DISTRIBUTION: MediaDistribution = { origin: 'local', r2BaseUrl: null };

/**
 * The origin the APIs use now. R2 only counts while mirroring is on and its settings exist (the
 * configuration cannot say otherwise, but a hand-edited database could); a paused mirror still
 * serves the files it synced (docs/adr/0030). Pass the storage configuration when it is at hand.
 */
export async function mediaDistribution(
  db: Executor,
  storage?: StorageConfig,
): Promise<MediaDistribution> {
  const config = storage ?? (await readStorageConfig(db));
  if (config.origin !== 'r2' || config.mode !== 'mirror') return LOCAL_DISTRIBUTION;
  const base = await r2PublicBaseUrl(db);
  return base ? { origin: 'r2', r2BaseUrl: base } : LOCAL_DISTRIBUTION;
}

/** Why R2 cannot become the origin now, or null when it can. */
export type OriginBlock = 'mirror_off' | 'paused' | 'backfilling';

export function originBlock(state: MirrorState): OriginBlock | null {
  if (!state.enabled) return 'mirror_off';
  if (state.paused) return 'paused';
  if (!state.backfillCompletedAt) return 'backfilling';
  return null;
}

export interface OriginView {
  origin: MediaOrigin;
  /** What keeps R2 from becoming the origin; null when it can (or already is). */
  blocked: OriginBlock | null;
}

export async function originView(db: Executor, state?: MirrorState): Promise<OriginView> {
  const [config, mirror] = await allQueries(db, [
    () => readStorageConfig(db),
    () => (state ? Promise.resolve(state) : mirrorState(db)),
  ]);
  return {
    origin: config.origin,
    blocked: config.origin === 'r2' ? null : originBlock(mirror),
  };
}

const BLOCK_ERRORS = {
  mirror_off: 'origin_mirror_off',
  paused: 'origin_paused',
  backfilling: 'origin_backfilling',
} as const;

/**
 * Switches the distribution origin. R2 needs the mirror on, not paused, and its backfill done;
 * failed or pending files do not stop it (they fall back to local). Going back to local is always
 * possible. Returns whether anything changed; a change is audited and announced with
 * `media.origin_changed`.
 */
export async function setMediaOrigin(
  db: Database,
  to: MediaOrigin,
  actor: Actor,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    // The R2 settings' lock: the mirror cannot be switched on or off, nor its settings change,
    // while this runs.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${R2_SETTINGS_KEY}))`);
    if ((await readStorageConfig(tx)).origin === to) return false;
    if (to === 'r2') {
      const block = originBlock(await mirrorState(tx));
      if (block) throw new MediaError(BLOCK_ERRORS[block]);
    }
    return writeMediaOrigin(tx, to, actor);
  });
}
