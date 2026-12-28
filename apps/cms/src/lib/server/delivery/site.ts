// `GET /site` (docs/spec/README.md chapter 17; docs/adr/0007, 0011, 0012): the site settings in one
// language. Texts per language come in the requested language only (empty when not filled in);
// menu items that point at content carry that content's address in the language, or null when
// it has none there; an item that points at the catalog or at a list page is left out instead
// (docs/adr/0040, 0069).
// `tracking` and `inquiryForm` are null while their modules are off (docs/adr/0035, 0044).
import { schema } from '@bluepax/db';
import { LIST_ROUTE_KINDS } from '@bluepax/presets';
import { asc, max } from 'drizzle-orm';
import { addressesOf } from '../content/routes.ts';
import { UPLOADS_PATH } from '../modules/media/files.ts';
import { inquiryForm, textIn } from '../modules/inquiries/form.ts';
import { activeSiteKey } from '../modules/inquiries/turnstile.ts';
import { listNav, type NavNode } from '../modules/site/navigation.ts';
import { readSeoData, verificationTags } from '../modules/seo/settings.ts';
import { siteTracking } from '../modules/tracking/settings.ts';
import { readSiteData } from '../modules/site/settings.ts';
import type { NavItem, Site } from '@bluepax/cms-client/contract';
import { siteCatalogTypes } from './catalog.ts';
import { requestLocale, type DeliveryContext } from './context.ts';
import { absoluteMediaUrl } from './media.ts';
import { resolvePublisher } from './seo.ts';

type NavTarget = NonNullable<NavItem['target']>;

/** Targets whose items are not shown in a language where the target has no address. */
const HIDDEN_WITHOUT_ADDRESS: ReadonlySet<NavTarget['type']> = new Set([
  'catalogType',
  'catalogCategory',
  'catalogItem',
  ...LIST_ROUTE_KINDS,
]);

/** A target as the routing knows it: the ID of a list page is its type. */
const routingId = (target: NavTarget) => target.id ?? target.type;

function targetOf(item: NavNode): NavTarget | null {
  if (item.pageId) return { type: 'page', id: item.pageId };
  if (item.postId) return { type: 'post', id: item.postId };
  if (item.postCategoryId) return { type: 'postCategory', id: item.postCategoryId };
  if (item.catalogTypeId) return { type: 'catalogType', id: item.catalogTypeId };
  if (item.catalogCategoryId) return { type: 'catalogCategory', id: item.catalogCategoryId };
  if (item.catalogItemId) return { type: 'catalogItem', id: item.catalogItemId };
  if (item.listPage) return { type: item.listPage, id: null };
  return null;
}

async function navigation(ctx: DeliveryContext, locale: string, menu: 'header' | 'footer') {
  const nodes = await listNav(ctx.db, menu);
  const ids = (type: NavTarget['type']) =>
    nodes.flatMap((n) => {
      const target = targetOf(n);
      return target?.type === type ? [routingId(target)] : [];
    });
  // No query for a kind of target the menu does not use.
  const addressesFor = (type: NavTarget['type']) =>
    addressesOf(ctx.db, ctx.routing, type, ids(type));
  const addresses = {
    page: await addressesFor('page'),
    post: await addressesFor('post'),
    postCategory: await addressesFor('postCategory'),
    catalogType: await addressesFor('catalogType'),
    catalogCategory: await addressesFor('catalogCategory'),
    catalogItem: await addressesFor('catalogItem'),
    postList: await addressesFor('postList'),
    postCategoryList: await addressesFor('postCategoryList'),
  };
  const items = new Map<string, NavItem>();
  const roots: NavItem[] = [];
  /** Items left out in this language, with everything under them. */
  const hidden = new Set<string>();
  // navTree lists parents before their children.
  for (const node of nodes) {
    const target = targetOf(node);
    const href = target
      ? (addresses[target.type].get(routingId(target))?.[locale] ?? null)
      : node.url || null;
    // A catalog target without an address in the language — no version there, not published,
    // its type or the catalog module off — is not shown at all (docs/adr/0040), nor is a list
    // page with nothing to list there (docs/adr/0069); a page or a post without one stays, as a
    // heading (docs/adr/0012).
    if (
      (node.parentId && hidden.has(node.parentId)) ||
      (target && HIDDEN_WITHOUT_ADDRESS.has(target.type) && href === null)
    ) {
      hidden.add(node.id);
      continue;
    }
    const item: NavItem = {
      id: node.id,
      label: node.label[locale] ?? '',
      href,
      newTab: node.newTab,
      target,
      children: [],
    };
    items.set(node.id, item);
    const parent = node.parentId ? items.get(node.parentId) : undefined;
    (parent ? parent.children : roots).push(item);
  }
  return roots;
}

