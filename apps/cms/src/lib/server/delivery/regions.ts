// `GET /regions` and what the service network block (block 10) shows (docs/spec/README.md
// chapters 9 and 17; docs/adr/0036): the regions with their offices in one language. Regions and
// offices are live once saved; one without a name in the language is not given out in it, and
// neither is a region left without offices there. Everything comes at once: an instance has at
// most 100 regions and 1,000 offices.
import type { BlockData } from '@bluepax/cms-blocks';
import type { LegalEntity, Region, RegionList } from '@bluepax/cms-client/contract';
import { schema } from '@bluepax/db';
import { max } from 'drizzle-orm';
import { listRegions } from '../modules/regions/regions.ts';
import { requestLocale, type DeliveryContext } from './context.ts';
import { legalEntities } from './site.ts';

function relationTypes(ctx: DeliveryContext, locale: string): RegionList['relationTypes'] {
  return ctx.config.regions.relationTypes.map((type) => ({
    key: type.key,
    label: type.label[locale] ?? '',
  }));
}

/** The regions of a language with their offices, in the admin's order. */
export async function regionsOf(ctx: DeliveryContext, locale: string): Promise<Region[]> {
  const types = new Map(relationTypes(ctx, locale).map((type) => [type.key, type]));
  const stored = await listRegions(ctx.db);
  const shown = stored
    .filter((region) => region.name[locale])
    .map((region) => ({
      region,
      offices: region.offices.filter((office) => office.name[locale]),
    }))
    .filter(({ offices }) => offices.length > 0);
  await ctx.media.load(shown.flatMap(({ offices }) => offices.map((office) => office.logo)));
  return shown.map(({ region, offices }) => ({
    id: region.id,
    name: region.name[locale] ?? '',
    offices: offices.map((office) => ({
      id: office.id,
      name: office.name[locale] ?? '',
      company: office.company[locale] ?? '',
      country: office.country,
      city: office.city[locale] ?? '',
      relationType: types.get(office.relationType) ?? null,
      tags: office.tags[locale] ?? [],
      coverage: office.coverage[locale] ?? '',
      address: office.address[locale] ?? '',
      phone: office.phone,
      email: office.email,
      logo: ctx.media.get(office.logo),
      link: {
        type: office.linkType,
        url: office.linkType === 'external' && office.linkUrl ? office.linkUrl : null,
      },
    })),
  }));
}

/** `GET /regions`. */
export async function getRegions(ctx: DeliveryContext, params: URLSearchParams) {
  const locale = requestLocale(ctx, params.get('locale'));
  const body: RegionList = {
    locale,
    regions: await regionsOf(ctx, locale),
    relationTypes: relationTypes(ctx, locale),
  };
  const [regions] = await ctx.db
    .select({ latest: max(schema.regions.updatedAt) })
    .from(schema.regions);
  const [offices] = await ctx.db
    .select({ latest: max(schema.regionalOffices.updatedAt) })
    .from(schema.regionalOffices);
  const times = [regions?.latest, offices?.latest].filter((time): time is Date => time != null);
  return {
    body,
    lastModified: times.length > 0 ? new Date(Math.max(...times.map((t) => t.getTime()))) : null,
  };
}

/** `ids` empty: all in their own order; else the named ones in the order of `ids`. */
function pick<T extends { id: string }>(all: readonly T[], ids: readonly string[]): T[] {
  if (ids.length === 0) return [...all];
  const byId = new Map(all.map((item) => [item.id, item]));
  return ids.flatMap((id) => {
    const item = byId.get(id);
    return item ? [item] : [];
  });
}

/** What a service network block shows: the legal entities and the regions it selects. */
export async function serviceNetwork(
  ctx: DeliveryContext,
  locale: string,
  data: BlockData<'service-network'>,
): Promise<{ legalEntities: LegalEntity[]; regions: Region[] }> {
  return {
    legalEntities: data.showLegalEntities
      ? pick(await legalEntities(ctx, locale), data.legalEntityIds)
      : [],
    regions: data.showRegions ? pick(await regionsOf(ctx, locale), data.regionIds) : [],
  };
}
