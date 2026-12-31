// Core tables shared by all modules, see docs/spec/README.md chapter 24.
// Times are always stored as timestamptz (UTC).
import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

const timestamptz = (name: string) => timestamp(name, { withTimezone: true });

const timestamps = {
  createdAt: timestamptz('created_at').notNull().defaultNow(),
  updatedAt: timestamptz('updated_at').notNull().defaultNow(),
};

/** Instance settings, one row per key. */
export const settings = pgTable('settings', {
  key: text('key').primaryKey(),
  value: jsonb('value').notNull(),
  updatedAt: timestamptz('updated_at').notNull().defaultNow(),
});

/** Switch state of the optional modules. Core modules are always on and have no row. */
export const instanceModules = pgTable('instance_modules', {
  moduleId: text('module_id').primaryKey(),
  enabled: boolean('enabled').notNull(),
  /**
   * When the built-in editor role got the module's content permissions: once, the first time
   * the module is on with its code in place (docs/adr/0035). Later switches leave roles alone.
   */
  editorGrantedAt: timestamptz('editor_granted_at'),
  /**
   * When the module's blocks were offered to the available blocks: once, the first time the
   * module is on with its code in place (docs/adr/0040). After that the list is the admin's.
   */
  blocksOfferedAt: timestamptz('blocks_offered_at'),
  updatedAt: timestamptz('updated_at').notNull().defaultNow(),
});

/**
 * A role is a set of permission points (chapter 4, "角色"). The system role `admin` holds
 * every permission implicitly, including those of modules added later.
 */
export const roles = pgTable('roles', {
  id: uuid('id').primaryKey().defaultRandom(),
  key: text('key').notNull().unique(),
  name: text('name').notNull(),
  /** Default roles (admin, editor) cannot be deleted. */
  system: boolean('system').notNull().default(false),
  ...timestamps,
});

export const rolePermissions = pgTable(
  'role_permissions',
  {
    roleId: uuid('role_id')
      .notNull()
      .references(() => roles.id, { onDelete: 'cascade' }),
    permission: text('permission').notNull(),
  },
  (t) => [primaryKey({ columns: [t.roleId, t.permission] })],
);

/** Admin accounts. Accounts are only created by admins; there is no sign-up. */
export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    email: text('email').notNull(),
    displayName: text('display_name').notNull(),
    /** Argon2id hash. */
    passwordHash: text('password_hash').notNull(),
    passwordChangedAt: timestamptz('password_changed_at').notNull().defaultNow(),
    roleId: uuid('role_id')
      .notNull()
      .references(() => roles.id),
    /** Admin UI language: `zh` or `en`. */
    locale: text('locale').notNull().default('en'),
    /**
     * IANA time zone the admin shows times in; null means automatic: the zone the account's
     * browser reports (docs/adr/0084). Stored times are UTC whatever this says.
     */
    timeZone: text('time_zone'),
    disabledAt: timestamptz('disabled_at'),
    /** Failed logins in the current window, see `failedLoginAt`. */
    failedLoginCount: integer('failed_login_count').notNull().default(0),
    failedLoginAt: timestamptz('failed_login_at'),
    lockedUntil: timestamptz('locked_until'),
    /** TOTP secret, encrypted with ENCRYPTION_KEY. */
    totpSecret: text('totp_secret'),
    totpEnabledAt: timestamptz('totp_enabled_at'),
    /** Last accepted TOTP time step, so a code cannot be used twice. */
    totpLastStep: bigint('totp_last_step', { mode: 'number' }),
    lastLoginAt: timestamptz('last_login_at'),
    ...timestamps,
  },
  (t) => [uniqueIndex('users_email_lower_unique').on(sql`lower(${t.email})`)],
);

/** Sessions are stored in the database; the cookie holds a random token, the row its hash. */
export const sessions = pgTable(
  'sessions',
  {
    /** SHA-256 of the session token, hex. */
    id: text('id').primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    lastSeenAt: timestamptz('last_seen_at').notNull().defaultNow(),
    expiresAt: timestamptz('expires_at').notNull(),
    ip: text('ip'),
    userAgent: text('user_agent'),
  },
  (t) => [index('sessions_user_idx').on(t.userId), index('sessions_expires_idx').on(t.expiresAt)],
);

/** Audit log (chapter 22): logins, permissions, settings, publishing, deletions, tokens, storage. */
export const auditLog = pgTable(
  'audit_log',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    at: timestamptz('at').notNull().defaultNow(),
    actorId: uuid('actor_id').references(() => users.id, { onDelete: 'set null' }),
    /** `<area>.<event>`, for example `auth.login` or `users.create`. */
    action: text('action').notNull(),
    targetType: text('target_type'),
    targetId: text('target_id'),
    details: jsonb('details').notNull().default({}),
    ip: text('ip'),
  },
  (t) => [index('audit_log_at_idx').on(t.at.desc()), index('audit_log_actor_idx').on(t.actorId)],
);

