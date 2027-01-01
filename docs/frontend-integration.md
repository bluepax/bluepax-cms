# Frontend integration guide

English | [简体中文](frontend-integration.zh-CN.md)

BluePax CMS renders no public page: you build the site's frontend, and it reads its content from
the CMS's APIs. This guide goes through everything a frontend has to do, in order, with the SDK
[`@bluepax/cms-client`](../packages/cms-client/README.md).

- The code is TypeScript with the standard `Request` and `Response`, not tied to a framework. The
  complete, runnable example is [`examples/minimal-site`](../examples/minimal-site/README.md)
  (SvelteKit); each section names the files to look at.
- Other stacks generate a client from the OpenAPI document, `GET /api/delivery/v1/openapi.json`
  (no token needed). Every SDK method here is one endpoint; the
  [SDK's README](../packages/cms-client/README.md) has the table.
- How the CMS itself is built is in the [architecture overview](architecture.md). The rules come
  from part three (chapters 15–20) of the [specification](spec/README.md) (in Chinese).

## The whole picture

```mermaid
sequenceDiagram
  participant V as Visitor
  participant F as Frontend (your server)
  participant C as CMS
  V->>F: GET /en/blog/hello
  F->>C: GET /routes/resolve?path=/en/blog/hello
  C-->>F: 200 · post · slug=hello · locale=en
  F->>C: GET /posts/hello?locale=en
  C-->>F: the post and its seo
  F-->>V: rendered HTML
  Note over C,F: when content changes
  C->>F: Webhook with the affected paths
  F->>F: drop the cache of those paths
```

Three rules hold throughout:

1. **Call the CMS from the server only.** The Delivery Token, the form key and the secrets must
   never reach a browser. The SDK refuses to run in a browser environment.
2. **The CMS decides about addresses.** The frontend keeps no table of what lives where: it hands
   the requested path to the CMS and renders, redirects or answers 404 / 410 as it is told.
3. **Skip what you do not know.** The v1 APIs only add fields. Ignore and log an unknown block
   type, webhook event or field; do not fail.

The checklist:

- [ ] Register the frontend in the CMS and get the credentials (section 1)
- [ ] Install the SDK and create the client (section 2)
- [ ] Site settings, languages and navigation (section 3)
- [ ] Resolve paths and render pages, posts and the catalog (sections 4 and 5)
- [ ] `<head>` and JSON-LD (section 6)
- [ ] Sitemap, robots.txt, llms.txt, RSS, 404 reports, crawler visits and 301 hits (section 7)
- [ ] Caching and webhooks (section 8)
- [ ] Previews (section 9)
- [ ] Site search (section 10)
- [ ] The inquiry form (section 11, with the `inquiries` module)
- [ ] Tracking code (section 12, with the `tracking` module)
- [ ] The visitor's real address (section 13, required for the inquiry form)

## 1. Register the frontend and get the credentials

As an admin, open "Integration & API" (接入与 API) in the CMS:

| What you do                                             | What you get                                             | Frontend environment variable (example) |
| ------------------------------------------------------- | -------------------------------------------------------- | --------------------------------------- |
| Enter the **frontend base URL**                         | The CMS builds canonical, sitemap and other URLs from it | —                                       |
| Issue a **Delivery Token**                              | The credential for reading content, shown once           | `BLUEPAX_DELIVERY_TOKEN`                |
| Create the **form key** (optional)                      | The credential for submitting inquiries, shown once      | `BLUEPAX_FORM_KEY`                      |
| Enter the **webhook URL**, create its secret (optional) | The secret that verifies what the CMS posts              | `BLUEPAX_WEBHOOK_SECRET`                |
| Create the **preview secret** (optional)                | The secret that signs preview links, shown once          | `BLUEPAX_PREVIEW_SECRET`                |

You also need `BLUEPAX_CMS_URL`: the public URL of the CMS (not of the frontend). A frontend on the
same server or network may use the CMS's internal address instead (such as a container name); only
your server uses it. Never put it into pages or the CSP: take the media hosts from
`site.mediaOrigin`.

- A Delivery Token has two scopes by default: `delivery:read` (content) and `events:write` (404
  reports, crawler visits and 301 hits).
- An instance serves one frontend. To rotate the token, issue a new one, switch the frontend, then
  revoke the old one. A new form key stops the old one at once.
- The webhook URL is normally the frontend's public address. For an internal one (the frontend's
  container name, say, or `localhost`), switch on "Allow private addresses" on the same page.
