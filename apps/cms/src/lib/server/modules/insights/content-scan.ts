// The content scan behind the content audit and content readiness panels (docs/spec/README.md
// chapter 14, "看板"; docs/adr/0056). It reads the live language versions of pages, posts and
// catalog items from local tables, a handful of queries however much content there is, and
// judges them in memory. Nothing outside the database is asked: links are only checked against
// the addresses of live content and the redirect table.
import { blockSchemas, isBlockKey, type BlockContent } from '@bluepax/cms-blocks';
import type { ModuleId } from '@bluepax/core';
import { schema, type Database, type SeoFields } from '@bluepax/db';
import { ROUTE_KINDS, type InstanceConfig } from '@bluepax/presets';
import { and, asc, eq, inArray } from 'drizzle-orm';
import {
  CATALOG_ONLY_CATEGORIES,
  CONTENT_CATEGORIES,
  CONTENT_LIMITS,
  type ContentCategory,
} from '#lib/insights.ts';
import { publishedAddresses, routingSetup } from '../../content/routes.ts';
import type { ContentKind } from '../../dashboard.ts';
import { postBodyText, richTextPlain } from '../../search/text.ts';
import { readSeoData } from '../seo/settings.ts';
import {
  blockRefs,
  isShort,
  linkTarget,
  richTextRefs,
  sectionsOf,
  textSize,
  titleKey,
  titleWidth,
  isInnerLink,
  type ContentRefs,
  type LinkMap,
} from './content-rules.ts';

export interface FoundIssue {
  category: ContentCategory;
  entityType: ContentKind;
  entityId: string;
  /** The language version; for a missing translation, the language that is missing. */
  locale: string;
  title: string;
  detail: Record<string, unknown>;
}

export interface ScanOutcome {
  issues: FoundIssue[];
  /** Problems per category that was checked, 0 included. */
  counts: Record<string, number>;
  /** Live language versions looked at. */
  scanned: number;
}

/** One live language version, whatever its kind, as the rules need it. */
interface Version {
  kind: ContentKind;
  id: string;
  locale: string;
  title: string;
  seo: SeoFields;
  refs: ContentRefs;
  /** Last change of the live content. */
  changedAt: Date | null;
}

const ROUTE_TYPE: Record<ContentKind, string> = {
  page: 'page',
  post: 'post',
  catalog_item: 'catalogItem',
};

/** Media IDs are looked up in slices, so one statement never carries tens of thousands. */
const MEDIA_SLICE = 5000;

function parsedBlocks(rows: readonly { type: string; data: unknown }[]): BlockContent[] {
  const blocks: BlockContent[] = [];
  for (const row of rows) {
    if (!isBlockKey(row.type)) continue;
    const parsed = blockSchemas[row.type].safeParse(row.data);
    if (parsed.success) blocks.push({ type: row.type, data: parsed.data } as BlockContent);
  }
  return blocks;
}

export interface ScanInput {
  settings: Pick<InstanceConfig, 'frontend' | 'languages' | 'modules'>;
  active: ReadonlySet<ModuleId>;
  now?: Date;
}

/**
 * Looks at every live language version once and returns what is wrong with it. Languages that
 * are no longer content languages are not looked at. Catalog items only while the catalog is on.
 */
