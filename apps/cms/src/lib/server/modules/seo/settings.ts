// Settings of the seo module (docs/spec/README.md chapters 4 and 17, docs/adr/0023), entered in
// the admin only and stored as `seo.*` settings rows like the site data:
//
// - `seo.defaults` — the default description per content language and the default share
//   image, the last fallbacks of the `seo` object (editors);
// - `seo.lists` — the title and description per content language of the page of all posts and of
//   the page of all post categories (editors; docs/adr/0069);
// - `seo.robots` — whether search engines may index the site and further rules (admins); the
//   crawlers robots.txt turns away are rows of the crawler list (`crawlers.ts`, docs/adr/0057),
//   saved with the same form;
// - `seo.verification` — the site verification meta tags of search engines (admins), sent with
//   `GET /site`.
//
// Each change affects every page of the frontend, so it is announced as `site.updated`.
import { schema, type Database, type Executor, type Localized } from '@bluepax/db';
import type { ListRouteKind } from '@bluepax/presets';
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { audit } from '../../audit.ts';
import { emitSiteUpdated } from '../../webhooks/outbox.ts';
import { MediaError } from '../media/errors.ts';
import {
  prepareMediaUse,
  setMediaUsages,
  type MediaContext,
  type UsageRef,
} from '../media/library.ts';
import { contentLanguages, type Actor } from '../site/settings.ts';
import { InvalidInputError, localized, mergeLocalized, parseInput } from '../site/values.ts';
import { blockedCrawlers, builtInCrawlersReady, setBlockedCrawlers } from './crawlers.ts';

/** Permission of the redirects, the 404 log, the defaults and the previews (editors too). */
export const SEO_EDIT = 'seo.edit';
/** Permission of robots and the verification tags (admins only, chapter 28). */
export const SEO_MANAGE = 'seo.manage';

/** Search engines with a verification tag field of their own, and the meta name each uses. */
export const VERIFICATION_ENGINES = {
  google: 'google-site-verification',
  bing: 'msvalidate.01',
  baidu: 'baidu-site-verification',
  yandex: 'yandex-verification',
} as const;
export type VerificationEngine = keyof typeof VERIFICATION_ENGINES;

export const DEFAULT_DESCRIPTION_MAX = 300;
export const LIST_TITLE_MAX = 200;
export const ROBOTS_EXTRA_MAX = 5000;
export const MAX_OTHER_TAGS = 10;

const mediaRef = z.preprocess((v) => (v === '' ? null : v), z.uuid().nullable());
/** A verification code: what the engine shows as `content`, without quotes or markup. */
const code = z
  .string()
  .trim()
  .max(200)
  .regex(/^[^"'<>\s]*$/);
/** A meta name of another engine, e.g. `p:domain_verify`. */
const metaName = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9._:-]+$/);

const listTexts = z.strictObject({
  title: localized(LIST_TITLE_MAX),
  description: localized(DEFAULT_DESCRIPTION_MAX),
});

const seoData = {
  'seo.lists': z.strictObject({ postList: listTexts, postCategoryList: listTexts }),
  'seo.defaults': z.strictObject({
    description: localized(DEFAULT_DESCRIPTION_MAX),
    image: mediaRef,
  }),
  'seo.robots': z.strictObject({
    index: z.boolean(),
    /** Further lines, appended as written (e.g. `User-agent: …` groups). */
    extra: z
      .string()
      .max(ROBOTS_EXTRA_MAX)
      .transform((v) => v.replace(/\r\n?/g, '\n').trim()),
  }),
  'seo.verification': z.strictObject({
    google: code,
    bing: code,
    baidu: code,
    yandex: code,
    others: z.array(z.strictObject({ name: metaName, content: code.min(1) })).max(MAX_OTHER_TAGS),
  }),
} as const;

export type SeoDataKey = keyof typeof seoData;
export type SeoData<K extends SeoDataKey> = z.output<(typeof seoData)[K]>;

