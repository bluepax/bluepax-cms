# @bluepax/cms-client

[简体中文说明](https://github.com/bluepax/bluepax-cms/blob/main/packages/cms-client/README.zh-CN.md)

The typed SDK of [BluePax CMS](https://github.com/bluepax/bluepax-cms), an open-source (MIT) headless CMS for corporate websites and
blogs. The CMS has an admin interface and APIs only and renders no public page: every site builds
its own frontend, and this package is what that frontend talks to the CMS with.

- `@bluepax/cms-client`: the Delivery API v1 (published content, site settings, addresses, SEO
  data, search), previews, webhook verification, the inquiry form and the visitor's address.
- `@bluepax/cms-client/manage`: the Management API v1, for operations and internal systems.
- The types come from the same Zod schemas the CMS generates its OpenAPI documents from. Other
  stacks generate a client from `GET /api/delivery/v1/openapi.json` instead.

**Server-side only.** The Delivery Token must never reach a browser: create the client in server
code (SvelteKit `+page.server.ts` / `hooks.server.ts`, a Node.js server, an edge function).

## Connect a frontend

1. Run the CMS ([deployment guide](https://github.com/bluepax/bluepax-cms/blob/main/deploy/README.md)) and finish its setup wizard.
2. In the admin under "Integration & API" (接入与 API), enter the frontend's base URL and issue a
   Delivery Token. The form key, the webhook secret and the preview secret come from the same page.
3. Install this package in the frontend, at the version of the CMS: `pnpm add @bluepax/cms-client`.
4. On the server, create the client, read `getSite()` for the languages, navigation and route
   templates, send every address to `resolveRoute()` and render what it names.
5. Add the rest as you need it: SEO files, the webhook endpoint that refreshes your cache, the
   preview route, search, the inquiry form, tracking.

The [frontend integration guide](https://github.com/bluepax/bluepax-cms/blob/main/docs/frontend-integration.md) walks through every
step with code; [`examples/minimal-site`](https://github.com/bluepax/bluepax-cms/tree/main/examples/minimal-site) is a complete
SvelteKit frontend that uses nothing but this package. How the CMS itself is built is described
in the [architecture overview](https://github.com/bluepax/bluepax-cms/blob/main/docs/architecture.md).

## Install

Published on npmjs: [`@bluepax/cms-client`](https://www.npmjs.com/package/@bluepax/cms-client). The
package is public, so no token, `.npmrc` entry or registry setting is needed. It needs Node.js 22
or later.

```bash
pnpm add @bluepax/cms-client
```

The packages share their version numbers with the CMS: install the version of the CMS you run
(`GET /api/health` shows it), e.g. `pnpm add @bluepax/cms-client@1.4.3`. npm and Yarn work the
same way (`npm install @bluepax/cms-client`). It brings `@bluepax/cms-blocks` of the same version
along; add that package yourself only if you import it directly, at the same version. Releases
have the dist-tag `latest`; prereleases, when there are any, `beta`.

Versions published by the release workflow carry npm provenance: the package page shows the commit
and the GitHub Actions run that built them, and `npm audit signatures` verifies it.

## 简体中文

[BluePax CMS](https://github.com/bluepax/bluepax-cms) 是开源（MIT）的 Headless CMS，面向企业官网与博客：只提供管理界面与接口，不渲染公开页面，
前台由每个站点自己实现。本包是前台对接 CMS 用的类型化 SDK（只在服务端使用）。

```bash
pnpm add @bluepax/cms-client
```

请安装与你运行的 CMS 相同的版本（`GET /api/health` 会返回版本号）。完整的中文说明见
[本包的中文说明](https://github.com/bluepax/bluepax-cms/blob/main/packages/cms-client/README.zh-CN.md)与
[前台接入指南](https://github.com/bluepax/bluepax-cms/blob/main/docs/frontend-integration.zh-CN.md)。

## Use

```ts
import { createCmsClient, isCmsError, memoryCache } from '@bluepax/cms-client';

const cms = createCmsClient({
  baseUrl: 'https://cms.example.com', // the CMS, not the frontend
  token: process.env.BLUEPAX_DELIVERY_TOKEN!, // "接入与 API" → Delivery Token
  cache: memoryCache(), // optional: ETag revalidation
  staleIfError: true, // optional: cached bodies while the CMS is unreachable
});

const route = await cms.resolveRoute('/en/blog/hello');
if (route.status === 200 && route.type === 'post') {
  const post = await cms.getPost(route.slug, { locale: route.locale });
}
```

| Method                                                                                | Endpoint                                                                  |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `getSite({ locale })`                                                                 | `GET /site`                                                               |
| `resolveRoute(path)`                                                                  | `GET /routes/resolve` (always resolves; `status` 200 / 301 / 410 / 404)   |
| `getPage(slug, { locale })`                                                           | `GET /pages/{slug}`                                                       |
| `listPosts({ locale, page, pageSize, category, tag, author })`                        | `GET /posts`                                                              |
| `getPost(slug, { locale })`                                                           | `GET /posts/{slug}`                                                       |
| `listPostCategories({ locale, page, pageSize, slug })`                                | `GET /post-categories`                                                    |
| `getListPage(type, { locale })`                                                       | `GET /list-pages/{type}` (title and `seo` of all posts / all categories)  |
| `listTags({ locale, page, pageSize, slug })`                                          | `GET /tags`                                                               |
| `listAuthors({ locale, page, pageSize })`                                             | `GET /authors`                                                            |
| `getAuthor(slug, { locale })`                                                         | `GET /authors/{slug}`                                                     |
| `listRegions({ locale })`                                                             | `GET /regions` (regions module; 404 while it is off)                      |
| `listCatalogCategories(type, { locale, slug })`                                       | `GET /catalog/{type}/categories` (catalog module; 404 while it is off)    |
| `listCatalogItems(type, { locale, page, pageSize, category, brand, specs, q, sort })` | `GET /catalog/{type}/items` (not kept in the cache with `q`)              |
| `getCatalogItem(type, slug, { locale })`                                              | `GET /catalog/{type}/items/{slug}`                                        |
| `getBlockSchemas()`                                                                   | `GET /schema/blocks`                                                      |
| `getNetwork()`                                                                        | `GET /network` (Cloudflare's address ranges, see "The visitor's address") |
| `getPreview(token)`                                                                   | `GET /preview/{token}` (never cached)                                     |
| `getSitemapIndex()`                                                                   | `GET /seo/sitemap`                                                        |
| `getSitemapSegment(type, { page })`                                                   | `GET /seo/sitemap/{type}`                                                 |
| `getRobots()`                                                                         | `GET /seo/robots`                                                         |
| `getLlms()`                                                                           | `GET /seo/llms`                                                           |
| `getCrawlers()`                                                                       | `GET /seo/crawlers` (the crawlers to report, see "Crawler visits")        |
| `listRedirects({ page, pageSize })`                                                   | `GET /seo/redirects`                                                      |
| `getFeed({ locale })`                                                                 | `GET /feed`                                                               |
| `search({ q, locale, type, page, pageSize })`                                         | `GET /search` (600 a minute per token; not kept in the cache)             |
| `reportEvents(events)`, `reportNotFound({ path, … })`                                 | `POST /events` (Event API, `events:write`; never cached or retried)       |
| `reportCrawlerVisit({ path, status, … })`, `reportRedirectHit({ path })`              | `POST /events` with one `crawler_visit` / `redirect_hit` event            |
| `getOpenApi()`                                                                        | `GET /openapi.json` (no token)                                            |

On page 2 and later of a list, pass `listPage` and `listPageSize` to the call that returns its `seo` object
(`getListPage`, `getAuthor`, `listPostCategories` / `listTags` with `slug`, `listCatalogCategories`): canonical, hreflang,
`og:url` and JSON-LD then name that page (`?page=N`) instead of the first. A CMS up to 1.4.1 ignores them.

Every method takes `{ signal }` as its last argument. `cms.withFetch(fetch)` returns a client that
uses another `fetch` (SvelteKit's `event.fetch`, a test double) with the same settings and cache.

### Errors

Every failure is a `CmsError` with `kind` (`bad_request`, `unauthorized` 401, `forbidden` 403,
`not_found` 404, `gone` 410, `rate_limited` 429, `http`, `server` 5xx, `network`, `timeout`,
`invalid_response`), `status`, the API's `code`, `message` and `details`, `retryAfter` in seconds
and the request `url`.

```ts
try {
  await cms.getPage('about', { locale: 'en' });
} catch (error) {
  if (isCmsError(error) && error.kind === 'not_found') {
    // render the 404 page
  }
  throw error;
}
```

### Helpers

- `verifyPreviewToken(previewSecret, token)`: checks a preview link's token with the preview
  secret (Web Crypto) before calling the CMS; the CMS checks it again.
- `jsonLdScript(seo.jsonLd)`: a `<script type="application/ld+json">` element that cannot be
  closed by the data (`<`, `>` and `&` are escaped).
- `routePath(template, { locale, slug })`: fills a route template from `site.frontend.routes`.
- `knownBlock(block)`: the block with its data typed by `@bluepax/cms-blocks`, or null for a type
  this version does not know (ignore and log it).
- `@bluepax/cms-client/contract`: the Zod schemas of every response, e.g. to validate responses.

### SEO files and 404s

The CMS sends the data, the frontend serves the files (`docs/adr/0023`):

```ts
import { rssXml, sitemapIndexXml, sitemapXml } from '@bluepax/cms-client';

// /sitemap.xml: the index; serve each segment at the URL you give it.
const index = await cms.getSitemapIndex();
sitemapIndexXml(index, (s) => `https://www.example.com/sitemaps/${s.type}-${s.page}.xml`);
// /sitemaps/post-1.xml: one segment (5 000 addresses at most) with hreflang alternates.
sitemapXml(await cms.getSitemapSegment('post', { page: 1 }));
// /robots.txt and /llms.txt come finished.
(await cms.getRobots()).text;
(await cms.getLlms()).text;
// /en/feed.xml: the latest 20 posts of a language.
rssXml(await cms.getFeed({ locale: 'en' }), { selfUrl: 'https://www.example.com/en/feed.xml' });
```

- `resolveRoute` already applies the CMS's redirect table: a 301 may name another site's
  `https://` URL, a `410` is deleted content. `listRedirects` is for frontends that apply the
  table themselves, e.g. at the edge.
- Report 404 pages with `reportNotFound({ path, referrer, userAgent })`, or several at once with
  `reportEvents` (100 per call). The token needs the `events:write` scope; each token may make 120
  Event API requests a minute, so batch the reports (the example frontend sends one batch every 10
  seconds). The CMS keeps them in its 404 log, totalled per path and day, without IP addresses.
- Crawler visits and hits of 301 entries are reported the same way; see "Crawler visits and 301
  hits" below.
- `/site` carries the search engines' site verification tags in `verification`
  (`<meta name content>` for the `<head>`).
- `/site` carries the tracking settings in `tracking` while the tracking module is on (`null` while
  it is off): `gtmContainerId` (or `null`), `headCode` and `bodyCode` (custom code as the admin
  entered it — output it as it is, the CMS never sanitises it), `events` (the conversion events that
  are switched on, e.g. `im_click`, `phone_click`, `email_click`, `search`) and `cspDomains`
  (`https://host` sources to allow in the frontend's Content-Security-Policy; GTM's own host is
  among them once a container ID is set). Only the frontend outputs any of it.

### Crawler visits and 301 hits

From CMS 1.1 the insights dashboards show which AI crawlers and search engines fetch the site and
which 301 entries are still hit (`docs/adr/0057`). The CMS cannot see the frontend's requests, so
the frontend reports them through the Event API:

```ts
import { crawlerVisitEvent, createCrawlerMatcher, redirectHitEvent } from '@bluepax/cms-client';

const crawlers = createCrawlerMatcher(cms); // once per process

// After answering a page request (do not make the response wait for it):
if (await crawlers.match(request.headers.get('user-agent'))) {
  queue(crawlerVisitEvent({ path, status, userAgent, ip })); // ip: see "The visitor's address"
}
// After answering with a 301 that `resolveRoute` gave:
if (await crawlers.reporting()) queue(redirectHitEvent({ path }));

// Every few seconds: await cms.reportEvents(batch) with up to 100 queued events.
```

- `createCrawlerMatcher` reads `GET /seo/crawlers` (the crawlers the admins count, and whether the
  CMS records such events now), keeps the answer for an hour and reuses it when the CMS cannot be
  reached. `match` returns the crawler a User-Agent belongs to, or `null` — also while the insights
  module is off and with a CMS older than 1.1, so a match always means "report this request". It
  never throws. `matchCrawler(userAgent, crawlers)` is the comparison alone: the User-Agent contains
  the crawler's text, ignoring case; the longest text wins.
- Send the address the request came from (`createClientAddressResolver`). The CMS verifies each
  visit with it — the operator's published address ranges or reverse DNS — and counts forged
  User-Agents as unverified. Without an address every visit counts as unverified.
- The events carry their own time (`at`, now unless given), so batching does not move them to
  another day. `reportCrawlerVisit` and `reportRedirectHit` send a single event.
- Only hits of entries of the CMS's redirect table are counted; anything else is ignored. While the
  insights module is off the events are answered as usual (`recorded: 0`) and dropped.

### Catalog

`type` is the key of a catalog type; `getSite().catalogTypes` lists the enabled ones with the
address of their page. `listCatalogItems` returns cards (`items`, `total`) and `filters`: the
brands and the filterable specs in use in the type or category, which a filter form is built from.

```ts
const { items, total, filters } = await cms.listCatalogItems('products', {
  locale: 'en',
  category: 'pumps',
  brand: ['acme'],
  specs: {
    material: ['steel', 'copper'], // any of these options
    flow: { min: 10, max: 50 }, // a number spec's range
  },
  q: 'a100', // finds the model A-100, and allows small typing errors
});
```

A filter form can use the API's own parameter names (`brand`, `spec.<key>`, `spec.<key>.min`,
`spec.<key>.max`, `q`, `sort`) as its field names; `catalogListQuery(url.searchParams)` then turns
the page's query string into this query, leaving out empty fields. A `spec.*` parameter that names
no filterable spec answers `400 invalid_query` with the `parameter` in its details.
`getCatalogItem` gives everything of an item in one answer: specs, gallery, downloads, related
items and `seo` (JSON-LD `ItemPage` with the `Product`).

Pages and posts carry the catalog they show, so a frontend needs no further request:

- a `category-entry` block has `catalogType` and `categories` (name, description, cover,
  `itemCount`, `path`); a `catalog-list` block has `items`, the same cards as `listCatalogItems`;
- a `hero` block with a selector bar has `selector`: the catalog type, its categories and the
  filterable enum specs with the options in use. Send the visitor's choice to `selector.type.path`
  as `category` (a category's slug) and `spec.<key>`; `selector` is `null` while the type has no
  page in the language;
- catalog item cards in rich text are in the HTML (`<aside class="catalog-item-card"
data-catalog-item="…">`) and, for frontends that render the JSON document, in `catalogItems` by
  item ID (on pages, posts and catalog items);
- a post has `relatedItems`, in the editor's order.

Only items published in the language are included; all of it is empty while the catalog module is
off. Menu items of `getSite().navigation` can point at a catalog type, category or item
(`target.type` `catalogType`, `catalogCategory`, `catalogItem`), like to the pages of all posts and of
all categories (`postList`, `postCategoryList`, with `id: null`); one without an address in the
language is left out.

### Site search

`search({ q, locale, type, page, pageSize })` finds the published pages, posts, categories, tags,
public authors, catalog categories and catalog items of a language that match every word of `q` (at most `SEARCH_MAX_LENGTH` 200
characters and `SEARCH_MAX_TERMS` 10 words; longer queries answer `400 query_too_long`). Case,
accents and Arabic letter variants do not matter; Chinese, Japanese and Korean match by
two-character pieces. Each result has `type`, `path`, `title`, `excerpt`, a `snippet` of about 160
characters and the matched words in it as `highlights` (UTF-16 offsets). Render them with
`snippetParts`, never as HTML:

```ts
import { snippetParts } from '@bluepax/cms-client';

const { items, total } = await cms.search({ q: 'release notes', locale: 'en' });
for (const part of snippetParts(items[0].snippet, items[0].highlights)) {
  // part.match ? <mark>{part.text}</mark> : part.text
}
```

The constants and `snippetParts` are also in `@bluepax/cms-client/search`. Searches have their own
limit of 600 requests a minute per token. Serve the results page with `noindex` and
`Cache-Control: private, no-store`.

### Webhooks

The CMS posts its events (`content.published`, `content.unpublished`, `content.deleted`,
`content.slug_changed`, `site.updated`, `regions.updated`, `catalog.updated`, `media.replaced`, `media.processed`,
`webhook.test`…) to the
webhook URL set on "接入与 API", as JSON (`WebhookPayload`: `event`, `occurredAt`, `contentType`,
`contentId`, `locale`, the affected frontend `paths`, `allPaths`, `pathChange`) signed with the
webhook secret.
`verifyWebhook()` checks a request in constant time, refuses timestamps more than 5 minutes away
and recognises a delivery ID it has seen in the last 24 hours (a retry, or the same delivery
twice):

```ts
import { verifyWebhook } from '@bluepax/cms-client';

export async function POST({ request }: { request: Request }) {
  const result = await verifyWebhook(request, { secret: process.env.BLUEPAX_WEBHOOK_SECRET! });
  if (!result.ok) return new Response(result.reason, { status: result.status }); // 400 / 401
  if (result.duplicate) return new Response(null, { status: 204 }); // handled before
  try {
    await refresh(result.payload.allPaths ? 'everything' : result.payload.paths);
  } catch (error) {
    await result.release(); // the CMS retries, and the retry is handled again
    throw error;
  }
  return new Response(null, { status: 204 });
}
```

- Pass the **raw** body: a `Request`, or `{ headers, body }` with the body as received (string or
  bytes). A parsed and re-serialised body fails the signature.
- Delivery IDs are kept in an in-process `memoryDeliveryStore()` by default. With several frontend
  instances, pass a shared `store` whose `claim(id, ttlSeconds)` is atomic and counts the time on
  the store's own clock (e.g. Redis `SET key 1 NX EX <ttlSeconds>`). The `now` option only moves
  the timestamp check, not the 24 hours a delivery ID is remembered.
- Unknown events pass: v1 only adds events and fields. Answer 2xx to events you ignore; `410`
  tells the CMS to stop retrying.
- Signature: `X-BluePax-Signature: sha256=<hex>`, the HMAC-SHA256 of `{X-BluePax-Timestamp}.{body}`
  keyed with the secret's UTF-8 bytes, signed anew for every attempt.

## Inquiries

While the inquiries module is on, `getSite()` describes the form in `inquiryForm` (otherwise it is
`null`): `fields` in their order with labels, options and limits for the language asked for, `schema`
(JSON Schema 2020-12) and `version`. Built-in fields have an empty `label`: the frontend has its own
words for name, e-mail, message and so on. The browser posts the form to the frontend's server,
which passes it on with the **form key** (`bpxf_…`) from "接入与 API":

```ts
import { createInquiryClient, readInquiryValues, validateInquiry } from '@bluepax/cms-client';

const inquiries = createInquiryClient({
  baseUrl: 'https://cms.example.com',
  formKey: process.env.BLUEPAX_FORM_KEY!,
});

const { inquiryForm } = await cms.getSite({ locale });
// Inputs are named like the fields: email, message, fields.<key>; a date range has .from and .to.
const values = readInquiryValues(inquiryForm!, formData);
const errors = validateInquiry(inquiryForm!.schema, values); // optional, the CMS checks again
const result = await inquiries.submit(
  {
    submissionId: String(formData.get('submissionId')), // crypto.randomUUID(), one per form shown
    formVersion: String(formData.get('formVersion')), // the version the visitor was shown
    locale,
    values,
    sourceUrl: 'https://www.example.com/en/contact',
    honeypot: String(formData.get('leave-empty') ?? ''), // an input visitors cannot see
    turnstileToken: String(formData.get('cf-turnstile-response') ?? ''),
  },
  { ip: visitorIp, userAgent: request.headers.get('user-agent') },
);
```

- `received`: stored. `invalid`: `errors` has a `field` and a `code` each (`required`, `not_allowed`,
  `type`, `too_short`, `too_long`, `too_small`, `too_large`, `option`, `format`). `outdated`: the form
  has changed, so read `getSite()` again and let the visitor fill it in anew. `unverified`: Turnstile
  refused the visitor; show the widget again.
- Anything else is thrown as a `CmsError`: `rate_limited` (with `retryAfter`), 401 for a wrong key, 404
  while the module is off. The client never repeats a request by itself.
- **Let visitors send a form again safely.** Put a random UUID into every form you render
  (`submissionId`) and keep it when you show the form again. The same content with the same number is
  stored and mailed once, and gets the first answer; changed content is a new inquiry. After an error,
  `inquiryMayHaveArrived(error)` is false only when the inquiry certainly was not stored (no connection,
  a 4xx); otherwise ask the visitor to send it once more instead of saying it was not sent.
- **The hidden field must not look like personal data.** Do not call it `website`, `url`, `company` or
  anything else a browser or password manager fills in, or real inquiries end up as spam. The example
  frontend uses `leave-empty` with `autocomplete="off"`, `tabindex="-1"`, `data-1p-ignore`,
  `data-lpignore="true"`, `data-bwignore` and `data-form-type="other"`. `honeypot` is the name in the
  API only.
- **`ip` must be the visitor's address**: get it with `createClientAddressResolver`, see "The
  visitor's address" below. Passing the frontend server's own address makes all visitors share one
  limit.
- `inquiryFieldsFor(form, businessType)` gives the fields for the chosen business type;
  `COUNTRY_CODES` the values of country fields. Show the Turnstile widget when
  `inquiryForm.turnstileSiteKey` is set.
- `attribution` takes the first visit's UTM parameters, the latest ad click IDs, the landing page
  and the referrer's host; `catalogItemId` and `officeId` say what the inquiry is about.
- To collect `attribution`, keep it in a cookie of your own (`ATTRIBUTION_DAYS` is 90): on every page
  `updateAttribution(readAttribution(cookie), { url, referrer })` returns the new state, or the very
  object it was given when nothing changed; store `writeAttribution(state)`, which is URL-encoded and
  always fits into a cookie (when it is too long, the landing page goes first, then the ends of the
  campaign's texts; the click IDs and the referrer stay). Let no CDN cache a response that sets it, and ask for consent first where
  the law wants it.
- `getCatalogItem()` and `contact-cta` blocks have a business type to choose in advance
  (`defaultBusinessType`, `data.businessType`); it is `null` unless the form has the business type field
  and offers this one.
- Another JSON Schema validator gives the same verdicts once it knows the formats in
  `INQUIRY_FORMATS`. The OpenAPI document is `GET /api/inquiry/v1/openapi.json`.

### The visitor's address

Behind Cloudflare or not, a frontend finds the visitor's address with one function, by the rule the
CMS itself uses: when the request came from one of Cloudflare's official address ranges, the
visitor is the one in `CF-Connecting-IP`; otherwise it is the address the request came from, and a
`CF-Connecting-IP` header in it is ignored.

```ts
import { createClientAddressResolver } from '@bluepax/cms-client';

// Once per process. The ranges come from the CMS through cms.getNetwork() (the CMS reads
// Cloudflare's official list daily) and are kept for an hour.
const visitor = createClientAddressResolver(cms);

// Per request (SvelteKit here; elsewhere pass the connection's remote address and the headers):
const { address, viaCloudflare } = await visitor({
  address: getClientAddress(),
  headers: request.headers,
});
await inquiries.submit(body, { ip: address ?? '', userAgent: request.headers.get('user-agent') });
```

- `address` is where the request came from as the server knows it: the connection's remote address,
  or behind a gateway the one address the gateway reports (in SvelteKit:
  `ADDRESS_HEADER=X-Forwarded-For`, `XFF_DEPTH=1`). Never pass the `CF-Connecting-IP` header itself.
- When the CMS cannot be reached, or is an older version without `GET /network`, the last ranges
  read stay in use, at first the ones shipped with the SDK (`CLOUDFLARE_RANGES`). The function never
  throws.
- `resolveClientAddress({ address, headers, ranges? })` is the same rule without a request to the
  CMS; without `ranges` it uses the shipped ones.
- Addresses come back in one spelling: `::ffff:192.0.2.1` is `192.0.2.1`. `normalizeAddress`,
  `parseRanges` and `addressInRanges` can be used on their own.

## Management API

`@bluepax/cms-client/manage` is for operations and internal systems, not for the frontend. It calls
`/api/manage/v1` with a **Management Token** (`bpxm_…`), which only an admin can issue on
"接入与 API". Management Tokens are not tied to an account: what one can do depends on its scopes.
The API answers server-side calls only (a browser of another origin gets `403`), at most 120
requests a minute per token.

```ts
import { createManagementClient } from '@bluepax/cms-client/manage';

const manage = createManagementClient({
  baseUrl: 'https://cms.example.com',
  token: process.env.BLUEPAX_MANAGEMENT_TOKEN!, // scope system:read
});

const status = await manage.getSystemStatus();
if (status.status !== 'ok') {
  for (const [name, check] of Object.entries(status.checks)) {
    if (check.status !== 'ok') console.warn(name, check.status, check.reasons);
  }
}
```

`getSystemStatus()` (`GET /system/status`, scope `system:read`) returns every check (`database`,
`worker`, `queues`, `backups`, `offsite`, `disk`, `webhooks`, `mail`, `storageSync`, `originCheck`,
`modules`, `clientAddress`, `dataSources` while the insights module is on and `aiProviders` while the AI module is on) with
its `status` (`ok`, `warn`, `fail`), the `reasons` codes and its values; `status` at the top is the
worst of them. A failing check is still a 200; only an unreachable database makes the call fail
(`CmsError` with `kind: 'server'`, status 503). It is never cached. The entry also exports the Zod schemas
(`systemStatusSchema`, …) and `MANAGEMENT_ENDPOINTS`; the OpenAPI document is
`GET /api/manage/v1/openapi.json`.

The origin check of the frontend (scope `storage:check`) reads the frontend's pages, takes the
media addresses from them and checks each: where the media come from (the CMS, R2, other domains)
and which addresses differ from the media origin, cannot be reached or are of deleted files.

```ts
const started = await manage.startStorageCheck(); // or startStorageCheck(['/about', '/en/blog'])
// The worker runs it; poll until it is done or failed.
let check = started;
while (check.status === 'queued' || check.status === 'running') {
  await new Promise((resolve) => setTimeout(resolve, 3000));
  check = await manage.getStorageCheck(started.id); // or getStorageCheck('latest')
}
console.log(
  check.counts,
  check.addresses?.filter((a) => a.problems.length > 0),
);
```

`startStorageCheck(urls?)` (`POST /storage/check`) answers at once (202) with the queued check;
without `urls` it reads the home page of every content language and the 5 latest pages and posts.
`urls` (at most 20) are absolute addresses or paths on the origin of the frontend base URL. Another
check still queued or running is a 409 (`check_running`, its ID in `details.id`); pages that are not
accepted are a 400 (`check_urls`, with `details.invalid`, `details.foreign` or `details.tooMany`).
`getStorageCheck(id)` (`GET /storage/checks/{id}`) reads a check with its progress, or when it is
finished its pages, addresses and counts; a 404 when there is no such check. The last 20 are kept.

### Content and inquiries

With the scope `content:read` a token reads what the admin sees: pages, posts and catalog items in
every state (drafts, in review, published, unpublished) with their working copies and scheduled
publications, the admin search, and inquiries with their notes, assignee and the visitor's IP
address and browser. The scope is personal data, so the issue form leaves it unticked; tokens
issued before do not get it. Everything is read only.

```ts
const pages = await manage.listPages({ locale: 'en', status: 'draft', pageSize: 50 });
const page = await manage.getPage(pages.items[0]!.id); // every language, working copy, schedule
const hits = await manage.searchContent({ q: 'pump', type: ['page', 'catalog_item'] });
const inquiries = await manage.listInquiries({ status: 'new', from: '2026-12-01' });
const inquiry = await manage.getInquiry(inquiries.items[0]!.id);
```

`listPages`, `listPosts` and `listCatalogItems` (also `type`, a catalog type key) take `locale`
(the primary language when left out), `status` (a status, `scheduled` or `missing`), `q` (title or
slug), `page` and `pageSize` (1–100, default 20); a page beyond the last is an empty list.
`getPage`, `getPost` and `getCatalogItem` give each language as stored (blocks and rich text as
JSON with IDs, not rendered like the Delivery API), its working copy and schedule. Each language
version of a page, a post and a catalog item also has `source` (`manual` or `ai`) and `aiReviewedAt`: a
version with the source `ai` and `aiReviewedAt` of `null` is an AI draft nobody has reviewed yet, which the
admin refuses to publish (from CMS 1.3).
`searchContent` looks at titles and slugs (and models) of every language version, published or
not. `listInquiries` takes the filters of the admin list (without `status`, everything but spam).
Unknown or repeated parameters are a 400 (`invalid_query`, the parameter in `details.parameter`);
the endpoints of the catalog and of inquiries are a 404 while that module is off. Answers carry an
`ETag`. No account e-mail addresses are given: assignees and note authors are display names.
An inquiry's `visitor` (IP address and browser) may be `null`: today every `content:read` token
gets it, but a later scope may read inquiries without their visitors, so handle both.
Searches (`searchContent`) have limits of their own: 30 a minute per token and 2 at once per CMS;
more answer 429 (`CmsError`, `kind: 'rate_limited'`) with the seconds to wait.

## License

MIT
