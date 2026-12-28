import type { CmsClient } from '@bluepax/cms-client';
import { describe, expect, it, vi } from 'vitest';
import { viewOf } from './content.ts';

describe('viewOf of the list pages', () => {
  const route = (type: string) =>
    ({ status: 200, type, route: type, id: null, locale: 'en', slug: '', path: '/en/x' }) as never;
  const list = { title: 'All posts' };
  const getListPage = vi.fn(async () => list);
  const listPosts = vi.fn(async () => ({ items: [], total: 0 }));
  const listPostCategories = vi.fn(async () => ({ items: [], total: 0 }));
  const client = { getListPage, listPosts, listPostCategories } as unknown as CmsClient;

  it('lists all posts and all categories, on the page of the address', async () => {
    expect(await viewOf(client, route('postList'), 3, new URLSearchParams())).toMatchObject({
      kind: 'postList',
      list,
    });
    expect(getListPage).toHaveBeenLastCalledWith('postList', { locale: 'en' });
    expect(listPosts).toHaveBeenLastCalledWith({ locale: 'en', page: 3, pageSize: 10 });
    expect(await viewOf(client, route('postCategoryList'), 2, new URLSearchParams())).toMatchObject(
      { kind: 'postCategoryList', list },
    );
    expect(getListPage).toHaveBeenLastCalledWith('postCategoryList', { locale: 'en' });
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
    const listCatalogItems = vi.fn(async () => ({ items: [], total: 0 }));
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
