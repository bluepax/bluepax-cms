// `GET /pages/{slug}` (docs/spec/README.md chapter 17; docs/adr/0009, 0012): a published block page
// in one language. Block `data` stays exactly as the block JSON Schema describes it; what the CMS
// derives sits next to it: the safe HTML of rich text fields, the posts of post blocks and the
// legal entities and regions of the service network block (office logos come inside them), the
// categories and items of the catalog blocks and the options of the Hero's selector bar
// (docs/adr/0040). Media referenced by blocks and rich text come once, in `media`, by ID, and
// so do the cards of catalog items that rich text shows, in `catalogItems`. Blocks this
// instance no longer offers are left out, features of switched-off modules get their "off"
// value (chapter 4).
import {
  BLOCK_FEATURES,
  blockCatalogRefs,
  blockMedia,
  blockSchemas,
  isBlockKey,
  type BlockContent,
} from '@bluepax/cms-blocks';
import { schema, type ContentStatus, type SeoFields } from '@bluepax/db';
import { and, asc, eq } from 'drizzle-orm';
import { addressesOf, entryPath } from '../content/routes.ts';
import { findCopy } from '../content/working-copies.ts';
import { log } from '../log.ts';
import { preselectedBusinessType } from '../modules/inquiries/form.ts';
import { blockOffer } from '../modules/pages/blocks.ts';
import { readContent } from '../modules/pages/pages.ts';
import type { CatalogItemSummary, DeliveredBlock, Page } from '@bluepax/cms-client/contract';
import { catalogCards, categoryEntry, publishedItemCards, selectorBar } from './catalog.ts';
import { iso, notFound, requestLocale, type DeliveryContext } from './context.ts';
import { richTextHtml } from './html.ts';
import { compact, publishedPostSummaries } from './posts.ts';
import { serviceNetwork } from './regions.ts';
import { buildSeo, firstImage, PublisherCache, websiteNode } from './seo.ts';

const t = schema.pagesTranslations;

interface PageRow {
  id: string;
  translationId: string;
  locale: string;
  slug: string;
  title: string;
  status: ContentStatus;
  publishedAt: Date | null;
  updatedAt: Date;
  seo: SeoFields;
  isHome: boolean;
}

function pageQuery(ctx: DeliveryContext) {
  return ctx.db
    .select({
      id: t.entityId,
      translationId: t.id,
      locale: t.locale,
      slug: t.slug,
      title: t.title,
      status: t.status,
      publishedAt: t.publishedAt,
      updatedAt: t.updatedAt,
      seo: t.seo,
      isHome: schema.pages.isHome,
    })
    .from(t)
    .innerJoin(schema.pages, eq(schema.pages.id, t.entityId));
}

interface StoredBlock {
  id: string;
  type: string;
  data: unknown;
}

/** The blocks a language version stores, in order. */
function storedBlocks(ctx: DeliveryContext, row: PageRow): Promise<StoredBlock[]> {
  return ctx.db
    .select({
      id: schema.pageBlocks.id,
      type: schema.pageBlocks.type,
      data: schema.pageBlocks.data,
    })
    .from(schema.pageBlocks)
    .where(eq(schema.pageBlocks.translationId, row.translationId))
    .orderBy(asc(schema.pageBlocks.sortOrder));
}

/** Of the stored blocks, those this instance offers, in their current schema form. */
function offeredBlocks(
  ctx: DeliveryContext,
  stored: readonly StoredBlock[],
): (BlockContent & { id: string })[] {
  const offer = blockOffer(ctx.config, ctx.registry, ctx.active);
  const blocks: (BlockContent & { id: string })[] = [];
  for (const block of stored) {
    if (!isBlockKey(block.type) || !offer.blocks.includes(block.type)) continue;
    const parsed = blockSchemas[block.type].safeParse(block.data);
    if (!parsed.success) {
      log('warn', 'stored block does not match its schema, left out', {
        blockId: block.id,
        type: block.type,
      });
      continue;
    }
    const data = { ...parsed.data } as Record<string, unknown>;
    for (const [field, feature] of Object.entries(BLOCK_FEATURES[block.type] ?? {})) {
      if (!offer.modules.has(feature.module)) data[field] = feature.off;
    }
    if (block.type === 'contact-cta') {
      data.businessType = preselectedBusinessType(
        ctx.config.inquiries,
        data.businessType as string | null,
      );
    }
    blocks.push({ id: block.id, type: block.type, data } as BlockContent & { id: string });
  }
  return blocks;
}

