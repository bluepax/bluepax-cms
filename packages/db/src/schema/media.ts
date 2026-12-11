// Tables of the media module, see docs/spec/README.md chapters 4 and 5 and docs/adr/0008.
// A media item is one file in the library; every stored file (the original and each derived
// file) is a media object with one row per storage driver. Alt texts are a JSONB map keyed
// by BCP 47 code, like the site data (docs/adr/0007).
import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';
import { users } from './core.ts';

const timestamptz = (name: string) => timestamp(name, { withTimezone: true });

const timestamps = {
  createdAt: timestamptz('created_at').notNull().defaultNow(),
  updatedAt: timestamptz('updated_at').notNull().defaultNow(),
};

/** Folders of the media library; a folder can only be deleted when it is empty. */
export const mediaFolders = pgTable(
  'media_folders',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    parentId: uuid('parent_id').references((): AnyPgColumn => mediaFolders.id, {
      onDelete: 'restrict',
    }),
    name: text('name').notNull(),
    ...timestamps,
  },
  (t) => [
    // Names are unique among siblings, ignoring case; top-level folders count as siblings too.
    uniqueIndex('media_folders_name_unique').on(
      sql`coalesce(${t.parentId}, '00000000-0000-0000-0000-000000000000'::uuid)`,
      sql`lower(${t.name})`,
    ),
  ],
);

export const media = pgTable(
  'media',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    folderId: uuid('folder_id').references(() => mediaFolders.id, { onDelete: 'restrict' }),
    /** `image`, `video` or `document`. */
    kind: text('kind').notNull(),
    /** Display name, initially the uploaded file name. */
    name: text('name').notNull(),
    /** Detected from the content, never taken from the upload. */
    mimeType: text('mime_type').notNull(),
    size: bigint('size', { mode: 'number' }).notNull(),
    /** SHA-256 of the current file (hex); one media item per file content. */
    sha256: text('sha256').notNull(),
    /** Key of the original, `{yyyy}/{mm}/{hash}.{ext}` (chapter 5). */
    key: text('key').notNull(),
    /** Pixel size of images (after EXIF rotation); null for other kinds. */
    width: integer('width'),
    height: integer('height'),
    alt: jsonb('alt').$type<Record<string, string>>().notNull().default({}),
    uploadedBy: uuid('uploaded_by').references(() => users.id, { onDelete: 'set null' }),
    /** Last time the file was replaced; the media ID stays the same. */
    replacedAt: timestamptz('replaced_at'),
    /**
     * Derived files (docs/adr/0028): `ready` when every file the item needs exists (or it needs
     * none), `pending` while the worker has yet to make them, `failed` when it gave up.
     */
    derivedStatus: text('derived_status').notNull().default('ready'),
    /** Why the last processing failed: `invalid_file`, `missing_original` or `error`. */
    derivedError: text('derived_error'),
    /**
     * Goes up with every request to process the item; a job only records its outcome while the
     * version it started from is still current.
     */
    derivedVersion: integer('derived_version').notNull().default(0),
    /** When the request was handed to the job queue; null while it still has to be. */
    derivedQueuedAt: timestamptz('derived_queued_at'),
    /** When `derived_status` last changed. */
    derivedUpdatedAt: timestamptz('derived_updated_at').notNull().defaultNow(),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('media_sha256_unique').on(t.sha256),
    uniqueIndex('media_key_unique').on(t.key),
    index('media_folder_idx').on(t.folderId, t.createdAt.desc()),
    index('media_created_idx').on(t.createdAt.desc()),
    // The worker's hand-over looks for these.
    index('media_derived_unqueued_idx')
      .on(t.derivedUpdatedAt)
      .where(sql`${t.derivedStatus} = 'pending' and ${t.derivedQueuedAt} is null`),
    check('media_derived_status_check', sql`${t.derivedStatus} in ('pending', 'ready', 'failed')`),
  ],
);

/**
 * Every stored file of a media item on every driver (chapter 5): the original and the derived
 * files, with their sync state. The local copy is the primary one and is `synced` once written.
 */
export const mediaObjects = pgTable(
  'media_objects',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    mediaId: uuid('media_id')
      .notNull()
      .references(() => media.id, { onDelete: 'cascade' }),
    /** `original`, or a derived file such as `w960`, `og` or `apple-touch`. */
    variant: text('variant').notNull(),
    key: text('key').notNull(),
    /** Storage driver, e.g. `local` or `r2`. */
    driver: text('driver').notNull(),
    /** `pending`, `synced` or `failed`. */
    status: text('status').notNull(),
    contentType: text('content_type').notNull(),
    width: integer('width'),
    height: integer('height'),
    size: bigint('size', { mode: 'number' }).notNull(),
    sha256: text('sha256').notNull(),
    syncedAt: timestamptz('synced_at'),
    /** Mirror uploads tried so far (docs/adr/0029); local rows keep 0. */
    attempts: integer('attempts').notNull().default(0),
    /** Why the last mirror upload failed: the storage error code, or `missing_local`. */
    lastError: text('last_error'),
    /**
     * When a mirror row was handed to the `mirror` queue; null while it still has to be (or needs
     * nothing). Local rows keep null.
     */
    queuedAt: timestamptz('queued_at'),
    /**
     * `Cache-Control` the object carries on a driver that stores response headers (R2); the worker
     * rewrites it when the media cache lifetime changes. Null for local rows, whose source sets
     * the header per request.
     */
    cacheControl: text('cache_control'),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('media_objects_driver_key_unique').on(t.driver, t.key),
    index('media_objects_media_idx').on(t.mediaId),
    index('media_objects_status_idx').on(t.driver, t.status),
    check('media_objects_status_check', sql`${t.status} in ('pending', 'synced', 'failed')`),
  ],
);

