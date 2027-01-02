// The job of a scheduled publication (docs/spec/README.md chapters 2 and 6; docs/adr/0021). A
// job on the `publish` queue wakes up at the scheduled time and runs the module's own publish
// function — publishPage / publishPost / publishItem, the one publish path (docs/adr/0020) — in the name of the
// account that scheduled it. Registered by the worker; it only ever sees the job, never a request.
// A job that is no longer the schedule's current one does nothing. A publication the module
// refuses (slug taken, content deleted, unconfirmed languages…) is recorded on the schedule and
// in the audit log, never skipped silently; unexpected errors are retried by the queue. One
// whose module is switched off at its time is recorded as well: nothing goes live, now or when the
// module comes back, until someone schedules it again or publishes it (docs/adr/0090).
import type { ModuleId } from '@bluepax/core';
import type { Database } from '@bluepax/db';
import { PUBLISH_RETRY_LIMIT } from '@bluepax/jobs';
import { audit } from './audit.ts';
import {
  failSchedule,
  findScheduleById,
  StaleSchedule,
  type ScheduleClaim,
} from './content/schedules.ts';
import { log } from './log.ts';
import { inactiveModules } from './module-switches.ts';
import { registry } from './modules.ts';
import { CatalogError } from './modules/catalog/errors.ts';
import { publishItem } from './modules/catalog/items.ts';
import { CATALOG_PUBLISH } from './modules/catalog/manifest.ts';
import { PageError } from './modules/pages/errors.ts';
import { PAGES_PUBLISH } from './modules/pages/manifest.ts';
import { publishPage } from './modules/pages/pages.ts';
import { PostError } from './modules/posts/errors.ts';
import { POSTS_PUBLISH } from './modules/posts/manifest.ts';
import { publishPost } from './modules/posts/posts.ts';
import { can, loadAuthUser } from './modules/users/auth.ts';

export type ScheduledOutcome = 'published' | 'failed' | 'stale';

/** The part of a pg-boss job the handler reads. */
export interface PublishJob {
  id: string;
  data: { scheduleId: string };
  retryCount: number;
}

/** How a kind of content is published on schedule. */
export interface ScheduledPublisher {
  /** Module of the content: it must be on, and names the audit entries (`<module>.schedule_fail`). */
  module: ModuleId;
  /** Permission the scheduling account must still hold. */
  permission: string;
  publish(
    db: Database,
    id: string,
    locale: string,
    actor: { id: string; ip: null },
    claim: ScheduleClaim,
    confirmShared: readonly string[],
  ): Promise<unknown>;
  /** A refusal of the module, with its code and details; undefined for other errors. */
  refusal(error: unknown): { code: string; details: Record<string, unknown> } | undefined;
}

export const PUBLISHERS: Readonly<Record<string, ScheduledPublisher>> = {
  page: {
    module: 'pages',
    permission: PAGES_PUBLISH,
    publish: (db, id, locale, actor, claim) =>
      publishPage(db, id, locale, actor, { schedule: claim }),
    refusal: (error) =>
      error instanceof PageError ? { code: error.code, details: { ...error.details } } : undefined,
  },
  post: {
    module: 'posts',
    permission: POSTS_PUBLISH,
    publish: (db, id, locale, actor, claim, confirmShared) =>
      publishPost(db, id, locale, actor, { confirmShared, schedule: claim }),
    refusal: (error) =>
      error instanceof PostError ? { code: error.code, details: { ...error.details } } : undefined,
  },
  catalog_item: {
    module: 'catalog',
    permission: CATALOG_PUBLISH,
    publish: (db, id, locale, actor, claim, confirmShared) =>
      publishItem(db, id, locale, actor, { confirmShared, schedule: claim }),
    refusal: (error) =>
      error instanceof CatalogError
        ? { code: error.code, details: { ...error.details } }
        : undefined,
  },
};

/** Records a refused publication on its schedule, if the job is still the current one. */
async function recordFailure(
  db: Database,
  claim: ScheduleClaim,
  module: string,
  error: { code: string; details?: Record<string, unknown> },
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const row = await failSchedule(tx, claim, error);
    if (!row) return false;
    await audit(tx, {
      // Nobody acted: the system ran the schedule (docs/adr/0021).
      action: `${module}.schedule_fail`,
      actorId: null,
      targetType: row.entityType,
      targetId: row.entityId,
      details: {
        locale: row.locale,
        at: row.publishAt.toISOString(),
        error: error.code,
        ...(error.details && Object.keys(error.details).length > 0 && { details: error.details }),
        scheduledBy: row.scheduledBy,
      },
    });
    return true;
  });
}

/**
 * Runs one scheduled publication. Returns what happened; throws (so the queue retries) only on
 * an unexpected error before the last attempt, which records the failure before it throws.
 */
export async function runScheduledPublication(
  db: Database,
  job: PublishJob,
  publishers: Readonly<Record<string, ScheduledPublisher>> = PUBLISHERS,
): Promise<ScheduledOutcome> {
  const row = await findScheduleById(db, job.data.scheduleId);
  if (!row || row.jobId !== job.id || row.status !== 'scheduled') {
    log('info', 'scheduled publication is stale, nothing to do', {
      job: job.id,
      schedule: job.data.scheduleId,
    });
    return 'stale';
  }
  const claim: ScheduleClaim = { id: row.id, jobId: job.id };
  const publisher = publishers[row.entityType];
  const fields = { job: job.id, schedule: row.id, type: row.entityType, id: row.entityId };
  if (!publisher) {
    await recordFailure(db, claim, row.entityType, {
      code: 'error',
      details: { type: row.entityType },
    });
    log('error', 'scheduled publication of an unknown kind of content', fields);
    return 'failed';
  }
  const fail = async (error: { code: string; details?: Record<string, unknown> }) => {
    const recorded = await recordFailure(db, claim, publisher.module, error);
    log(
      recorded ? 'warn' : 'info',
      recorded ? 'scheduled publication refused' : 'scheduled publication is stale, nothing to do',
      {
        ...fields,
        locale: row.locale,
        error: error.code,
      },
    );
    return recorded ? ('failed' as const) : ('stale' as const);
  };

  if ((await inactiveModules(db, registry)).has(publisher.module)) {
    return fail({ code: 'module_off', details: { module: publisher.module } });
  }

  // It runs in the name of whoever scheduled it, who must still be allowed to publish.
  const user = row.scheduledBy ? await loadAuthUser(db, row.scheduledBy) : null;
  if (!user || !can(user, publisher.permission)) return fail({ code: 'not_allowed' });

  try {
    await publisher.publish(
      db,
      row.entityId,
      row.locale,
      { id: user.id, ip: null },
      claim,
      row.confirmShared,
    );
  } catch (error) {
    if (error instanceof StaleSchedule) {
      log('info', 'scheduled publication is stale, nothing to do', fields);
      return 'stale';
    }
    const refusal = publisher.refusal(error);
    if (refusal) return fail(refusal);
    if (job.retryCount >= PUBLISH_RETRY_LIMIT) {
      await fail({
        code: 'error',
        details: { message: error instanceof Error ? error.message : String(error) },
      });
    }
    throw error;
  }
  log('info', 'scheduled publication done', { ...fields, locale: row.locale });
  return 'published';
}
