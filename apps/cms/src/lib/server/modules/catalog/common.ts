// Helpers shared by the catalog module's content (docs/adr/0037): languages, slugs of items,
// field checks, media checks and the errors of concurrent saves. They mirror the posts module's
// (docs/adr/0010) with the catalog's own error type.
import { isSlug } from '@bluepax/core';
import { schema, type Executor } from '@bluepax/db';
import type { BusinessType, RouteTemplates } from '@bluepax/presets';
import { and, eq, ne } from 'drizzle-orm';
import { z } from 'zod';
import { seoSchema } from '../../content/seo.ts';
import { pgError } from '../../content/status.ts';
import { copiesWithSlug } from '../../content/working-copies.ts';
import { instanceSettings } from '../../instance.ts';
import { MediaError } from '../media/errors.ts';
import {
  prepareMediaUse,
  setMediaUsages,
  type MediaContext,
  type UsageRef,
  type UsageTarget,
} from '../media/library.ts';
import { sameJson } from '../pages/blocks.ts';
import { CatalogError } from './errors.ts';
import { CATALOG_SETTINGS_KEY } from './seeds.ts';

export interface Actor {
  id: string;
  ip: string | null;
}

export interface Language {
  code: string;
  dir: 'ltr' | 'rtl';
}

export interface CatalogSetup {
  languages: Language[];
  primary: string;
  /** The site's time zone, which scheduled publications are entered and shown in. */
  timeZone: string;
  /** Whether items have a brand (chapter 8: "品牌字典可关闭"). */
  brandsEnabled: boolean;
  frontendBaseUrl: string;
  routes: RouteTemplates;
  /** Of the inquiries module, for the default business type of types and items. */
  businessTypes: BusinessType[];
}

/**
 * Whether catalog items have a brand; on until someone switches the dictionary off. It is the
 * one part of the `catalog` configuration section that is a setting (docs/adr/0037); the rest is
 * read from the tables, for exports only.
 */
export async function brandsEnabled(db: Executor): Promise<boolean> {
  const [row] = await db
    .select({ value: schema.settings.value })
    .from(schema.settings)
    .where(eq(schema.settings.key, CATALOG_SETTINGS_KEY));
  return (row?.value as { brandsEnabled?: unknown } | undefined)?.brandsEnabled !== false;
}

/**
 * Content languages, the primary language, the time zone and the brand switch. It runs on every
 * save and page of the catalog, so it reads the settings only, never the dictionaries.
 */
export async function catalogSetup(db: Executor): Promise<CatalogSetup> {
  const config = await instanceSettings(db);
  return {
    languages: config.languages.content.map((l) => ({ code: l.code, dir: l.dir })),
    primary: config.languages.primary,
    timeZone: config.site.timezone,
    brandsEnabled: await brandsEnabled(db),
    frontendBaseUrl: config.frontend.baseUrl,
    routes: config.frontend.routes,
    businessTypes: config.inquiries.businessTypes,
  };
}

export async function requireLanguage(db: Executor, locale: string): Promise<void> {
  const { languages } = await instanceSettings(db);
  if (!languages.content.some((l) => l.code === locale)) {
    throw new CatalogError('invalid', { fields: ['locale'] });
  }
}

const ITEM_SLUG_UNIQUE = 'catalog_items_translations_locale_slug_unique';
const ITEM_LOCALE_UNIQUE = 'catalog_items_translations_entity_locale_unique';

/**
 * Checks an item slug for one language: lowercase Latin (`isSlug`) and not used by another item
 * in that language (`slug_taken`, 409) — live or, unless `copies` is false as when publishing,
 * claimed by another item's working copy (docs/adr/0020). Reserved slugs do not apply: an item's
 * address always sits below its catalog type (docs/adr/0037).
 */
export async function checkItemSlug(
  db: Executor,
  locale: string,
  slug: string,
  itemId?: string,
  { copies = true }: { copies?: boolean } = {},
): Promise<void> {
  if (!isSlug(slug)) throw new CatalogError('invalid', { fields: ['slug'] });
  const t = schema.catalogItemsTranslations;
  const [taken] = await db
    .select({ name: t.name })
    .from(t)
    .where(
      and(eq(t.locale, locale), eq(t.slug, slug), itemId ? ne(t.entityId, itemId) : undefined),
    );
  if (taken) throw new CatalogError('slug_taken', { fields: ['slug'], title: taken.name });
  if (!copies) return;
  const [copy] = await copiesWithSlug(db, 'catalog_item', locale, slug, itemId);
  if (copy) throw new CatalogError('slug_taken', { fields: ['slug'], title: copy.title });
}