async function deliverBlock(
  ctx: DeliveryContext,
  locale: string,
  block: BlockContent & { id: string },
  cards: Record<string, CatalogItemSummary>,
): Promise<DeliveredBlock> {
  const delivered: DeliveredBlock = {
    id: block.id,
    type: block.type,
    data: block.data as unknown as Record<string, unknown>,
    html: {},
  };
  const media = (id: string) => ctx.media.get(id);
  switch (block.type) {
    case 'hero':
      // `data.selector` is null already while the catalog module is off.
      if (block.data.selector) {
        delivered.selector = await selectorBar(ctx, locale, block.data.selector.catalogType);
      }
      break;
    case 'text-media':
    case 'rich-text':
      delivered.html.body = richTextHtml(block.data.body, media, locale, (id) => cards[id] ?? null);
      break;
    case 'category-entry': {
      const entry = await categoryEntry(ctx, locale, block.data.catalogType);
      delivered.catalogType = entry.catalogType;
      delivered.categories = entry.categories;
      break;
    }
    case 'catalog-list':
      delivered.items =
        block.data.mode === 'manual'
          ? await publishedItemCards(ctx, locale, {
              ids: block.data.itemIds,
              limit: block.data.itemIds.length,
            })
          : block.data.categoryId
            ? await publishedItemCards(ctx, locale, {
                categoryId: block.data.categoryId,
                limit: block.data.limit,
              })
            : [];
      break;
    case 'featured-posts':
      delivered.posts = await publishedPostSummaries(ctx, locale, {
        ...(block.data.mode === 'manual'
          ? { ids: block.data.postIds }
          : { categoryId: block.data.categoryId }),
        limit: block.data.mode === 'manual' ? block.data.postIds.length : block.data.limit,
      });
      break;
    case 'latest-posts':
      delivered.posts = await publishedPostSummaries(ctx, locale, {
        categoryId: block.data.categoryId,
        limit: block.data.limit,
      });
      break;
    case 'service-network': {
      const network = await serviceNetwork(ctx, locale, block.data);
      delivered.legalEntities = network.legalEntities;
      delivered.regions = network.regions;
      break;
    }
    default:
      break;
  }
  return delivered;
}

/**
 * The delivered page of a language version (published, or any status for previews). A preview
 * of a working copy passes the copy's blocks; its title, slug and SEO fields are in `row`.
 */
export async function pageBody(
  ctx: DeliveryContext,
  row: PageRow,
  options: { preview?: boolean; blocks?: readonly StoredBlock[] } = {},
): Promise<Page> {
  const blocks = offeredBlocks(ctx, options.blocks ?? (await storedBlocks(ctx, row)));
  const mediaIds = blocks.flatMap((block) => blockMedia(block).map((ref) => ref.mediaId));
  await ctx.media.load([...mediaIds, row.seo.ogImage]);
  // The cards of every rich text field of the page, read once.
  const catalogItems = await catalogCards(
    ctx,
    row.locale,
    blocks.flatMap((block) =>
      blockCatalogRefs(block).items.some((ref) => ref.path === 'body')
        ? [(block.data as { body: unknown }).body]
        : [],
    ),
  );
  const delivered: DeliveredBlock[] = [];
  for (const block of blocks) {
    delivered.push(await deliverBlock(ctx, row.locale, block, catalogItems));
  }
  const route = row.isHome ? 'home' : 'page';
  const path = entryPath(ctx.routing.templates, {
    type: 'page',
    route,
    id: row.id,
    locale: row.locale,
    slug: row.slug,
  });
  const alternates = (await addressesOf(ctx.db, ctx.routing, 'page', [row.id])).get(row.id)!;
  // A preview shows the address the previewed version would have.
  if (options.preview) alternates[row.locale] = path;
  const seo = await buildSeo(ctx, new PublisherCache(ctx), {
    type: 'page',
    locale: row.locale,
    path,
    alternates,
    title: row.title,
    description: row.seo.summary,
    seo: row.seo,
    image: firstImage([ctx.media.get(row.seo.ogImage), ...mediaIds.map((id) => ctx.media.get(id))]),
    noindex: options.preview,
    jsonLd: ({ image }) =>
      compact({
        '@type': 'WebPage',
        name: row.title,
        description: row.seo.metaDescription || row.seo.summary || undefined,
        isPartOf: websiteNode(ctx, row.locale),
        primaryImageOfPage: image ? { '@type': 'ImageObject', url: image.url } : undefined,
        datePublished: iso(row.publishedAt) ?? undefined,
        dateModified: row.updatedAt.toISOString(),
      }),
  });
  return {
    id: row.id,
    locale: row.locale,
    slug: row.slug,
    path,
    isHome: row.isHome,
    title: row.title,
    publishedAt: iso(row.publishedAt),
    updatedAt: row.updatedAt.toISOString(),
    blocks: delivered,
    media: ctx.media.map(mediaIds),
    catalogItems,
    seo,
  };
}

/** `GET /pages/{slug}`: the home page is found by its own slug too. */
export async function getPage(ctx: DeliveryContext, slug: string, params: URLSearchParams) {
  const locale = requestLocale(ctx, params.get('locale'));
  const [row] = await pageQuery(ctx).where(
    and(eq(t.locale, locale), eq(t.slug, slug), eq(t.status, 'published')),
  );
  if (!row) throw notFound('page');
  return { body: await pageBody(ctx, row), lastModified: row.updatedAt };
}

/**
 * A page language version by ID in any status, for previews: its working copy when it has one
 * (docs/adr/0020), else the version as it is.
 */
export async function pageForPreview(ctx: DeliveryContext, id: string, locale: string) {
  const [row] = await pageQuery(ctx).where(and(eq(t.entityId, id), eq(t.locale, locale)));
  if (!row) return null;
  const copy = await findCopy(ctx.db, 'page', id, locale);
  if (!copy) {
    return {
      status: row.status,
      workingCopy: false,
      page: await pageBody(ctx, row, { preview: true }),
    };
  }
  const content = readContent(copy.content);
  const page = await pageBody(
    ctx,
    {
      ...row,
      title: content.title,
      slug: content.slug,
      seo: content.seo,
      updatedAt: copy.updatedAt,
    },
    { preview: true, blocks: content.blocks },
  );
  return { status: row.status, workingCopy: true, page };
}