export const SEO_DATA_DEFAULTS: { readonly [K in SeoDataKey]: SeoData<K> } = {
  'seo.defaults': { description: {}, image: null },
  'seo.lists': {
    postList: { title: {}, description: {} },
    postCategoryList: { title: {}, description: {} },
  },
  'seo.robots': { index: true, extra: '' },
  'seo.verification': { google: '', bing: '', baidu: '', yandex: '', others: [] },
};

/** Who may change each key: defaults are content work, the others admin settings. */
export const SEO_DATA_PERMISSION: Readonly<Record<SeoDataKey, string>> = {
  'seo.defaults': SEO_EDIT,
  'seo.lists': SEO_EDIT,
  'seo.robots': SEO_MANAGE,
  'seo.verification': SEO_MANAGE,
};

/** Names of the top-level fields that differ, for the audit log (never the values). */
function changedFields(before: object, after: object): string[] {
  const a = before as Record<string, unknown>;
  const b = after as Record<string, unknown>;
  return [...new Set([...Object.keys(a), ...Object.keys(b)])]
    .filter((key) => JSON.stringify(a[key]) !== JSON.stringify(b[key]))
    .sort();
}

export async function readSeoData<K extends SeoDataKey>(db: Executor, key: K): Promise<SeoData<K>> {
  const [row] = await db
    .select({ value: schema.settings.value })
    .from(schema.settings)
    .where(eq(schema.settings.key, key));
  const defaults = SEO_DATA_DEFAULTS[key];
  if (row === undefined) return structuredClone(defaults);
  const stored = { ...(row.value as Record<string, unknown>) };
  // Before 1.1 the blocked crawlers were names in this value; the migration moved them to the
  // crawler list. A value restored from an old backup must not fail the whole setting.
  if (key === 'seo.robots') delete stored.blockedAiCrawlers;
  const parsed = seoData[key].safeParse({ ...defaults, ...stored });
  // A value that no longer fits (e.g. a crawler taken off the list) falls back field by field.
  return (parsed.success ? parsed.data : structuredClone(defaults)) as SeoData<K>;
}

async function writeSeoData<K extends SeoDataKey>(
  tx: Executor,
  key: K,
  value: SeoData<K>,
  actor: Actor,
  refs?: UsageRef[],
  /** Fields saved with the form that live elsewhere and changed (robots: the crawlers). */
  also: string[] = [],
): Promise<SeoData<K>> {
  const before = await readSeoData(tx, key);
  const own = changedFields(before, value);
  const fields = [...own, ...also].sort();
  if (own.length > 0) {
    await tx
      .insert(schema.settings)
      .values({ key, value })
      .onConflictDoUpdate({ target: schema.settings.key, set: { value, updatedAt: sql`now()` } });
  }
  if (fields.length > 0) {
    await audit(tx, {
      action: 'seo.update',
      actorId: actor.id,
      targetType: 'settings',
      targetId: key,
      details: { [key]: fields },
      ip: actor.ip,
    });
    // Defaults change the `seo` object of every page, robots and verification every page's
    // head or robots.txt: the frontend refreshes everything.
    await emitSiteUpdated(tx);
  }
  if (refs) {
    try {
      await setMediaUsages(tx, { module: 'seo', targetType: 'settings', targetId: key }, refs);
    } catch (error) {
      // Deleted between the check and the save.
      if (error instanceof MediaError) throw new InvalidInputError(refs.map((r) => r.field));
      throw error;
    }
  }
  return value;
}

/**
 * The global defaults. The share image gets the 1200×630 JPG of OG images right away (purpose
 * `og`, docs/adr/0008); descriptions of languages the form does not send are kept.
 */