/** Whether an item slug is free in a language, for suggesting one (see copyItem). */
export async function itemSlugFree(db: Executor, locale: string, slug: string): Promise<boolean> {
  try {
    await checkItemSlug(db, locale, slug);
    return true;
  } catch (error) {
    if (error instanceof CatalogError && error.code === 'slug_taken') return false;
    throw error;
  }
}

/** A unique violation from a concurrent save: the slug or the language version is taken. */
export function itemUniqueRace(error: unknown): never {
  const { code, constraint } = pgError(error);
  if (code === '23505' && constraint === ITEM_SLUG_UNIQUE) {
    throw new CatalogError('slug_taken', { fields: ['slug'] });
  }
  if (code === '23505' && constraint === ITEM_LOCALE_UNIQUE) {
    throw new CatalogError('translation_exists', { fields: ['locale'] });
  }
  throw error;
}

export function parseSeo(value: unknown) {
  const seo = seoSchema.safeParse(value);
  if (!seo.success) {
    throw new CatalogError('invalid', {
      fields: seo.error.issues.map((i) => ['seo', ...i.path].join('.')),
    });
  }
  return seo.data;
}

/** A required single-line text. */
export function requiredText(value: string, field: string, max: number): string {
  const parsed = z.string().trim().min(1).max(max).safeParse(value);
  if (!parsed.success) throw new CatalogError('invalid', { fields: [field] });
  return parsed.data;
}

/** An optional text, trimmed; empty is allowed. */
export function optionalText(value: string, field: string, max: number): string {
  const parsed = z.string().trim().max(max).safeParse(value);
  if (!parsed.success) throw new CatalogError('invalid', { fields: [field] });
  return parsed.data;
}

/**
 * Collects the field errors of several checks, so one save reports every failing field. Each
 * check runs; CatalogError('invalid') adds its fields, other errors stop.
 */
export function fieldChecks() {
  const errors: string[] = [];
  return {
    errors,
    attempt<T>(run: () => T): T | undefined {
      try {
        return run();
      } catch (error) {
        if (error instanceof CatalogError && error.code === 'invalid') {
          errors.push(...(error.details.fields ?? []));
          return undefined;
        }
        throw error;
      }
    },
    fail(field: string) {
      errors.push(field);
    },
    throwIfFailed() {
      if (errors.length > 0) throw new CatalogError('invalid', { fields: [...new Set(errors)] });
    },
  };
}

/** A media usage with the form field it comes from, for error messages. */
export interface MediaUse {
  ref: UsageRef;
  formField: string;
}

/**
 * Checks the media of a record and derives what they need (the OG image), before the
 * transaction. A media item that does not fit fails its form field with the reason.
 */
export async function prepareMedia(ctx: MediaContext, uses: readonly MediaUse[]): Promise<void> {
  for (const use of uses) {
    try {
      await prepareMediaUse(ctx, [use.ref]);
    } catch (error) {
      if (!(error instanceof MediaError)) throw error;
      throw new CatalogError('media', { fields: [use.formField], reason: error.code });
    }
  }
}

/** Replaces the media usages of a target in the save's transaction. */
export async function writeUsages(
  tx: Executor,
  target: UsageTarget,
  uses: readonly MediaUse[],
): Promise<void> {
  try {
    await setMediaUsages(
      tx,
      target,
      uses.map((u) => u.ref),
    );
  } catch (error) {
    // Deleted between the check and the save.
    if (error instanceof MediaError) {
      throw new CatalogError('media', { fields: uses.map((u) => u.formField), reason: error.code });
    }
    throw error;
  }
}

/** The OG image of an SEO value as a media use (purpose `og`, a 1200×630 JPG is derived). */
export function ogImageUse(ogImage: string | null): MediaUse[] {
  return ogImage
    ? [
        {
          ref: { mediaId: ogImage, field: 'seo.ogImage', purpose: 'og', kind: 'image' },
          formField: 'seo.ogImage',
        },
      ]
    : [];
}

/** Fields of `after` whose values differ in `before`, for the audit log (names only). */
export function changedFields(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): string[] {
  return Object.keys(after).filter((key) => !sameJson(before[key], after[key]));
}

/** Display text of a record in a language: that language, else the primary, else any. */
export function pickLabel(labels: Record<string, string>, locale: string, primary: string): string {
  return labels[locale] ?? labels[primary] ?? Object.values(labels)[0] ?? '';
}
