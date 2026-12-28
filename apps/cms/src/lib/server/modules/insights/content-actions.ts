// What the SEO and GEO pages share for the content scan (docs/adr/0056): the report a panel
// shows and the action behind "scan again". Both pages show results of the same scan.
import { fail, type RequestEvent } from '@sveltejs/kit';
import type { ModuleId } from '@bluepax/core';
import type { InsightsRange, InstanceConfig } from '@bluepax/presets';
import { visibleKinds } from '../../dashboard.ts';
import { requirePermission } from '../../guard.ts';
import { clientIp } from '../../http.ts';
import { activeModules, instanceSettings } from '../../instance.ts';
import { registry } from '../../modules.ts';
import { getDatabase, getJobs } from '../../runtime.ts';
import {
  contentReport,
  requestContentScan,
  ScanRunningError,
  type ContentPanel,
  type ContentReport,
} from './content-scans.ts';
import { INSIGHTS_VIEW } from './settings.ts';

/** Reloaded while a scan runs (`invalidate`). */
export const CONTENT_SCAN_DEPENDENCY = 'app:insights-content';

export async function panelReport(
  event: Pick<RequestEvent, 'locals'>,
  panel: ContentPanel,
  days: InsightsRange,
  /** What the page read already, so it is not read twice. */
  known?: { settings: Pick<InstanceConfig, 'site' | 'languages'>; active: ReadonlySet<ModuleId> },
): Promise<ContentReport> {
  const user = requirePermission(event.locals, INSIGHTS_VIEW);
  const db = getDatabase();
  const settings = known?.settings ?? (await instanceSettings(db));
  const active = known?.active ?? (await activeModules(db, registry));
  return contentReport({
    db,
    panel,
    active,
    editable: visibleKinds(user, active),
    timeZone: settings.site.timezone,
    languages: settings.languages.content,
    days,
  });
}

/** "Scan again": whoever may view the dashboards; one scan at a time. */
export async function scanAction(event: RequestEvent) {
  const user = requirePermission(event.locals, INSIGHTS_VIEW);
  try {
    await requestContentScan(getDatabase(), getJobs(), { id: user.id, ip: clientIp(event) });
    return { scan: 'started' as const };
  } catch (error) {
    if (!(error instanceof ScanRunningError)) throw error;
    return fail(409, { scan: 'running' as const });
  }
}