- How to put the frontend into a container, on the same server as the CMS, is in the deployment
  guide: [A frontend in a container](../deploy/README.md#a-frontend-in-a-container).

## 2. Install the SDK and create the client

```bash
pnpm add @bluepax/cms-client
```

The package shares its version number with the CMS: install the version of the CMS you run
(`GET /api/health` shows it). It brings the block schema package `@bluepax/cms-blocks` of the same
version along. It needs Node.js 22 or later and also runs in edge runtimes with the web standard
APIs.

Create one client per process, in a file only server code can import:

```ts
// src/lib/server/cms.ts
import { createCmsClient, memoryCache } from '@bluepax/cms-client';

export const cache = memoryCache({ maxEntries: 1000 });

export const cms = createCmsClient({
  baseUrl: process.env.BLUEPAX_CMS_URL!, // the CMS, not the frontend
  token: process.env.BLUEPAX_DELIVERY_TOKEN!,
  cache, // reuses responses by ETag
  staleIfError: true, // cached bodies while the CMS is unreachable
  onStale: ({ url, error }) => console.warn(`[cms] ${error.code}: serving the cached ${url}`),
});
```

Every failure is thrown as a `CmsError`; test for it with `isCmsError()` and look at its `kind`:

```ts
import { isCmsError } from '@bluepax/cms-client';

/** Turns a CMS error into the frontend's HTTP status. */
export function statusOf(error: unknown): { status: number; retryAfter?: number } {
  if (!isCmsError(error)) return { status: 500 };
  if (error.kind === 'not_found') return { status: 404 };
  if (error.kind === 'gone') return { status: 410 };
  // Unreachable, timed out, failing or rate limited: 503, and say when to try again.
  if (['network', 'timeout', 'server', 'rate_limited'].includes(error.kind)) {
    return { status: 503, retryAfter: error.retryAfter ?? 30 };
  }
  return { status: 500 }; // unauthorized / forbidden: check the token
}
```

> In the example: `src/lib/server/cms.ts`, `src/lib/server/content.ts` (`cmsFailure`).

## 3. Site settings, languages and navigation

`getSite({ locale })` gives what the whole site needs; every page's layout starts with it:

```ts
import { cms } from './cms.ts';

const site = await cms.getSite({ locale: 'en' }); // without a locale: the primary language

site.name; // the site's name
site.locale; // the language of the texts in this response
site.languages.primary; // the primary language
site.languages.content; // [{ code: 'en', dir: 'ltr' }, { code: 'ar', dir: 'rtl' }]
site.navigation.header; // header menu: { label, href, newTab, children }[]
site.navigation.footer; // footer menu
site.branding.logo; // the logo (a media object, or null)
site.contact; // { email, phone }
site.frontend.routes; // route templates, see section 4
site.catalogTypes; // enabled catalog types and their addresses (catalog module)
site.inquiryForm; // the inquiry form, see section 11 (null while the module is off)
site.tracking; // tracking settings, see section 12 (null while the module is off)
site.verification; // search engines' site verification tags: [{ name, content }]
site.mediaOrigin; // where media files are served from, for your CSP
```

- **Languages.** Every route template starts with `{locale}`, so the first path segment is the
  language. Call `getSite` with it; when it is no valid language the API answers `invalid_locale`,
  and you fall back to the primary language. Set `lang` and `dir` of `<html>` from the current
  language (`dir: 'rtl'` is a right-to-left script).
- **Navigation.** A menu item's `href` is already the address in this language: use it as it is.
  An item whose `href` is `null` is a heading. The CMS leaves out items whose target is not
  published in the language. An item may also lead to the page of all posts or of all categories
  (see section 4).
- **Language switcher.** The result of `resolveRoute()` has `alternates`: the address of the same
  content in every language it is published in.

> In the example: `src/routes/+layout.server.ts`, `src/lib/server/content.ts` (`siteFor`).

### Dates and times: UTC in, the visitor's time out

The CMS stores and delivers every time in UTC (ISO 8601, e.g. `2026-11-25T23:30:00Z`). It has no time
zone for the site: whoever reads the page decides which clock it is shown on. Convert in the
browser, which knows the zone of its device:

1. **The server renders UTC**, inside `<time datetime="…">` with the untouched value of the API. The
   HTML is then the same for everybody, so it can be cached by a CDN, and crawlers read an exact
   time.
2. **The browser writes the text again** once the page has loaded, in the zone of
   `Intl.DateTimeFormat().resolvedOptions().timeZone`:

```ts
const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

for (const element of document.querySelectorAll<HTMLTimeElement>('time[datetime]')) {
  element.textContent = new Intl.DateTimeFormat(document.documentElement.lang, {
    dateStyle: 'long',
    timeZone,
  }).format(new Date(element.dateTime));
}
```

- Put it in a small script file of the site (`defer`), so a strict Content-Security-Policy needs no
  exception. If your framework hydrates the page, do it **after** that (`onMount`, `useEffect`), never
  while rendering: the first render in the browser has to match the server's HTML.
- Where the time of day matters, show the zone as well (`timeZoneName: 'short'`).
- Leave JSON-LD, the sitemap and RSS in UTC, as the CMS delivers them.
- **Do not guess the zone from the IP address.** A VPN or a mobile network puts the visitor
  somewhere else, a page rendered per visitor cannot be cached, and looking addresses up at a third
  party gives it your visitors' addresses. The geolocation API asks for a permission no date is
  worth. The browser's zone needs neither and is the one the visitor's own clock shows.

> In the example: `static/local-time.js`, `src/lib/components/LocalTime.svelte`.

`GET /site` had a `timezone` field up to 1.3; 1.4 has removed it. A frontend that still reads it keeps
working: the value is `undefined`, and `Intl` then takes the time zone of the frontend's server
(UTC in most containers). With `@bluepax/cms-client` 1.4 the field is gone from the types as well, so
the type check names every place to change.

## 4. Resolve paths: one route for every address

A frontend needs a single catch-all route. Whatever path a visitor asks for, it first asks the CMS
what that is:

```ts
import { cms } from './cms.ts';

export async function handle(url: URL): Promise<Response> {
  const route = await cms.resolveRoute(url.pathname);

  if (route.status === 301) {
    // An old address after a slug change, or an entry of the redirect table (maybe another site).
    return new Response(null, { status: 301, headers: { Location: route.location } });
  }
  if (route.status === 410) return new Response('Gone', { status: 410 }); // deleted for good
  if (route.status !== 200) return new Response('Not found', { status: 404 });

  // route.type says what it is; route.slug and route.locale fetch it.
  switch (route.type) {
    case 'page':
      return render(await cms.getPage(route.slug, { locale: route.locale }));
    case 'post':
      return render(await cms.getPost(route.slug, { locale: route.locale }));
    case 'catalogItem':
      return render(
        await cms.getCatalogItem(route.catalogType!, route.slug, { locale: route.locale }),
      );
    default:
      // The other types are in the table below. Answer 404 for a type you do not know: a newer
      // CMS may have more of them.
      return new Response('Not found', { status: 404 });
  }
}

declare function render(content: unknown): Response;
```

`resolveRoute()` always resolves and never throws a 404; `status` is 200, 301, 410 or 404.

| `route.type`       | What it is               | How to get the content                                                                 |
| ------------------ | ------------------------ | -------------------------------------------------------------------------------------- |
| `page`             | A block page (also home) | `getPage(slug, { locale })`                                                            |
| `post`             | A post                   | `getPost(slug, { locale })`                                                            |
| `postList`         | All posts                | `getListPage('postList', { locale })` + `listPosts({ locale, page })`                  |
| `postCategoryList` | All post categories      | `getListPage('postCategoryList', { locale })` + `listPostCategories({ locale, page })` |
| `postCategory`     | A post category page     | `listPostCategories({ locale, slug })` + `listPosts({ locale, category: slug })`       |
| `tag`              | A tag page               | `listTags({ locale, slug })` + `listPosts({ locale, tag: slug })`                      |
| `author`           | An author page           | `getAuthor(slug, { locale })` + `listPosts({ locale, author: slug })`                  |
| `catalogType`      | A catalog type page      | `listCatalogCategories(slug, { locale })`                                              |
| `catalogCategory`  | A category page          | `listCatalogItems(route.catalogType, { locale, category: slug })`                      |
| `catalogItem`      | A catalog item page      | `getCatalogItem(route.catalogType, slug, { locale })`                                  |

- Lists are paged with `page` and `pageSize` (20 by default, 100 at most) and return `items` and
  `total`.
- A list with several pages also tells the CMS which page it shows: see "Lists with several pages" below.
- Content objects carry their `path`: use it for links. When you do have to build an address,
  `routePath(site.frontend.routes.post, { locale, slug })` fills a template.
- The CMS settles trailing slashes and letter case with a 301; the frontend need not.
- When a 301 leads to a path of your own site, keep the visitor's query; `redirectTarget()` in
  the example does that.

### Lists with several pages

Page 2 of a list is a page of its own for search engines: its canonical address, hreflang, `og:url` and JSON-LD must say
`?page=2`, or the posts only it links to are found late or never. The CMS writes all of these, but only the frontend knows
which page it shows and how many entries it puts on one. Pass both with the request that returns the `seo` object:

```ts
import type { CmsClient } from '@bluepax/cms-client';

const POSTS_PER_PAGE = 10;

export async function blogPage(cms: CmsClient, locale: string, url: URL) {
  const page = Math.max(1, Number.parseInt(url.searchParams.get('page') ?? '1', 10) || 1);
  const [list, posts] = await Promise.all([
    cms.getListPage('postList', { locale, listPage: page, listPageSize: POSTS_PER_PAGE }),
    cms.listPosts({ locale, page, pageSize: POSTS_PER_PAGE }),
  ]);
  // A page after the last one does not exist.
  if (page > 1 && posts.items.length === 0) return null; // answer 404
  return { seo: list.seo, posts };
}
```

- `getListPage`, `getAuthor`, `listPostCategories` and `listTags` (with `slug`) and `listCatalogCategories` take the two
  parameters. For the catalog they mean the page of a category's items when you pass `slug`, and of the type's items
  when you do not.
- `listPageSize` must be the `pageSize` you list with: it decides which languages have that page, and so which ones hreflang
  names.
- The address is the page's own plus `?page=N`; page 1 has no number. Use the parameter name `page` in your links. Other
  parameters of the visitor's address (`utm_source` and the like) never get into these addresses.
- Leave both out while a catalog list is filtered or sorted: such an address keeps pointing at the plain first page.
- A canonical address an editor entered wins over all of this.
- Link the pages with plain `<a href>` links, so that crawlers can follow them.

### List pages: all posts and all categories

`/{locale}/blog` (all posts) and `/{locale}/blog/category` (all categories) belong to no single
piece of content, so `resolveRoute()` gives them `id: null` and an empty `slug`.
`getListPage(type, { locale })` returns the page's `title`, `description`, `path` and `seo` (for the
`<head>`, as in section 6); what the page lists still comes from `listPosts()` and
`listPostCategories()`, page by page.

