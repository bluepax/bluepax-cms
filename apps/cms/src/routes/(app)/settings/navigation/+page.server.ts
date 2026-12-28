import { LIST_ROUTE_KINDS } from '@bluepax/presets';
import { requirePermission } from '#lib/server/guard.ts';
import { instanceSettings } from '#lib/server/instance.ts';
import { localizedText, navItemInput, text } from '#lib/server/modules/site/forms.ts';
import { catalogItemOptions, catalogOptions } from '#lib/server/modules/catalog/references.ts';
import {
  createNavItem,
  deleteNavItem,
  listNav,
  NAV_MAX_DEPTH,
  updateNavItem,
  type NavMenu,
} from '#lib/server/modules/site/navigation.ts';
import { pageOptions } from '#lib/server/modules/pages/pages.ts';
import { postOptions } from '#lib/server/modules/posts/posts.ts';
import { termOptions } from '#lib/server/modules/posts/terms.ts';
import { contentLanguages, readSiteData, saveFooter } from '#lib/server/modules/site/settings.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import { SITE_PERMISSION, siteAction } from '#lib/server/site-actions.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
  const user = requirePermission(locals, SITE_PERMISSION);
  const db = getDatabase();
  // Catalog targets can be picked while the catalog module is on (docs/adr/0040).
  const withCatalog = !user.inactiveModules?.has('catalog');
  const [header, footer, footerText, pages, categories, posts, catalog, items, config] =
    await Promise.all([
      listNav(db, 'header'),
      listNav(db, 'footer'),
      readSiteData(db, 'site.footer'),
      pageOptions(db),
      termOptions(db, 'category'),
      postOptions(db),
      withCatalog ? catalogOptions(db) : { types: [], categories: [] },
      withCatalog ? catalogItemOptions(db) : [],
      instanceSettings(db),
    ]);
  return {
    menus: { header, footer },
    footerText: footerText.text,
    maxDepth: NAV_MAX_DEPTH,
    pages,
    categories,
    posts,
    catalog: { ...catalog, items },
    // The pages of all posts and of all categories; a page without a template is switched off.
    lists: LIST_ROUTE_KINDS.map((type) => ({
      type,
      offered: config.frontend.routes[type] !== '',
    })),
  };
};

const languages = async () => (await contentLanguages(getDatabase())).codes;
const itemForm = (form: FormData) => `nav:${text(form, 'item')}`;

export const actions: Actions = {
  create: (event) =>
    siteAction(
      event,
      (form) => `nav:new:${text(form, 'menu')}`,
      async (form, actor) =>
        createNavItem(
          getDatabase(),
          text(form, 'menu') as NavMenu,
          navItemInput(form, await languages()),
          actor,
        ),
    ),
  update: (event) =>
    siteAction(event, itemForm, async (form, actor) =>
      updateNavItem(
        getDatabase(),
        text(form, 'item'),
        navItemInput(form, await languages()),
        actor,
      ),
    ),
  delete: (event) =>
    siteAction(event, itemForm, (form, actor) =>
      deleteNavItem(getDatabase(), text(form, 'item'), actor),
    ),
  footer: (event) =>
    siteAction(event, 'footer', async (form, actor) =>
      saveFooter(getDatabase(), { text: localizedText(form, 'text', await languages()) }, actor),
    ),
};