/** The legal entities with their locations in one language; also shown by block 10. */
export async function legalEntities(
  ctx: DeliveryContext,
  locale: string,
): Promise<Site['legalEntities']> {
  const entities = await ctx.db
    .select()
    .from(schema.legalEntities)
    .orderBy(asc(schema.legalEntities.sortOrder), asc(schema.legalEntities.createdAt));
  const locations = await ctx.db
    .select()
    .from(schema.entityLocations)
    .orderBy(asc(schema.entityLocations.sortOrder), asc(schema.entityLocations.createdAt));
  return entities.map((e) => ({
    id: e.id,
    legalName: e.legalName[locale] ?? '',
    role: e.role[locale] ?? '',
    registrationNumber:
      e.registrationNumberPublic && e.registrationNumber ? e.registrationNumber : null,
    taxId: e.taxIdPublic && e.taxId ? e.taxId : null,
    email: e.email,
    phone: e.phone,
    locations: locations
      .filter((l) => l.entityId === e.id)
      .map((l) => {
        const address = l.address[locale] ?? {};
        return {
          id: l.id,
          name: l.name[locale] ?? '',
          address: {
            street: address.street ?? '',
            locality: address.locality ?? '',
            region: address.region ?? '',
          },
          postalCode: l.postalCode,
          country: l.country,
          phone: l.phone,
          email: l.email,
          latitude: l.latitude,
          longitude: l.longitude,
          openingHours: l.openingHours,
        };
      }),
  }));
}

/**
 * Where media URLs start (docs/adr/0030): the current origin's prefix, and both prefixes, since
 * with R2 as the origin the files not synced there (and SVGs) still come from the CMS.
 */
function mediaOrigin(ctx: DeliveryContext): Site['mediaOrigin'] {
  const localBaseUrl = absoluteMediaUrl(ctx.origin, UPLOADS_PATH);
  const r2BaseUrl = ctx.distribution.r2BaseUrl;
  return {
    driver: ctx.distribution.origin,
    baseUrl: r2BaseUrl ?? localBaseUrl,
    localBaseUrl,
    r2BaseUrl,
  };
}

/** The inquiry form and its business types (docs/adr/0044); nothing while the module is off. */
async function inquirySection(
  ctx: DeliveryContext,
  locale: string,
): Promise<Pick<Site, 'businessTypes' | 'inquiryForm'>> {
  if (!ctx.active.has('inquiries')) return { businessTypes: [], inquiryForm: null };
  const { inquiries, languages } = ctx.config;
  return {
    businessTypes: inquiries.businessTypes
      .filter((type) => type.enabled)
      .map((type) => ({
        key: type.key,
        name: textIn(type.name, locale, languages.primary, type.key),
      })),
    inquiryForm: inquiryForm(
      inquiries,
      locale,
      languages.primary,
      await activeSiteKey(ctx.db, inquiries),
    ),
  };
}

export async function getSite(ctx: DeliveryContext, params: URLSearchParams) {
  const locale = requestLocale(ctx, params.get('locale'));
  const { config } = ctx;
  const [contact, social, footer, branding] = await Promise.all([
    readSiteData(ctx.db, 'site.contact'),
    readSiteData(ctx.db, 'site.social'),
    readSiteData(ctx.db, 'site.footer'),
    readSiteData(ctx.db, 'site.branding'),
  ]);
  const im = config.site.im;
  const catalog = await siteCatalogTypes(ctx, locale);
  const body: Site = {
    type: config.site.type,
    name: config.site.name,
    locale,
    timezone: config.site.timezone,
    languages: { content: config.languages.content, primary: config.languages.primary },
    publisher: await resolvePublisher(ctx, locale),
    legalEntities: await legalEntities(ctx, locale),
    contact,
    social: social.links,
    im: im ? { channel: im.channel, number: im.number, text: im.text[locale] ?? '' } : null,
    navigation: {
      header: await navigation(ctx, locale, 'header'),
      footer: await navigation(ctx, locale, 'footer'),
    },
    footer: { text: footer.text[locale] ?? '' },
    branding: {
      logo: await ctx.media.one(branding.logo),
      icon: await ctx.media.one(branding.icon),
      themeColor: branding.themeColor,
    },
    modules: [...ctx.active].sort(),
    catalogTypes: catalog.types,
    ...(await inquirySection(ctx, locale)),
    frontend: {
      baseUrl: config.frontend.baseUrl,
      routes: { ...config.frontend.routes },
      reservedSlugs: config.frontend.reservedSlugs,
    },
    mediaOrigin: mediaOrigin(ctx),
    // The site verification tags of the seo module (admins set them, docs/adr/0023).
    verification: verificationTags(await readSeoData(ctx.db, 'seo.verification')),
    // The tracking module's settings; null while it is off, the settings stay (docs/adr/0035).
    tracking: ctx.active.has('tracking')
      ? siteTracking(config.tracking, ctx.registry, ctx.active)
      : null,
  };
  const [settings] = await ctx.db
    .select({ latest: max(schema.settings.updatedAt) })
    .from(schema.settings);
  const times = [settings?.latest, catalog.lastModified].filter((time) => time != null);
  return {
    body,
    lastModified: times.length > 0 ? new Date(Math.max(...times.map((t) => t.getTime()))) : null,
  };
}