- Editors enter the title and the description per language under SEO → Defaults. Without a title
  the page is called "All posts" or "All categories" ("全部文章" and "全部分类" in Chinese).
- A language without a published post (or without a category) does not have the page: it answers
  404, is not in the sitemap, and menus leave its item out.
- Two templates under Settings → Frontend set the addresses. **Clear the template of a page your
  frontend does not have**; otherwise the CMS puts the address in the sitemap and in llms.txt, and
  visitors and search engines find an error page there.

> **Upgrading the CMS from 1.1.2 or earlier** switches both pages on, at addresses taken from your
> templates for posts and categories. If your frontend does not have the pages yet, clear the "All
> posts" and "All post categories" templates under Settings → Frontend right after the upgrade, and
> fill them in again when it does. With the newer SDK the `id` in the result of `resolveRoute()` and
> in the target of a menu item may be `null`, so a TypeScript frontend may need one more check.

> In the example: `src/routes/[...path]/+page.server.ts`, `src/lib/server/content.ts` (`viewOf`),
> `src/lib/components/PostListView.svelte`, `src/lib/components/CategoryListView.svelte`.

## 5. Render the content

### Pages and blocks

A page is a list of blocks: each entry of `page.blocks` is `{ id, type, data, html }`. There are
13 standard blocks; write a component for each and dispatch on `type`:

