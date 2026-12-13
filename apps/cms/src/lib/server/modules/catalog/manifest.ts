import { defineModule } from '@bluepax/core';

/** Create items and language versions, edit them, submit them for review, copy them. */
export const CATALOG_EDIT = 'catalog.edit';
/** Publish, take offline and schedule items. */
export const CATALOG_PUBLISH = 'catalog.publish';
/** Delete a language version or a whole item. */
export const CATALOG_DELETE = 'catalog.delete';
/** Create, edit and delete categories. */
export const CATALOG_CATEGORIES = 'catalog.categories';
/** Define catalog types, the spec dictionary and the brand dictionary: settings, admins only. */
export const CATALOG_MANAGE = 'catalog.manage';

// catalog module (chapter 3; chapter 4; docs/adr/0037), optional: catalog types, categories,
// items with spec values, the spec and brand dictionaries. Editors have the content actions; the
// definitions are for admins. Items are published per language through working copies like
// posts. Delivery endpoints, blocks, routes and webhook events follow with the delivery item
// (docs/adr/0034, item 4).
export const catalogModule = defineModule({
  id: 'catalog',
  version: '1.0.0',
  // Covers, galleries, downloads, logos and OG images are media items (docs/adr/0008).
  dependsOn: ['media'],
  migrations: 'catalog',
  permissions: [
    { name: CATALOG_EDIT, kind: 'content' },
    { name: CATALOG_PUBLISH, kind: 'content' },
    { name: CATALOG_DELETE, kind: 'content' },
    { name: CATALOG_CATEGORIES, kind: 'content' },
    { name: CATALOG_MANAGE, kind: 'settings' },
  ],
  // One entry "目录": it opens the first section the user may use (see adminMenu), so a role
  // with only the categories, or only the definitions, still finds its pages.
  menu: [
    { label: 'nav_catalog', href: '/catalog', permission: CATALOG_EDIT },
    { label: 'nav_catalog', href: '/catalog/categories', permission: CATALOG_CATEGORIES },
    { label: 'nav_catalog', href: '/catalog/types', permission: CATALOG_MANAGE },
  ],
});
