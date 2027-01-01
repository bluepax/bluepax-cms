// `GET /list-pages/{type}` (docs/spec/README.md chapter 17; docs/adr/0069): the page of all posts
// and the page of all post categories — title, description, address and `seo`. What they list
// comes from `/posts` and `/post-categories`. A language has the page while there is something to
// list in it and the route template is not empty.
import type { ListPage } from '@bluepax/cms-client/contract';
import { isListRoute, type ListRouteKind } from '@bluepax/presets';
import { contentAddresses, listRef } from '../content/routes.ts';
import { emptySeo } from '../content/seo.ts';
import { readSeoData, type SeoData } from '../modules/seo/settings.ts';
import { listingPage } from './listing.ts';
import { notFound, requestLocale, type DeliveryContext } from './context.ts';
import type { HandlerResult } from './operations.ts';
import { compact } from './posts.ts';
import { buildSeo, PublisherCache, websiteNode } from './seo.ts';

/** Titles while none is entered in “SEO → 全局默认”: Chinese, and English for every other language. */
const TITLES: Readonly<Record<ListRouteKind, { zh: string; en: string }>> = {
  postList: { zh: '全部文章', en: 'All posts' },
  postCategoryList: { zh: '全部分类', en: 'All categories' },
};

export function defaultListTitle(type: ListRouteKind, locale: string): string {
  return TITLES[type][/^zh(-|$)/i.test(locale) ? 'zh' : 'en'];
}

/** The title and description of a list page in a language; the description may be empty. */
export function listPageTexts(
  settings: SeoData<'seo.lists'>,
  type: ListRouteKind,
  locale: string,
): { title: string; description: string } {
  const { title, description } = settings[type];
  return {
    title: title[locale] || defaultListTitle(type, locale),
    description: description[locale] ?? '',
  };
}

export async function getListPage(
  ctx: DeliveryContext,
  type: string,
  params: URLSearchParams,
): Promise<HandlerResult> {
  const locale = requestLocale(ctx, params.get('locale'));
  if (!isListRoute(type)) throw notFound('list page');
  const alternates = await contentAddresses(ctx.db, ctx.routing, listRef(type));
  const path = alternates[locale];
  if (path === undefined) throw notFound('list page');
  const { title, description } = listPageTexts(
    await readSeoData(ctx.db, 'seo.lists'),
    type,
    locale,
  );
  const body: ListPage = {
    type,
    locale,
    title,
    description,
    path,
    seo: await buildSeo(ctx, new PublisherCache(ctx), {
      type,
      locale,
      path,
      alternates,
      listing: await listingPage(ctx, listRef(type), params),
      title,
      description,
      seo: emptySeo(),
      image: null,
      jsonLd: () =>
        compact({
          '@type': 'CollectionPage',
          name: title,
          description: description || undefined,
          isPartOf: websiteNode(ctx, locale),
        }),
    }),
  };
  return { body };
}