```ts
import { knownBlock, type Page } from '@bluepax/cms-client';

export function renderBlocks(page: Page): string {
  return page.blocks
    .map((raw) => {
      const block = knownBlock(raw); // types the data; null for a type it does not know
      if (!block) {
        console.warn(`[cms] unknown block type ${raw.type} on ${page.path}`);
        return '';
      }
      switch (block.type) {
        case 'hero':
          return `<section class="hero"><h1>${escapeHtml(block.data.title)}</h1></section>`;
        case 'rich-text':
          // html is safe HTML, sanitised by the CMS: output it as it is.
          return `<section class="prose">${block.html.body ?? ''}</section>`;
        // …the other 11: text-media, cards, steps, stats, logos, category-entry, catalog-list,
        // featured-posts, service-network, latest-posts, contact-cta
        default:
          return '';
      }
    })
    .join('\n');
}

declare function escapeHtml(text: string): string;
```

- **What each block's `data` looks like**: see the types of `@bluepax/cms-blocks`
  (`BlockData<'hero'>`) or the JSON Schema files it ships. `cms.getBlockSchemas()` says which
  blocks your instance offers.
- **Media.** A block's `data` holds media IDs only; the media objects are in `page.media[id]`: an
  absolute URL, width and height, `alt` and the derived images in several widths (AVIF and WebP)
  for `<picture>` or `srcset`.
- **Rich text.** A block's `html` has the sanitised HTML by field name; the Tiptap JSON is in
  `data` if you would rather render that. Apart from these `html` fields and JSON-LD, never output
  a text from the CMS as HTML.
- **Data resolved into blocks.** Post blocks carry `posts`, the category entry `categories`, the
  catalog list `items`, the service network its regions and offices, and a hero with a selector
  bar `selector`. The CMS has resolved them already; the frontend makes no further request.

### Posts

`getPost()` gives the title, excerpt, cover, author, categories, tags and publication time; the
body is `bodyHtml` (safe HTML). There are also `keyTakeaways` and `relatedItems` (cards of related
catalog items). List pages use `listPosts()`, which returns summaries without the body.

### The catalog (`catalog` module)

- `site.catalogTypes` lists the enabled catalog types (say "Products" and "Cases") with their
  addresses.
- A category page's filter form can use the API's own parameter names as field names (`brand`,
  `spec.<key>`, `spec.<key>.min`, `spec.<key>.max`, `q`, `sort`);
  `catalogListQuery(url.searchParams)` then turns the address's query into the API's. A filtered
  list is thus a plain address that works without JavaScript:

```ts
import { catalogListQuery } from '@bluepax/cms-client';
import { cms } from './cms.ts';

export async function categoryPage(url: URL, type: string, category: string, locale: string) {
  const { items, total, filters } = await cms.listCatalogItems(type, {
    ...catalogListQuery(url.searchParams),
    locale,
    category,
    page: 1,
    pageSize: 12,
  });
  // filters: the brands and filterable specs in use in this category; build the form from them.
  return { items, total, filters };
}
```

- A filter the list does not have answers `400 invalid_query`; answer 400 yourself.
- While the module is off, the catalog endpoints answer 404 and `site.catalogTypes` is empty.

> In the example: `src/lib/components/blocks/` (a component per block),
> `src/lib/components/catalog/`.

## 6. `<head>` and JSON-LD

Everything with an address (pages, posts, categories, tags, authors, catalog types, categories and
items) carries a `seo` object. The CMS has applied every fallback already, so write it out as it
is (for page 2 and later of a list, ask for it as "Lists with several pages" in section 4 says):

```ts
import { jsonLdScript, type Seo } from '@bluepax/cms-client';

export function head(seo: Seo): string {
  return [
    `<title>${escapeHtml(seo.title)}</title>`,
    `<meta name="description" content="${escapeHtml(seo.description)}">`,
    `<link rel="canonical" href="${escapeHtml(seo.canonical)}">`,
    `<meta name="robots" content="${escapeHtml(seo.robots)}">`,
    ...seo.hreflang.map(
      (a) =>
        `<link rel="alternate" hreflang="${escapeHtml(a.hreflang)}" href="${escapeHtml(a.href)}">`,
    ),
    `<meta property="og:type" content="${seo.og.type}">`,
    `<meta property="og:title" content="${escapeHtml(seo.og.title)}">`,
    `<meta property="og:url" content="${escapeHtml(seo.og.url)}">`,
    seo.og.image ? `<meta property="og:image" content="${escapeHtml(seo.og.image.url)}">` : '',
    // jsonLdScript escapes <, > and &, so the data cannot close the <script> element.
    jsonLdScript(seo.jsonLd),
  ].join('\n');
}

declare function escapeHtml(text: string): string;
```