export async function scanContent(db: Database, input: ScanInput): Promise<ScanOutcome> {
  const { settings, active } = input;
  const now = input.now ?? new Date();
  const languages = settings.languages.content.map((language) => language.code);
  const catalog = active.has('catalog');
  const setup = { ...routingSetup(settings), catalog };

  const pt = schema.pagesTranslations;
  const post = schema.postsTranslations;
  const item = schema.catalogItemsTranslations;
  const pageRows = await db
    .select({
      translationId: pt.id,
      id: pt.entityId,
      locale: pt.locale,
      title: pt.title,
      seo: pt.seo,
      changedAt: pt.updatedAt,
    })
    .from(pt)
    .where(and(eq(pt.status, 'published'), inArray(pt.locale, languages)))
    .orderBy(asc(pt.title), asc(pt.id));
  const blockRows = await db
    .select({
      translationId: schema.pageBlocks.translationId,
      type: schema.pageBlocks.type,
      data: schema.pageBlocks.data,
    })
    .from(schema.pageBlocks)
    .innerJoin(pt, eq(pt.id, schema.pageBlocks.translationId))
    .where(and(eq(pt.status, 'published'), inArray(pt.locale, languages)))
    .orderBy(asc(schema.pageBlocks.translationId), asc(schema.pageBlocks.sortOrder));
  const postRows = await db
    .select({
      id: post.entityId,
      locale: post.locale,
      title: post.title,
      seo: post.seo,
      body: post.body,
      bodyText: post.bodyText,
      modifiedAt: post.modifiedAt,
      publishedAt: post.publishedAt,
      cover: schema.posts.cover,
    })
    .from(post)
    .innerJoin(schema.posts, eq(schema.posts.id, post.entityId))
    .where(and(eq(post.status, 'published'), inArray(post.locale, languages)))
    .orderBy(asc(post.title), asc(post.id));
  const authored = new Set(
    (
      await db
        .selectDistinct({ postId: schema.postAuthorLinks.postId })
        .from(schema.postAuthorLinks)
    ).map((row) => row.postId),
  );
  const itemRows = catalog
    ? await db
        .select({
          id: item.entityId,
          locale: item.locale,
          title: item.name,
          seo: item.seo,
          description: item.description,
          descriptionText: item.descriptionText,
          modifiedAt: item.modifiedAt,
          publishedAt: item.publishedAt,
          model: schema.catalogItems.model,
          gallery: schema.catalogItems.gallery,
        })
        .from(item)
        .innerJoin(schema.catalogItems, eq(schema.catalogItems.id, item.entityId))
        .innerJoin(
          schema.catalogTypes,
          eq(schema.catalogTypes.id, schema.catalogItems.catalogTypeId),
        )
        .where(
          and(
            eq(item.status, 'published'),
            inArray(item.locale, languages),
            eq(schema.catalogTypes.enabled, true),
          ),
        )
        .orderBy(asc(item.name), asc(item.id))
    : [];
  const specRows = catalog
    ? await db
        .selectDistinct({
          itemId: schema.catalogItemSpecs.itemId,
          locale: schema.catalogItemSpecs.locale,
        })
        .from(schema.catalogItemSpecs)
    : [];
  const addresses = (
    await publishedAddresses(db, setup.templates, ROUTE_KINDS, setup.catalog)
  ).filter((address) => languages.includes(address.locale));
  const redirectRows = await db
    .select({
      from: schema.redirects.fromPath,
      status: schema.redirects.status,
      to: schema.redirects.toPath,
    })
    .from(schema.redirects);
  const defaults = await readSeoData(db, 'seo.defaults');

  // The addresses: what answers, and where each version itself lives.
  const paths = new Set<string>();
  const ownPath = new Map<string, string>();
  for (const address of addresses) {
    const path = address.path.toLowerCase();
    paths.add(path);
    ownPath.set(`${address.type}/${address.id}/${address.locale}`, path);
  }
  const map: LinkMap = {
    baseUrl: settings.frontend.baseUrl,
    paths,
    sections: sectionsOf(paths),
    redirects: new Map(redirectRows.map((row) => [row.from, { status: row.status, to: row.to }])),
    templates: setup.templates,
    languages: new Set(languages.map((code) => code.toLowerCase())),
    reserved: new Set(settings.frontend.reservedSlugs),
    home:
      addresses
        .find(
          (address) => address.route === 'home' && address.locale === settings.languages.primary,
        )
        ?.path.toLowerCase() ?? null,
  };

  const blocksOf = new Map<string, { type: string; data: unknown }[]>();
  for (const row of blockRows) {
    const list = blocksOf.get(row.translationId);
    if (list) list.push(row);
    else blocksOf.set(row.translationId, [row]);
  }

  const versions: Version[] = [];
  /** Per version: what only its kind has. */
  const extra = new Map<
    Version,
    { text?: string; cover?: string | null; gallery?: string[]; model?: string }
  >();
  for (const row of pageRows) {
    versions.push({
      kind: 'page',
      id: row.id,
      locale: row.locale,
      title: row.title,
      seo: row.seo,
      refs: blockRefs(parsedBlocks(blocksOf.get(row.translationId) ?? [])),
      changedAt: row.changedAt,
    });
  }
  for (const row of postRows) {
    const version: Version = {
      kind: 'post',
      id: row.id,
      locale: row.locale,
      title: row.title,
      seo: row.seo,
      refs: richTextRefs(row.body),
      changedAt: row.modifiedAt ?? row.publishedAt,
    };
    versions.push(version);
    extra.set(version, { text: row.bodyText ?? postBodyText(row.body), cover: row.cover });
  }
  for (const row of itemRows) {
    const version: Version = {
      kind: 'catalog_item',
      id: row.id,
      locale: row.locale,
      title: row.title,
      seo: row.seo,
      refs: richTextRefs(row.description),
      changedAt: row.modifiedAt ?? row.publishedAt,
    };
    versions.push(version);
    extra.set(version, {
      text: row.descriptionText ?? richTextPlain(row.description),
      gallery: row.gallery,
      model: row.model,
    });
  }

  // The media the versions show: kind, name and alternative texts.
  const mediaIds = new Set<string>();
  for (const version of versions) {
    for (const id of version.refs.images) mediaIds.add(id);
    const more = extra.get(version);
    if (more?.cover) mediaIds.add(more.cover);
    for (const id of more?.gallery ?? []) mediaIds.add(id);
    if (version.seo.ogImage) mediaIds.add(version.seo.ogImage);
  }
  if (defaults.image) mediaIds.add(defaults.image);
  const media = new Map<string, { kind: string; name: string; alt: Record<string, string> }>();
  const wanted = [...mediaIds];
  for (let start = 0; start < wanted.length; start += MEDIA_SLICE) {
    const rows = await db
      .select({
        id: schema.media.id,
        kind: schema.media.kind,
        name: schema.media.name,
        alt: schema.media.alt,
      })
      .from(schema.media)
      .where(inArray(schema.media.id, wanted.slice(start, start + MEDIA_SLICE)));
    for (const row of rows) media.set(row.id, row);
  }
  const isImage = (id: string | null | undefined) => !!id && media.get(id)?.kind === 'image';

  const issues: FoundIssue[] = [];
  const add = (
    version: Pick<Version, 'kind' | 'id' | 'locale' | 'title'>,
    category: ContentCategory,
    detail: Record<string, unknown> = {},
  ) => {
    issues.push({
      category,
      entityType: version.kind,
      entityId: version.id,
      locale: version.locale,
      title: version.title,
      detail,
    });
  };

  // Missing language versions: live somewhere, not live in another content language.
  const live = new Map<string, Version[]>();
  for (const version of versions) {
    const key = `${version.kind}/${version.id}`;
    const list = live.get(key);
    if (list) list.push(version);
    else live.set(key, [version]);
  }
  for (const list of live.values()) {
    const have = list.map((version) => version.locale);
    // Named by the primary language's title when it is live, else by the first one's.
    const named = list.find((version) => version.locale === settings.languages.primary) ?? list[0]!;
    for (const locale of languages) {
      if (have.includes(locale)) continue;
      // The title is in another language than the one that is missing: say which, so it is
      // shown in its own direction.
      add({ ...named, locale }, 'missing-translation', {
        from: languages.filter((code) => have.includes(code)),
        titleLocale: named.locale,
      });
    }
  }

  // Search titles: the meta title, or the title; compared within a language.
  const searchTitle = (version: Version) => version.seo.metaTitle.trim() || version.title.trim();
  const sameTitle = new Map<string, Version[]>();
  for (const version of versions) {
    const key = `${version.locale}\n${titleKey(searchTitle(version))}`;
    const list = sameTitle.get(key);
    if (list) list.push(version);
    else sameTitle.set(key, [version]);
  }

  const staleBefore = now.getTime() - CONTENT_LIMITS.staleDays * 86_400_000;
  const specsOf = new Set(specRows.map((row) => `${row.itemId}/${row.locale}`));

  for (const version of versions) {
    const more = extra.get(version) ?? {};
    const { seo, refs } = version;

    if (seo.metaDescription.trim() === '') add(version, 'missing-meta');

    const width = titleWidth(searchTitle(version));
    if (width > CONTENT_LIMITS.titleWidth) add(version, 'long-title', { width });

    const twins = sameTitle.get(`${version.locale}\n${titleKey(searchTitle(version))}`) ?? [];
    if (twins.length > 1 && searchTitle(version) !== '') {
      const others = twins.filter((other) => other !== version);
      add(version, 'duplicate-title', {
        count: others.length,
        others: others
          .slice(0, CONTENT_LIMITS.named)
          .map((other) => ({ kind: other.kind, id: other.id, title: other.title })),
      });
    }

    // Images shown with the content: in the text, the cover, the gallery.
    const shown = [...refs.images];
    if (more.cover && !shown.includes(more.cover)) shown.push(more.cover);
    for (const id of more.gallery ?? []) if (!shown.includes(id)) shown.push(id);
    const bare = shown.filter(
      (id) => isImage(id) && !(media.get(id)!.alt[version.locale] ?? '').trim(),
    );
    if (bare.length > 0) {
      add(version, 'missing-alt', {
        count: bare.length,
        images: bare
          .slice(0, CONTENT_LIMITS.named)
          .map((id) => ({ id, name: media.get(id)!.name })),
      });
    }

    if (version.kind !== 'page') {
      const size = textSize(more.text ?? '');
      const short =
        version.kind === 'post'
          ? isShort(size, CONTENT_LIMITS.postWords, CONTENT_LIMITS.postCharacters)
          : isShort(size, CONTENT_LIMITS.itemWords, CONTENT_LIMITS.itemCharacters);
      if (short) add(version, 'thin-content', { ...size });
    }

    // Links: only those of the site itself are judged.
    const own = ownPath.get(`${ROUTE_TYPE[version.kind]}/${version.id}/${version.locale}`);
    let inner = refs.lists ? 1 : 0;
    const broken: { url: string; status: number }[] = [];
    const redirected: { url: string; to: string }[] = [];
    for (const url of refs.links) {
      const target = linkTarget(url, map);
      if (target.kind === 'external') continue;
      if (target.kind === 'broken') broken.push({ url, status: target.status });
      else if (target.kind === 'redirected') redirected.push({ url, to: target.to });
      if (isInnerLink(target, own, map)) inner += 1;
    }
    if (version.kind !== 'catalog_item' && inner === 0) add(version, 'no-internal-links');
    if (broken.length > 0) {
      add(version, 'broken-links', {
        count: broken.length,
        links: broken.slice(0, CONTENT_LIMITS.named),
      });
    }
    if (redirected.length > 0) {
      add(version, 'redirected-links', {
        count: redirected.length,
        links: redirected.slice(0, CONTENT_LIMITS.named),
      });
    }

    // Readiness.
    if (seo.summary.trim() === '') add(version, 'no-summary');

    const missing: string[] = [];
    if (version.kind === 'post') {
      if (!authored.has(version.id)) missing.push('author');
      // The image of the structured data: the share image, the cover, an image of the text,
      // else the site's default share image.
      const candidates = [seo.ogImage, more.cover, ...refs.images, defaults.image];
      if (!candidates.some(isImage)) missing.push('image');
    }
    if (version.kind === 'catalog_item') {
      if (!(more.gallery ?? []).some(isImage)) missing.push('image');
      if ((more.model ?? '').trim() === '') missing.push('model');
    }
    if (missing.length > 0) add(version, 'incomplete-schema', { missing });

    if (version.changedAt && version.changedAt.getTime() < staleBefore) {
      add(version, 'stale', { at: version.changedAt.toISOString() });
    }

    if (
      version.kind === 'catalog_item' &&
      !specsOf.has(`${version.id}/`) &&
      !specsOf.has(`${version.id}/${version.locale}`)
    ) {
      add(version, 'no-specs');
    }
  }

  const counts: Record<string, number> = {};
  for (const category of CONTENT_CATEGORIES) {
    if (!catalog && CATALOG_ONLY_CATEGORIES.includes(category)) continue;
    counts[category] = 0;
  }
  for (const issue of issues) counts[issue.category] = (counts[issue.category] ?? 0) + 1;
  // In the order of the categories, each in the order found.
  const order = new Map(CONTENT_CATEGORIES.map((category, i) => [category, i]));
  issues.sort((a, b) => order.get(a.category)! - order.get(b.category)!);
  return { issues, counts, scanned: versions.length };
}