/**
 * Objects to delete on a mirror (R2) after their media item was deleted or replaced (docs/adr/0029):
 * written in the same transaction as the change, so a deletion is not lost while R2 is down. The
 * worker deletes the object unless a media object with the same key was stored again meanwhile.
 */
export const mediaDeletions = pgTable(
  'media_deletions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Storage driver the object is on, e.g. `r2`. */
    driver: text('driver').notNull(),
    key: text('key').notNull(),
    /** `pending` or `failed`. */
    status: text('status').notNull().default('pending'),
    /** When it was handed to the `mirror` queue; null while it still has to be. */
    queuedAt: timestamptz('queued_at'),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('media_deletions_driver_key_unique').on(t.driver, t.key),
    index('media_deletions_status_idx').on(t.driver, t.status),
    check('media_deletions_status_check', sql`${t.status} in ('pending', 'failed')`),
  ],
);

/**
 * Where a media item is used. Modules write the usages of a record together with the record;
 * a used media item cannot be deleted, and the list shows where it is used (chapter 5). The
 * paths affected by `media.replaced` are computed from these rows.
 */
export const mediaUsages = pgTable(
  'media_usages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    mediaId: uuid('media_id')
      .notNull()
      .references(() => media.id, { onDelete: 'restrict' }),
    /** Module that owns the record, e.g. `site` or `pages`. */
    module: text('module').notNull(),
    /** Kind of record within the module, e.g. `settings` or `page`. */
    targetType: text('target_type').notNull(),
    targetId: text('target_id').notNull(),
    /** Field of the record, e.g. `logo` or `blocks.2.image`. */
    field: text('field').notNull(),
    /** Content language of the field; empty when the field is shared by all languages. */
    locale: text('locale').notNull().default(''),
    /**
     * What the file must provide: `default`, `og` (a 1200×630 JPG is derived) or
     * `site_icon` (favicon, Apple Touch and PWA icons are derived).
     */
    purpose: text('purpose').notNull().default('default'),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('media_usages_unique').on(
      t.mediaId,
      t.module,
      t.targetType,
      t.targetId,
      t.field,
      t.locale,
    ),
    index('media_usages_target_idx').on(t.module, t.targetType, t.targetId),
  ],
);

/** One problem a full verification found and could not repair (docs/adr/0030). */
export interface VerificationProblem {
  key: string;
  mediaId: string;
  /** `missing` or `corrupt` (size or SHA-256 differ); null when the local copy is fine. */
  local: 'missing' | 'corrupt' | null;
  /** `missing` or `mismatch` (size or `x-amz-meta-sha256` differ); null when R2's copy is fine. */
  r2: 'missing' | 'mismatch' | null;
}

/** What a finished full verification found and did (docs/adr/0030). */
export interface VerificationResult {
  /** Local objects compared. */
  checked: number;
  /** Fine on both sides. */
  ok: number;
  /** Handed back to the mirror to upload again (all keys). */
  reuploaded: string[];
  /** Copied back from R2 to local storage (all keys). */
  fetched: string[];
  /**
   * Bad on R2, but their R2 copy was pending or failed anyway: the mirror deals with them. The
   * first keys only.
   */
  notSynced: { count: number; keys: string[] };
  unrecoverable: VerificationProblem[];
  /** Objects on R2 the library does not know (not waiting for deletion either); the first keys. */
  orphans: { count: number; keys: string[] };
}

/**
 * Full verifications of local storage against R2 (docs/adr/0030): an admin starts one, the
 * worker's `verify` queue runs it. Only the latest few are kept.
 */
export const mediaVerifications = pgTable(
  'media_verifications',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** `queued`, `running`, `done` or `failed`. */
    status: text('status').notNull().default('queued'),
    requestedBy: uuid('requested_by').references(() => users.id, { onDelete: 'set null' }),
    /** `listing` (R2's keys) or `checking` (each local object) while running. */
    phase: text('phase'),
    /** Local objects to compare, once listed. */
    total: integer('total'),
    checked: integer('checked').notNull().default(0),
    result: jsonb('result').$type<VerificationResult>(),
    error: text('error'),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    startedAt: timestamptz('started_at'),
    finishedAt: timestamptz('finished_at'),
    /** Last progress; a run that makes none for a while is treated as interrupted. */
    updatedAt: timestamptz('updated_at').notNull().defaultNow(),
  },
  (t) => [
    index('media_verifications_created_idx').on(t.createdAt.desc()),
    check(
      'media_verifications_status_check',
      sql`${t.status} in ('queued', 'running', 'done', 'failed')`,
    ),
  ],
);