Also write every entry of `site.verification` into the `<head>` of every page:
`<meta name="…" content="…">`.

> In the example: `src/lib/components/Seo.svelte`.

## 7. Sitemap, robots.txt, llms.txt, RSS, 404s, crawler visits and 301 hits

The CMS sends the **data** of these files; the frontend serves the **files** on its own domain:

```ts
import { rssXml, sitemapIndexXml, sitemapXml } from '@bluepax/cms-client';
import { cms } from './cms.ts';

const origin = 'https://www.example.com';

// /sitemap.xml: the index. You choose each segment's address; here /sitemaps/post-1.xml.
const index = sitemapIndexXml(
  await cms.getSitemapIndex(),
  (segment) => `${origin}/sitemaps/${segment.type}-${segment.page}.xml`,
);

// /sitemaps/post-1.xml: one segment, 5 000 addresses at most, with hreflang alternates.
const segment = sitemapXml(await cms.getSitemapSegment('post', { page: 1 }));
// The pages of all posts and all categories are in the `page` segments, not in one of their own.

// /robots.txt and /llms.txt come finished from the CMS.
const robots = (await cms.getRobots()).text;
const llms = (await cms.getLlms()).text;

// /en/feed.xml: the latest 20 posts of a language.
const feed = rssXml(await cms.getFeed({ locale: 'en' }), { selfUrl: `${origin}/en/feed.xml` });
```

These files may be cached for a few minutes (the example uses 5).

**Report 404s.** Tell the CMS which addresses your frontend answered with 404: admins see them in
the 404 log and add redirects. The token needs the `events:write` scope, and each token may make
120 Event API requests a minute, so collect the reports and send them in batches (100 a call at
most):

```ts
import { cms } from './cms.ts';

await cms.reportEvents([
  { type: 'not_found', path: '/en/old-page', referrer: null, userAgent: 'Mozilla/5.0 …' },
]);
```

Reports are best effort: drop them when they fail, and never let them affect a page. The CMS
stores no IP addresses of 404s.

**Report crawler visits and 301 hits (CMS 1.1 and later).** While the insights module is on, the
dashboards show which AI crawlers and search engines fetch the site and which 301 entries are
still hit. The CMS cannot see your requests, so the frontend reports them with the same batches:

```ts
import { crawlerVisitEvent, createCrawlerMatcher, redirectHitEvent } from '@bluepax/cms-client';

const crawlers = createCrawlerMatcher(cms); // once per process; reads GET /seo/crawlers hourly

// After answering a page request, without making the response wait:
const userAgent = request.headers.get('user-agent');
if (userAgent && (await crawlers.match(userAgent))) {
  queue(crawlerVisitEvent({ path: url.pathname + url.search, status, userAgent, ip }));
}
// After a 301 that resolveRoute() gave:
if (await crawlers.reporting()) queue(redirectHitEvent({ path: url.pathname }));
```

- `match` answers `null` for ordinary visitors, while the module is off and with a CMS older than
  1.1, so nothing is sent then. It never throws.
- `ip` is the visitor's address as section 13 obtains it. The CMS uses it to verify the crawler
  (published address ranges or reverse DNS); a forged User-Agent counts as unverified. The
  addresses are kept for 30 days and shown to admins only; the daily counts carry none.
