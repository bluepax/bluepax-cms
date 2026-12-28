// The data sources of the dashboards and their place in the system status (docs/spec/README.md
// chapter 19, "健康检查": 数据源同步; docs/adr/0055). A data source is something a worker reads
// on a schedule and stores locally (Google Search Console, GA4, the monitoring engines); the
// pages only ever read the local copy, so a source that is down costs freshness, never a page.
// This file is the frame: each source registers one entry in `DATA_SOURCES` when its feature
// is built, and the check below judges all of them by the same rules. Search Console is the
// first one (docs/adr/0058), GA4 the second (docs/adr/0059), citation monitoring the third
// (docs/adr/0060).
import type { DataSourcesCheck, DataSourceStatus } from '@bluepax/cms-client/manage';
import type { Database } from '@bluepax/db';
import type { Jobs } from '@bluepax/jobs';
import { ga4Property, ga4Source, sendGa4Sync } from './ga4.ts';
import { citationsSource } from './geo-run.ts';
import { gscProperty, gscSource, sendGscSync } from './gsc.ts';

/** How a configured data source is doing, as its own tables tell. */
export interface DataSourceState {
  /** When it was set up or last changed: a source that never synced is late counted from here. */
  configuredAt: Date;
  /** When the latest sync that worked finished. */
  lastSuccessAt: Date | null;
  /** When the latest attempt ended, whatever came of it. */
  lastAttemptAt: Date | null;
  /** The error code of the latest attempt when it failed; null when it worked or none ran. */
  error: string | null;
  /** Overrides the source's `lateAfterMs` when its interval is a setting. */
  lateAfterMs?: number;
}

export interface DataSource {
  /** Stable key, also in the Management API: `gsc`, `ga4`, … */
  key: string;
  /**
   * Without a success for this long the source is late. Give a daily source two days and a
   * bit, so one missed run does not warn.
   */
  lateAfterMs: number;
  /** Its state, or null while it is not configured (it is then left out of the check). */
  state(db: Database): Promise<DataSourceState | null>;
}

/** Every data source this version knows, in the order the status lists them. */
export const DATA_SOURCES: DataSource[] = [gscSource, ga4Source, citationsSource];

function judge(source: DataSource, state: DataSourceState, now: Date): DataSourceStatus {
  const reasons: DataSourceStatus['reasons'] = [];
  if (state.error !== null) reasons.push('sync_failed');
  const since = state.lastSuccessAt ?? state.configuredAt;
  if (now.getTime() - since.getTime() > (state.lateAfterMs ?? source.lateAfterMs))
    reasons.push('sync_late');
  return {
    key: source.key,
    // Never `fail`: the dashboards keep showing what they have (chapter 14).
    status: reasons.length > 0 ? 'warn' : 'ok',
    reasons,
    lastSuccessAt: state.lastSuccessAt?.toISOString() ?? null,
    lastAttemptAt: state.lastAttemptAt?.toISOString() ?? null,
    error: state.error,
  };
}

/**
 * The "数据源同步" check: `ok` with `not_configured` while no source is set up (not setting one
 * up is a choice, not a fault), `warn` when a configured source failed its latest sync or has
 * had no success for too long. Only asked while the insights module is active.
 */
export async function dataSourcesCheck(
  db: Database,
  now: Date,
  sources: readonly DataSource[] = DATA_SOURCES,
): Promise<DataSourcesCheck> {
  const states = await Promise.all(
    sources.map(async (source) => ({ source, state: await source.state(db) })),
  );
  const configured = states.flatMap(({ source, state }) =>
    state === null ? [] : [judge(source, state, now)],
  );
  if (configured.length === 0) return { status: 'ok', reasons: ['not_configured'], sources: [] };
  const reasons = (['sync_failed', 'sync_late'] as const).filter((reason) =>
    configured.some((source) => source.reasons.includes(reason)),
  );
  return { status: reasons.length > 0 ? 'warn' : 'ok', reasons, sources: configured };
}

/**
 * After the insights module was switched on again (docs/adr/0062): the sources that are set
 * up sync right away instead of at their next daily time, and catch up on the days the module
 * was off. Citation monitoring is not started here: it costs money and keeps its own rhythm.
 */
export async function syncAfterSwitchingOn(
  db: Database,
  jobs: Pick<Jobs, 'send'>,
): Promise<{ gsc: boolean; ga4: boolean }> {
  const gsc = (await gscProperty(db)) !== null && (await sendGscSync(db, jobs));
  const ga4 = (await ga4Property(db)) !== null && (await sendGa4Sync(db, jobs));
  return { gsc, ga4 };
}