/**
 * One attempt at a full database backup (chapter 23, "备份与可观测"): the daily backup, one an
 * admin started, or the backup taken before migrations. The files themselves live in the
 * backups folder; this table keeps the results, failures included, for the admin and the
 * system status (docs/adr/0019).
 */
export const backupRuns = pgTable(
  'backup_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /**
     * `daily`, `manual` or `pre-migrate`, or `offsite` for a sync of the daily backups to the
     * off-site bucket (docs/adr/0032).
     */
    kind: text('kind').notNull(),
    /** `running`, `succeeded` or `failed`. */
    status: text('status').notNull(),
    /** File name in the backups folder, once known. */
    file: text('file'),
    bytes: bigint('bytes', { mode: 'number' }),
    error: text('error'),
    /** pg-boss job and its retry count; null for the backup before migrations. */
    jobId: text('job_id'),
    attempt: integer('attempt').notNull().default(0),
    /** Older daily backups this run removed under the retention rules. */
    removed: jsonb('removed').$type<string[]>().notNull().default([]),
    /** What an off-site sync did and found (docs/adr/0032); null for backups. */
    details: jsonb('details').$type<Record<string, unknown>>(),
    startedAt: timestamptz('started_at').notNull().defaultNow(),
    finishedAt: timestamptz('finished_at'),
  },
  (t) => [index('backup_runs_started_idx').on(t.startedAt.desc())],
);

/** Review state of a working copy: being edited, or submitted for review. */
export const DRAFT_STATUSES = ['draft', 'in_review'] as const;
export type DraftStatus = (typeof DRAFT_STATUSES)[number];

/**
 * Working copies (chapter 6, "工作副本与版本"; docs/adr/0020): unpublished changes of content
 * whose live version must not change before it is published. One row per part of an item: a
 * language (`locale`), or the fields shared by all languages (`locale` empty). Shared by every
 * module with publishable content, so there is no foreign key; modules delete their rows when
 * they delete a language version or an item.
 */
export const drafts = pgTable(
  'drafts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Kind of content, e.g. `page` or `post`. */
    entityType: text('entity_type').notNull(),
    entityId: uuid('entity_id').notNull(),
    /** Content language of the part; empty for the shared fields. */
    locale: text('locale').notNull(),
    /** The edited content of the part, in the module's own shape (e.g. PageContent). */
    content: jsonb('content').notNull(),
    status: text('status').$type<DraftStatus>().notNull().default('draft'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    updatedBy: uuid('updated_by').references(() => users.id, { onDelete: 'set null' }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('drafts_entity_locale_unique').on(t.entityType, t.entityId, t.locale),
    // Copies in review, for the dashboard (docs/adr/0050): few among many copies.
    index('drafts_in_review_idx')
      .on(t.entityType, t.updatedAt.desc())
      .where(sql`${t.status} = 'in_review'`),
    check('drafts_status_check', sql`${t.status} in ('draft', 'in_review')`),
  ],
);

/**
 * Version snapshots (chapter 6; docs/adr/0020): what went live at each publication of a
 * language — its own fields and the shared ones. The latest 50 per item and language are kept
 * (chapter 25, "版本历史").
 */
export const revisions = pgTable(
  'revisions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    entityType: text('entity_type').notNull(),
    entityId: uuid('entity_id').notNull(),
    locale: text('locale').notNull(),
    /** `{ content, shared }` in the module's own shape. */
    snapshot: jsonb('snapshot').notNull(),
    publishedBy: uuid('published_by').references(() => users.id, { onDelete: 'set null' }),
    publishedAt: timestamptz('published_at').notNull().defaultNow(),
  },
  (t) => [
    index('revisions_entity_idx').on(t.entityType, t.entityId, t.locale, t.publishedAt.desc()),
    // The latest publications of the whole site, for the dashboard (docs/adr/0050).
    index('revisions_published_idx').on(t.publishedAt.desc(), t.id.desc()),
  ],
);

/**
 * The address a language of publishable content had when it was taken offline (chapter 16;
 * docs/adr/0041). Its parts may change until the language is published again or deleted — the
 * slug, the route template, for catalog items the category and the type key too — so the whole
 * path is kept: that is where the 301 or the 410 starts. Written by unpublishing, removed by
 * publishing and with the content; for an `author`, by switching the public page off and on
 * (docs/adr/0042). Like `drafts`, shared by every module with publishable
 * content and without a foreign key to the content tables.
 */
export const offlineAddresses = pgTable(
  'offline_addresses',
  {
    /** Kind of content: `page`, `post`, `catalog_item` or `author`. */
    entityType: text('entity_type').notNull(),
    entityId: uuid('entity_id').notNull(),
    locale: text('locale').notNull(),
    path: text('path').notNull(),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.entityType, t.entityId, t.locale] })],
);

/** State of a scheduled publication: waiting for its time, or refused when it came. */
export const SCHEDULE_STATUSES = ['scheduled', 'failed'] as const;
export type ScheduleStatus = (typeof SCHEDULE_STATUSES)[number];