export async function saveSeoDefaults(
  media: MediaContext,
  input: unknown,
  actor: Actor,
): Promise<SeoData<'seo.defaults'>> {
  const parsed = parseInput(seoData['seo.defaults'], input);
  const refs: UsageRef[] = parsed.image
    ? [{ mediaId: parsed.image, field: 'image', purpose: 'og', kind: 'image' }]
    : [];
  try {
    await prepareMediaUse(media, refs);
  } catch (error) {
    if (!(error instanceof MediaError)) throw error;
    throw new InvalidInputError(['image'], `invalid image: ${error.code}`, error.code);
  }
  return media.db.transaction(async (tx) => {
    const before = await readSeoData(tx, 'seo.defaults');
    const { codes } = await contentLanguages(tx);
    const value = {
      description: mergeLocalized(before.description, parsed.description, codes) as Localized,
      image: parsed.image,
    };
    return writeSeoData(tx, 'seo.defaults', value, actor, refs);
  });
}

/**
 * The titles and descriptions of the list pages; texts of languages the form does not send are
 * kept. An empty title falls back to the built-in one, an empty description to the default.
 */
export async function saveListPages(
  db: Database,
  input: unknown,
  actor: Actor,
): Promise<SeoData<'seo.lists'>> {
  const parsed = parseInput(seoData['seo.lists'], input);
  return db.transaction(async (tx) => {
    const before = await readSeoData(tx, 'seo.lists');
    const { codes } = await contentLanguages(tx);
    const merged = (type: ListRouteKind) => ({
      title: mergeLocalized(before[type].title, parsed[type].title, codes) as Localized,
      description: mergeLocalized(
        before[type].description,
        parsed[type].description,
        codes,
      ) as Localized,
    });
    const value = {
      postList: merged('postList'),
      postCategoryList: merged('postCategoryList'),
    };
    return writeSeoData(tx, 'seo.lists', value, actor);
  });
}

/** The robots settings with the crawlers robots.txt turns away, in the order of the list. */
export interface RobotsSettings {
  index: boolean;
  blockedAiCrawlers: string[];
  extra: string;
}

export async function readRobots(db: Database): Promise<RobotsSettings> {
  const value = await readSeoData(db, 'seo.robots');
  return { ...value, blockedAiCrawlers: await blockedCrawlers(db) };
}

const robotsInput = z.strictObject({
  ...seoData['seo.robots'].shape,
  /** Names of the crawler list; exactly these are turned away. */
  blockedAiCrawlers: z.array(z.string().max(200)).max(500),
});

/**
 * Saves the robots form: the switch and the further rules as the `seo.robots` setting, the
 * ticked crawlers on the crawler list. One audit entry, one `site.updated`.
 */
export async function saveRobots(
  db: Database,
  input: unknown,
  actor: Actor,
): Promise<RobotsSettings> {
  const { blockedAiCrawlers, ...value } = parseInput(robotsInput, input);
  await builtInCrawlersReady(db);
  await db.transaction(async (tx) => {
    const changed = await setBlockedCrawlers(tx, blockedAiCrawlers);
    await writeSeoData(
      tx,
      'seo.robots',
      value,
      actor,
      undefined,
      changed ? ['blockedAiCrawlers'] : [],
    );
  });
  return readRobots(db);
}

export async function saveVerification(
  db: Database,
  input: unknown,
  actor: Actor,
): Promise<SeoData<'seo.verification'>> {
  const value = parseInput(seoData['seo.verification'], input);
  const names = value.others.map((o) => o.name.toLowerCase());
  const builtIn = Object.values(VERIFICATION_ENGINES) as string[];
  const clash = names.findIndex((name, i) => builtIn.includes(name) || names.indexOf(name) !== i);
  if (clash !== -1) throw new InvalidInputError([`others.${clash}.name`], 'duplicate meta name');
  return db.transaction((tx) => writeSeoData(tx, 'seo.verification', value, actor));
}

/** The verification tags as `<meta name content>` pairs, for `GET /site`. */
export function verificationTags(
  value: SeoData<'seo.verification'>,
): { name: string; content: string }[] {
  const tags = (Object.keys(VERIFICATION_ENGINES) as VerificationEngine[]).flatMap((engine) =>
    value[engine] ? [{ name: VERIFICATION_ENGINES[engine], content: value[engine] }] : [],
  );
  return [...tags, ...value.others];
}
