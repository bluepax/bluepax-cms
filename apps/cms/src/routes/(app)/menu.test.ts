// Chapter 4 and 28: the default editor role holds content permissions only. Its admin menu
// (manifests filtered by permission, as the (app) layout builds it) shows the content modules
// and never settings, tokens ("接入与 API") or users; storage settings are not a menu item.
import { describe, expect, it } from 'vitest';
import { registry } from '#lib/server/modules.ts';
import { can } from '#lib/server/modules/users/auth.ts';
import { adminMenu } from '#lib/server/menu.ts';
import { defaultEditor, testUser } from '#lib/server/testing.ts';

describe('default editor role', () => {
  const editor = defaultEditor();

  it('holds the content permissions of the content modules and nothing else', () => {
    expect([...editor.permissions]).toEqual([
      'ai.use',
      'catalog.categories',
      'catalog.delete',
      'catalog.edit',
      'catalog.publish',
      'inquiries.delete',
      'inquiries.edit',
      'inquiries.export',
      'inquiries.view',
      'insights.view',
      'media.edit',
      'pages.delete',
      'pages.edit',
      'pages.publish',
      'posts.authors',
      'posts.delete',
      'posts.edit',
      'posts.publish',
      'posts.taxonomy',
      'seo.edit',
    ]);
    for (const module of registry.all()) {
      for (const p of module.permissions ?? []) {
        if (p.kind === 'settings') expect(can(editor, p.name), p.name).toBe(false);
      }
    }
  });

  it('sees only the content modules in the menu', () => {
    const menu = adminMenu(editor, registry.all()).map((item) => item.href);
    expect(menu).toEqual([
      '/media',
      '/pages',
      '/posts',
      '/catalog',
      '/inquiries',
      '/seo',
      '/insights',
      '/ai/writing',
    ]);
  });

  it('leads a role with part of the catalog to the section it may open', () => {
    // One "目录" entry whatever the role holds: the items for editors, the categories for a role
    // with only `catalog.categories`, the definitions for one with only `catalog.manage`.
    const hrefs = (permissions: string[]) =>
      adminMenu(testUser('custom', permissions), registry.all()).map((item) => item.href);
    expect(hrefs(['catalog.categories'])).toEqual(['/catalog/categories']);
    expect(hrefs(['catalog.manage'])).toEqual(['/catalog/types']);
    expect(hrefs(['catalog.edit', 'catalog.categories', 'catalog.manage'])).toEqual(['/catalog']);
    expect(hrefs(['catalog.publish'])).toEqual([]);
    // The same for "文章": categories and tags, or authors, without the posts themselves.
    expect(hrefs(['posts.taxonomy'])).toEqual(['/posts/categories']);
    expect(hrefs(['posts.authors'])).toEqual(['/posts/authors']);
    expect(hrefs(['posts.edit', 'posts.taxonomy', 'posts.authors'])).toEqual(['/posts']);
    expect(hrefs(['posts.publish'])).toEqual([]);
    expect(adminMenu(testUser('admin', []), registry.all()).map((item) => item.label)).toSatisfy(
      (labels: string[]) => new Set(labels).size === labels.length,
    );
  });
});