/**
 * Scheduled publications (chapter 6, "定时发布"; docs/adr/0021): at most one per item and
 * language. A pg-boss job on the `publish` queue wakes up at `publish_at`; the row says which
 * job is current, so a job left over from a reschedule or a cancellation does nothing. The row
 * goes away once the publication ran; a refused one stays `failed` with the reason until it is
 * rescheduled or cancelled. Like `drafts`, shared by every module with publishable content and
 * without a foreign key to the content tables.
 */
export const publishSchedules = pgTable(
  'publish_schedules',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Kind of content, e.g. `page` or `post`. */
    entityType: text('entity_type').notNull(),
    entityId: uuid('entity_id').notNull(),
    locale: text('locale').notNull(),
    publishAt: timestamptz('publish_at').notNull(),
    status: text('status').$type<ScheduleStatus>().notNull().default('scheduled'),
    /** The pg-boss job that publishes; jobs with another ID are stale. */
    jobId: uuid('job_id').notNull(),
    /** Posts: the other published languages the shared changes were confirmed for. */
    confirmShared: jsonb('confirm_shared').$type<string[]>().notNull().default([]),
    /** Who scheduled (or last rescheduled) it; the publication runs in their name. */
    scheduledBy: uuid('scheduled_by').references(() => users.id, { onDelete: 'set null' }),
    /** Why the publication was refused: an error code of the module, `not_allowed` or `error`. */
    error: text('error'),
    errorDetails: jsonb('error_details').$type<Record<string, unknown>>(),
    failedAt: timestamptz('failed_at'),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('publish_schedules_entity_locale_unique').on(t.entityType, t.entityId, t.locale),
    index('publish_schedules_publish_at_idx').on(t.publishAt),
    check('publish_schedules_status_check', sql`${t.status} in ('scheduled', 'failed')`),
  ],
);

/**
 * Password resets by mail (chapter 12, "账号"; docs/adr/0043): one row per link that was asked
 * for. A link works while it is neither used, replaced nor expired; the table keeps only the
 * hash of its token. Rows of the last hour also count towards the limit per account.
 */
export const passwordResets = pgTable(
  'password_resets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** SHA-256 of the token in the link, hex. */
    tokenHash: text('token_hash').notNull().unique(),
    expiresAt: timestamptz('expires_at').notNull(),
    usedAt: timestamptz('used_at'),
    /** A newer link, another change of the password or switching the account off ended it. */
    invalidatedAt: timestamptz('invalidated_at'),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
  },
  (t) => [index('password_resets_user_idx').on(t.userId, t.createdAt.desc())],
);

export const MAIL_STATUSES = ['pending', 'sent', 'failed'] as const;
export type MailStatus = (typeof MAIL_STATUSES)[number];

/**
 * Mail notifications (chapter 12, "邮件发送"; docs/adr/0043): the outbox and the log in one table,
 * one row per recipient. A row is written in the transaction of the change it tells of; the
 * worker hands it to the `mail` queue (the job ID is the row ID) and writes the mail when it
 * sends it. The row holds what is needed to write it — never its text, a reset link or any
 * other secret. Kept 90 days.
 */
export const notificationLog = pgTable(
  'notification_log',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Kind of mail, e.g. `password_reset`; see `MailParams` in the CMS. */
    kind: text('kind').notNull(),
    recipient: text('recipient').notNull(),
    /** Language of the mail: `zh` or `en`. */
    locale: text('locale').notNull(),
    /** What the kind needs to write the mail, e.g. record IDs; nothing secret. */
    params: jsonb('params').$type<Record<string, unknown>>().notNull().default({}),
    status: text('status').$type<MailStatus>().notNull().default('pending'),
    attemptCount: integer('attempt_count').notNull().default(0),
    /** Error code of the latest attempt, if it failed. */
    error: text('error'),
    /** What the mail server or the connection said about it, shortened and without secrets. */
    errorDetail: text('error_detail'),
    /** When the worker handed it to the queue. */
    queuedAt: timestamptz('queued_at'),
    /** Set while an attempt is running, so no two run at once. */
    claimedAt: timestamptz('claimed_at'),
    lastAttemptAt: timestamptz('last_attempt_at'),
    sentAt: timestamptz('sent_at'),
    failedAt: timestamptz('failed_at'),
    /** A manual resend: the first mail it repeats, also for the resend of a resend. */
    resendOf: uuid('resend_of'),
    /** The admin who sent the test mail or resent it; null for mails of changes. */
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
  },
  (t) => [
    index('notification_log_created_idx').on(t.createdAt.desc()),
    index('notification_log_status_idx').on(t.status, t.createdAt.desc()),
    // The worker's hand-over looks for these.
    index('notification_log_unqueued_idx')
      .on(t.createdAt)
      .where(sql`${t.status} = 'pending' and ${t.queuedAt} is null`),
    check('notification_log_status_check', sql`${t.status} in ('pending', 'sent', 'failed')`),
  ],
);
