import type { CmsClient } from '@bluepax/cms-client';
import { describe, expect, it, vi } from 'vitest';
import { viewOf } from './content.ts';

describe('viewOf of the list pages', () => {
  const route = (type: string) =>
    ({ status: 200, type, route: type, id: null, locale: 'en', slug: '', path: '/en/x' }) as never;
  const list = { title: 'All posts' };
  const getListPage = vi.fn(async () => list);
  const listPosts = vi.fn(async ({ page }: { page: number }) => ({ items: [{}], page }));
  const listPostCategories = vi.fn(async () => ({ items: [{}], page: 2 }));
  const client = { getListPage, listPosts, listPostCategories } as unknown as CmsClient;

  it('lists all posts and all categories, on the page of the address', async () => {
    expect(await viewOf(client, route('postList'), 3, new URLSearchParams())).toMatchObject({
      kind: 'postList',
      list,
    });
    expect(getListPage).toHaveBeenLastCalledWith('postList', {
      locale: 'en',
      listPage: 3,
      listPageSize: 10,
    });
    expect(listPosts).toHaveBeenLastCalledWith({ locale: 'en', page: 3, pageSize: 10 });
    expect(await viewOf(client, route('postCategoryList'), 2, new URLSearchParams())).toMatchObject(
      { kind: 'postCategoryList', list },
    );
    expect(getListPage).toHaveBeenLastCalledWith('postCategoryList', {
      locale: 'en',
      listPage: 2,
      listPageSize: 24,
    });
    expect(listPostCategories).toHaveBeenLastCalledWith({ locale: 'en', page: 2, pageSize: 24 });
  });

  it('answers 404 for a content type it does not know', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(
      viewOf(client, route('somethingNew'), 1, new URLSearchParams()),
    ).rejects.toMatchObject({ status: 404 });
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });
});

describe('viewOf of a catalog type page', () => {
  const catalog = { categories: [{ slug: 'pumps', path: '/en/products/pumps' }] };
  const route = { status: 200, type: 'catalogType', locale: 'en', slug: 'products' } as never;
  const view = async (query: string) => {
    const listCatalogItems = vi.fn(async () => ({ items: [{}], page: 2 }));
    const client = {
      listCatalogCategories: async () => catalog,
      listCatalogItems,
    } as unknown as CmsClient;
    const shown = await viewOf(client, route, 2, new URLSearchParams(query));
    return { shown, listCatalogItems };
  };

  it('lists the categories, whatever the address has besides filters', async () => {
    for (const query of ['', 'page=2', 'sort=name', 'sort=name&page=2', 'q=&page=2', 'utm=x']) {
      const { shown, listCatalogItems } = await view(query);
      expect(shown, query).toEqual({ kind: 'catalogType', catalog, items: null });
      expect(listCatalogItems, query).not.toHaveBeenCalled();
    }
  });

  it('lists the matching items for a filter, on its page', async () => {
    for (const query of ['q=a100&page=2', 'brand=acme', 'spec.material=steel', 'spec.flow.min=3']) {
      const { listCatalogItems } = await view(query);
      expect(listCatalogItems, query).toHaveBeenCalledWith(
        'products',
        expect.objectContaining({ locale: 'en', page: 2 }),
      );
    }
  });
});

describe('viewOf on page N of a list', () => {
  const ROUTES = {
    postList: 'getListPage',
    postCategoryList: 'getListPage',
    postCategory: 'listPostCategories',
    tag: 'listTags',
    author: 'getAuthor',
    catalogCategory: 'listCatalogCategories',
  } as const;
  /** A client whose lists have two pages, and the query each call got. */
  function cms() {
    const calls: Record<string, object[]> = {};
    const record = (name: string, answer: (query: { page?: number }) => unknown) =>
      vi.fn(async (...args: object[]) => {
        const query = args.at(-1) as { page?: number };
        (calls[name] ??= []).push(query);
        return answer(query);
      });
    const list = ({ page = 1 }: { page?: number }) => ({ items: page > 2 ? [] : [{}], page });
    const client = {
      getListPage: record('getListPage', () => ({})),
      getAuthor: record('getAuthor', () => ({})),
      listTags: record('listTags', list),
      listPostCategories: record('listPostCategories', list),
      listCatalogCategories: record('listCatalogCategories', () => ({ categories: [{}] })),
      listPosts: record('listPosts', list),
      listCatalogItems: record('listCatalogItems', list),
    } as unknown as CmsClient;
    return { client, calls };
  }
  const route = (type: string) =>
    ({ status: 200, type, locale: 'en', slug: 'x', catalogType: 'products' }) as never;

  it.each(Object.entries(ROUTES))('asks for the seo of that page: %s', async (type, method) => {
    const { client, calls } = cms();
    await viewOf(client, route(type), 2, new URLSearchParams('page=2&utm_source=test&gclid=x'));
    expect(calls[method]).toContainEqual(expect.objectContaining({ listPage: 2 }));
    expect(JSON.stringify(calls)).not.toContain('utm');
  });

  it.each(Object.keys(ROUTES))('answers 404 after the last page: %s', async (type) => {
    await expect(
      viewOf(cms().client, route(type), 3, new URLSearchParams('page=3')),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('keeps an empty list a page', async () => {
    const empty = { ...cms().client, listPosts: async () => ({ items: [], page: 1 }) } as never;
    await expect(viewOf(empty, route('tag'), 1, new URLSearchParams())).resolves.toBeTruthy();
  });

  it('leaves the seo of a filtered or sorted category as that of the category', async () => {
    for (const query of ['q=a100', 'brand=acme', 'spec.material=steel', 'sort=name']) {
      const { client, calls } = cms();
      await viewOf(client, route('catalogCategory'), 2, new URLSearchParams(`${query}&page=2`));
      expect(calls.listCatalogCategories, query).toEqual([{ locale: 'en', slug: 'x' }]);
    }
  });
});