- Count requests that reach your server. If a CDN caches HTML, cached answers are not counted.
- Only hits of entries of the CMS's redirect table are counted; other paths are ignored.
- Report a hit by what `resolveRoute()` answered, not by the status of your response. Frameworks
  that load data for in-site navigation (SvelteKit's `__data.json`) hand the redirect to the browser
  inside a 200, and a visitor following an old internal link is the hit most worth counting.

> In the example: `src/routes/sitemap.xml/`, `src/routes/sitemaps/[file]/`,
> `src/routes/robots.txt/`, `src/routes/llms.txt/`, `src/routes/[locale]/feed.xml/`,
> `src/lib/server/event-reports.ts` (batching), `src/lib/server/cms.ts` (`reportVisit`),
> `src/hooks.server.ts`.

## 8. Caching and webhooks

There are two caches, each with its own job.

**The SDK's response cache** (`cache` in section 2). Every response of the CMS has an `ETag`. With
a cache the SDK asks conditionally, and unchanged content is a tiny 304 whose body comes from the
cache. With `staleIfError: true`, pages that were cached still render while the CMS is
unreachable; the others answer 503 with `Retry-After`. To share the cache between several frontend
instances, implement `ResponseCache` yourself (`get`, `set`, `delete`; they may be async, e.g.
Redis).

**Your own page cache** (a CDN, the framework's ISR, static generation). This one learns from
webhooks when to refresh. Once the receiving URL is registered under "Integration & API", the CMS
posts a signed JSON whenever content is published, unpublished, deleted or re-addressed, or the
site settings, navigation, redirect table, catalog or regions change. It names the **frontend
paths that are affected**:

```ts
import { verifyWebhook } from '@bluepax/cms-client';

// POST /api/bluepax-webhook
export async function POST(request: Request): Promise<Response> {
  // Pass the raw request: the signature covers the body as received, not a re-serialised one.
  const result = await verifyWebhook(request, { secret: process.env.BLUEPAX_WEBHOOK_SECRET! });
  if (!result.ok) return new Response(result.reason, { status: result.status }); // 400 / 401
  if (result.duplicate) return new Response(null, { status: 204 }); // handled before

  const { event, paths, allPaths } = result.payload;
  try {
    if (event !== 'webhook.test') {
      // allPaths: refresh the whole site; otherwise only the paths named.
      await purge(allPaths ? 'everything' : paths);
    }
  } catch (error) {
    await result.release(); // forget the delivery ID, so the CMS's retry is handled again
    throw error;
  }
  return new Response(null, { status: 204 });
}

declare function purge(what: 'everything' | readonly string[]): Promise<void>;
```

`verifyWebhook()` does three things for you: it compares the signature in constant time, refuses
timestamps more than 5 minutes away, and recognises a delivery ID it has seen in the last 24
hours.

- The events are `content.published`, `content.unpublished`, `content.deleted`,
  `content.slug_changed`, `site.updated`, `redirects.updated`, `catalog.updated`,
  `regions.updated`, `media.replaced`, `media.processed`, `media.origin_changed` and
  `webhook.test`. Most frontends need not tell them apart: `paths` and `allPaths` are enough.
- Answer 2xx to events you do not know. `410` tells the CMS to stop retrying; any other non-2xx
  answer and a timeout (10 seconds) are retried with exponential backoff, 8 times at most.
- With several frontend instances the delivery IDs must be kept in a shared place: pass a `store`
  whose `claim(id, ttlSeconds)` is atomic (e.g. Redis `SET key 1 NX EX <seconds>`).
- When a CDN caches your pages, call its purge API in `purge`; with a framework's on-demand
  regeneration, call that.
- "Integration & API" can send a test event (`webhook.test`) and shows the result of every
  delivery.

> In the example: `src/routes/api/bluepax-webhook/+server.ts`, `src/lib/server/webhook-cache.ts`
> (records which responses each page used and drops just those when a webhook arrives).

## 9. Previews

An editor's "Preview" button opens `/preview?token=…` on the frontend (the link works for an
hour) and shows the working copy that is not published yet. The frontend provides that route:

```ts
import { isCmsError, verifyPreviewToken } from '@bluepax/cms-client';
import { cms } from './cms.ts';

// GET /preview?token=…
export async function preview(url: URL): Promise<Response> {
  const token = url.searchParams.get('token');
  if (!token) return new Response('Missing preview token', { status: 400 });

  // Optional: check the link with the preview secret first and save a request. The CMS checks
  // it again either way.
  const check = await verifyPreviewToken(process.env.BLUEPAX_PREVIEW_SECRET!, token);
  if (!check.ok) return new Response('Invalid or expired preview link', { status: 403 });

  try {
    const result = await cms.getPreview(token); // never cached
    const content =
      result.type === 'page' ? result.page : result.type === 'post' ? result.post : result.item;
    return render(content, {
      'Cache-Control': 'no-store',
      'X-Robots-Tag': 'noindex, nofollow',
    });
  } catch (error) {
    if (isCmsError(error) && ['preview_expired', 'preview_invalid'].includes(error.code)) {
      return new Response('Invalid or expired preview link', { status: 403 });
    }
    throw error;
  }
}

declare function render(content: unknown, headers: Record<string, string>): Response;
```

A preview must be `Cache-Control: no-store` and `noindex`, and must not output tracking code: it
is for editors, not for visitors or search engines.

> In the example: `src/routes/preview/+page.server.ts`.

## 10. Site search

```ts
import { snippetParts } from '@bluepax/cms-client';
import { cms } from './cms.ts';

const { items, total } = await cms.search({
  q: 'release notes',
  locale: 'en',
  page: 1,
  pageSize: 10,
});

for (const hit of items) {
  hit.type; // page, post, postCategory, tag, author, catalogCategory, catalogItem
  hit.path; // the result's address
  hit.title;
  // The matched words of the snippet: output the parts, the matches inside <mark>. The snippet
  // is text, never HTML.
  for (const part of snippetParts(hit.snippet, hit.highlights)) {
    part.match; // true for a matched word
    part.text;
  }
}
```

- It searches what is published in the language and matches every word of `q`. Case and accents
  do not matter; Chinese, Japanese and Korean match by two-character pieces.
- `q` has at most 200 characters and 10 words (`SEARCH_MAX_LENGTH`, `SEARCH_MAX_TERMS`); longer
  queries answer `400 query_too_long`.
- Searches have a limit of their own, 600 a minute per token, and are not kept in the SDK's cache.
- Serve the results page with `noindex` and `Cache-Control: private, no-store`.

> In the example: `src/routes/search/`.

## 11. The inquiry form (`inquiries` module)

The browser posts the form to **your server**, which adds the visitor's IP address and passes the
inquiry on to the CMS with the form key. The form key never reaches the browser.

Admins define the form, and `site.inquiryForm` describes it: `fields` (in order, with labels,
options and limits in the language), `schema` (JSON Schema), `version`, and `turnstileSiteKey`
when Turnstile is set up. Draw the form from `fields` and name the inputs like the fields
(`email`, `message`, `fields.<key>`; a date range has `.from` and `.to`).

```ts
import {
  createInquiryClient,
  inquiryMayHaveArrived,
  readInquiryValues,
  validateInquiry,
} from '@bluepax/cms-client';
import { cms } from './cms.ts';
import { visitorAddress } from './visitor.ts'; // section 13

const inquiries = createInquiryClient({
  baseUrl: process.env.BLUEPAX_CMS_URL!,
  formKey: process.env.BLUEPAX_FORM_KEY!,
});

// POST /inquiry
export async function submit(request: Request, peerAddress: string, locale: string) {
  const data = await request.formData();
  const text = (name: string) => String(data.get(name) ?? '');

  const { inquiryForm } = await cms.getSite({ locale });
  if (!inquiryForm) return { status: 404 as const }; // the module is off

  const values = readInquiryValues(inquiryForm, data);
  // Checking here first saves a round trip; the CMS checks again.
  const errors = validateInquiry(inquiryForm.schema, values);
  if (errors.length > 0) return { status: 422 as const, errors };

  try {
    const result = await inquiries.submit(
      {
        submissionId: text('submissionId'), // a random UUID per form, see below
        formVersion: text('formVersion'), // the version the visitor was shown
        locale,
        values,
        sourceUrl: request.headers.get('referer') ?? request.url,
        honeypot: text('leave-empty'), // an input visitors cannot see; only robots fill it in
        turnstileToken: text('cf-turnstile-response') || null,
      },
      {
        ip: (await visitorAddress(peerAddress, request)) ?? '',
        userAgent: request.headers.get('user-agent'),
      },
    );
    // received: stored. invalid: result.errors has a field and a code each.
    // outdated: the form has changed, read getSite() again and let the visitor fill it in anew.
    // unverified: Turnstile refused the visitor, show the widget again.
    return result;
  } catch (error) {
    // Say "not sent" only when that is certain; otherwise ask the visitor to send it once more.
    return { status: 'error' as const, maybeArrived: inquiryMayHaveArrived(error) };
  }
}
```

Points to get right:

- **Let visitors send a form again safely.** Put a random UUID into a hidden field `submissionId`
  of every form you render, and keep it when you show the form again after an error. The CMS
  stores and announces the same content with the same number once.
- **The hidden field must not look like personal data.** Do not call it `website`, `url` or
  `company`: browsers and password managers fill those in, and real inquiries end up as spam. The
  example uses `leave-empty` with `autocomplete="off"`, `tabindex="-1"` and a few more attributes.
- **`ip` must be the visitor's address**, found as section 13 describes. With the frontend
  server's own address all visitors share one limit (5 per IP in 10 minutes by default) and
  Turnstile's check goes wrong. The CMS answers 400 to a submission without a valid IP.
- **Turnstile.** When `inquiryForm.turnstileSiteKey` is set, show Cloudflare's widget and allow
  `https://challenges.cloudflare.com` in your CSP. Let the widget speak the page's language, not
  the browser's: `turnstileLanguage(locale)` in the example's `src/lib/inquiry.ts` turns a content
  language into a code Turnstile knows (`auto` for a language it does not speak), for the
  widget's `data-language`.
- **Business types.** A form can show different fields per business type;
  `inquiryFieldsFor(form, businessType)` gives the fields of one.
- **What the inquiry is about.** A form opened from a catalog item or an office sends
  `catalogItemId` or `officeId` along.

### Attribution: where visitors come from

An inquiry can carry where the visitor first came from (UTM parameters, landing page, referring
site) and the latest ad click IDs. The SDK parses and encodes; the frontend keeps the state in a
cookie of its own:

```ts
import {
  ATTRIBUTION_DAYS,
  readAttribution,
  updateAttribution,
  writeAttribution,
} from '@bluepax/cms-client';

// On every page request:
export function noteVisit(cookieValue: string | undefined, url: URL, referrer: string | null) {
  const previous = readAttribution(cookieValue);
  const next = updateAttribution(previous, { url, referrer });
  if (!next || next === previous) return null; // nothing changed, no cookie to write
  return {
    value: writeAttribution(next), // URL-encoded already, and always fits into a cookie
    maxAge: ATTRIBUTION_DAYS * 24 * 60 * 60, // 90 days
  };
}

// When an inquiry is sent, pass readAttribution(cookieValue) as `attribution` to
// inquiries.submit().
```

Make the cookie first-party and `HttpOnly`. A response that sets it must be
`Cache-Control: private, no-store`, or a CDN hands one visitor's cookie to others; and let no CDN
cache the first page a visitor lands on past your server, or the source is lost. Where the law
wants consent first, call this only once it is given.

> In the example: `src/routes/inquiry/`, `src/lib/server/inquiry.ts`, `src/lib/inquiry.ts`,
> `src/lib/components/InquiryForm.svelte`.

## 12. Tracking code (`tracking` module)

Admins enter a Google Tag Manager container ID, custom code and the conversion events to switch
on under "Tracking". The CMS only stores them: **outputting them is the frontend's job.**
`site.tracking` (`null` while the module is off) has:

| Field            | What it is                                                                             | What the frontend does                                                                 |
| ---------------- | -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `gtmContainerId` | The GTM container ID, or `null`                                                        | When set: GTM's loader in `<head>` and its `<noscript>` frame at the start of `<body>` |
| `headCode`       | Custom head code                                                                       | Output as it is before `</head>`                                                       |
| `bodyCode`       | Custom body code                                                                       | Output as it is right after `<body>`                                                   |
| `events`         | Conversion events switched on, e.g. `im_click`, `phone_click`, `email_click`, `search` | Push to `dataLayer` for these events only                                              |
| `cspDomains`     | Sources to allow in the CSP (`https://host`)                                           | Add to `script-src`, `img-src`, `connect-src` and `frame-src`                          |

- Custom code is written by admins. The CMS does not sanitise it and the frontend outputs it as
  it is: letting admins run scripts on every page is what the feature is for.
- With a CSP, make a random nonce per response, put it into `script-src` and onto every `<script>`
  tag of the GTM snippet and the custom code.
- Allow `cspDomains` even when there is no container and no custom code. A proxy in front of the
  site may add a script by itself: Cloudflare Web Analytics, for one, is blocked until
  `static.cloudflareinsights.com` is listed.
- Previews output no tracking code and allow none of these hosts: their address holds a token that
  an analytics service would record.
- **Regions.** GTM's script loads from Google's domains. Where most visitors are in a country or
  region that cannot reach Google, GTM does not load and may slow pages down: such a site should
  set no GTM container and put the code of an analytics service that is reachable there into the
  custom code instead. The tracking page of the admin says the same.

> In the example: `src/lib/server/tracking.ts`, `src/hooks.server.ts` (CSP and nonce),
> `static/tracking.js` (conversion events).

## 13. The visitor's real address

An inquiry must tell the CMS the visitor's IP address. A frontend may or may not be behind
Cloudflare; one function of the SDK covers both, by the very rule the CMS itself uses:

- When the address the request came from is in **Cloudflare's official address ranges**, the
  visitor is the address in `CF-Connecting-IP`.
- Otherwise the visitor is that address itself, and a `CF-Connecting-IP` header in the request is
  ignored (whoever connects directly can write anything into it).

```ts
// src/lib/server/visitor.ts
import { createClientAddressResolver } from '@bluepax/cms-client';
import { cms } from './cms.ts';

// Once per process. The ranges come from the CMS through cms.getNetwork() (the CMS reads
// Cloudflare's official list daily) and are kept for an hour.
const resolveVisitor = createClientAddressResolver(cms);

/** peerAddress: where the request came from, as the server knows it. */
export async function visitorAddress(peerAddress: string, request: Request) {
  const { address } = await resolveVisitor({ address: peerAddress, headers: request.headers });
  return address; // the visitor's address; null when the server knows none
}
```

What to pass as `peerAddress` depends on how the frontend is deployed:

| In front of the frontend                                   | Pass as `peerAddress`                                                                                                |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Nothing, or Cloudflare only                                | The connection's remote address (`socket.remoteAddress` in Node.js, `getClientAddress()` in SvelteKit)               |
| A gateway (Caddy, for example), with or without Cloudflare | The one address the gateway writes to `X-Forwarded-For` (SvelteKit: `ADDRESS_HEADER=X-Forwarded-For`, `XFF_DEPTH=1`) |

**Never** pass the request's `CF-Connecting-IP` header as the visitor's address yourself: that is
exactly what this function guards against.

Related functions:

- `createClientAddressResolver(cms)`: the one above. When the CMS cannot be reached, or is an
  older version without `GET /network`, the last ranges read stay in use, at first the ones
  shipped with the SDK (`CLOUDFLARE_RANGES`). It never throws.
- `resolveClientAddress({ address, headers, ranges? })`: the same rule, synchronous and without a
  request; without `ranges` it uses the shipped ones. Use it when you do not want to depend on the
  CMS.
- `cms.getNetwork()`: reads `GET /network` directly and returns `cloudflare.ranges` (a CIDR list),
  `source` (`official` or `builtin`) and `updatedAt`. Use it to cache the ranges yourself or hand
  them to another system, together with `parseRanges()` and `addressInRanges()`.
- Addresses come back in one spelling: `::ffff:192.0.2.1` is `192.0.2.1`.

> In the example: `src/lib/server/cms.ts` (`visitorAddress`), `.env.example` (on
> `ADDRESS_HEADER`).

## Before you go live

- [ ] Neither the page source, the network requests nor the bundled JavaScript in a browser
      contain the token, the form key or a secret.
- [ ] A made-up address answers 404; the old address of deleted published content answers 410;
      after a slug change the old address is a 301 to the new one.
- [ ] A change published in the admin shows on the frontend at once (the webhook works), and the
      delivery log in the admin (choose "All") says it succeeded.
- [ ] `/sitemap.xml` and `/robots.txt` open, and the sitemap `robots.txt` names is on the
      frontend's domain.
- [ ] Previews and search results are `noindex` and `no-store`.
- [ ] On page 2 of a list, canonical, hreflang and `og:url` end in `?page=2`; a page after the last one answers 404.
- [ ] With the CMS stopped, pages visited before still open, and the others answer 503 with
      `Retry-After`.
- [ ] With an inquiry form: send one, and the visitor IP recorded in the admin is your own public
      IP, not the frontend server's or Cloudflare's.
- [ ] Every content language looks right, right-to-left ones included.

## Read on

- The [SDK's README](../packages/cms-client/README.md): every method, every error and all
  helpers.
- [`examples/minimal-site`](../examples/minimal-site/README.md): a minimal frontend that does
  everything in this guide; copy it as a starting point.
- The [deployment guide](../deploy/README.md): the CMS's side of the gateway, inquiries, mail and
  R2.
- Chapters 15–20 of the [specification](spec/README.md) (in Chinese): all the rules of the APIs;
  chapter 25: the defaults and rate limits.
