# BluePax minimal site

[简体中文](README.zh-CN.md)

A minimal SvelteKit frontend for [BluePax CMS](../../README.md). It only depends on the public SDK
[`@bluepax/cms-client`](../../packages/cms-client/README.md) and renders the home page, block pages,
posts, the lists of all posts and of all categories, categories, tags, authors, search results, 404 pages and previews from the Delivery API. Styles are kept to a
minimum on purpose: copy it as a starting point, not as a theme. It also serves the sitemap,
robots.txt, llms.txt and RSS feeds, and reports its 404s, the visits of crawlers and the hits of
301 entries to the CMS.

The [frontend integration guide](../../docs/frontend-integration.md) explains each step this example
takes, in a framework-neutral way; this page says where the step is done here.

- **Server-side only.** Pages render on the server (`csr = false`); the Delivery Token is read from
  `$app/env/private` in `src/lib/server/` and never reaches a browser. Server-side calls need no CORS.
- **One catch-all route.** Every path goes to `GET /routes/resolve`: a 301 redirects, a 410 or a 404
  renders the error page with that status, a 200 renders the page, post, list page, category, tag, author,
  catalog type, catalog category or catalog item it names, and a type this example does not know is a 404. Addresses always come from the CMS's route templates. The CMS's redirect table answers
  there too: its 301s may lead to another site (`redirectTarget` keeps the visitor's query unless
  the target has its own), deleted content answers 410.
- **SEO files** (`src/routes/`): `/sitemap.xml` (the index, which robots.txt names) and
  `/sitemaps/{type}-{page}.xml` from `getSitemapIndex` / `getSitemapSegment` with the SDK's
  `sitemapIndexXml` / `sitemapXml`; `/robots.txt` and `/llms.txt` as the CMS writes them
  (`getRobots().text`, `getLlms().text`); an RSS feed per language at `/{locale}/feed.xml`
  (`getFeed` + `rssXml`), linked from every page of the language. They may be cached for 5 minutes.
- **Reports to the CMS** (`src/hooks.server.ts`, `src/lib/server/cms.ts`,
  `src/lib/server/event-reports.ts`): three kinds of events go through the Event API
  (`reportEvents`). Every 404 page goes to the CMS's 404 log (`reportNotFound`). With a CMS from
  1.1 on, `reportVisit` also reports the requests of the crawlers the CMS counts
  (`createCrawlerMatcher` reads the list from the CMS and keeps it for an hour), each with its
  path, status, User-Agent and the visitor's address, and the hits of 301 entries of the CMS's
  redirect table; the insights dashboards show them (AI crawler visits in the GEO tab, 301 hits
  under technical health in the SEO tab). It runs after the response and never throws. Neither of
  the two is sent while the insights module is off or the CMS is older than 1.1. The three share
  one queue, sent in batches of at most 100 every 10 seconds, well under the 120 requests a minute
  per token. Reports are best effort: they are dropped with a warning when the CMS cannot take
  them, and a token without `events:write` stops them after one warning.
- **Lists with several pages**: page N is at `?page=N` with plain links to its neighbours, tells the CMS its number
  (`listPage`, `listPageSize`) so that its `<head>` names itself, and is a 404 after the last one.
- **`<head>` from the `seo` object**: title, description, canonical, robots, Open Graph, hreflang and
  JSON-LD (`jsonLdScript` escapes `<`, `>` and `&`, so the data cannot close the `<script>` element).
  The layout adds the search engines' site verification tags from `/site` (`verification`).
- **Times** come in UTC and are rendered in UTC (`src/lib/components/LocalTime.svelte`, a `<time>`
  element), so the HTML is the same for everybody; `static/local-time.js`, a few lines without
  dependencies, writes them again in the time zone of the visitor's browser. Without JavaScript
  they stay in UTC.
- **Blocks**: the standard blocks (`src/lib/components/blocks/`); rich text is the API's safe HTML.
  `{@html}` is only used for the API's `html` fields and for JSON-LD. Unknown block types are skipped
  and logged. Block 10 (service network) shows the
  legal entities and the offices by region that the CMS resolves into the block; an office's
  "contact this office" link leads to the inquiry form, or shows its e-mail address and phone number
  while there is no form. Block 12 (contact call to action) has the inquiry form in the page when the
  editor asked for it. Blocks 7 and 8 (category entry, catalog list) show the categories and the item cards the
  CMS resolves into the block. The Hero's selector bar (`selector`) is a plain GET form to the page
  of its catalog type with the fields `category` and `spec.<key>`: with a category the type page
  redirects to that category's list and keeps the filters, with filters alone it lists the matching
  items of the whole type. Catalog item cards in rich text come inside the API's HTML
  (`aside.catalog-item-card`, styled in `app.css`); a post shows its `relatedItems` as cards.
- **Catalog** (`src/lib/components/catalog/`), while the CMS's catalog module is on: the page of a
  catalog type lists its categories (`listCatalogCategories`), a category page lists its items
  (`listCatalogItems`) and an item page shows everything of the item (`getCatalogItem`): gallery,
  specs, applications, description, downloads and related items. A category that shows filters
  has a plain GET form whose fields carry the API's own parameter names (`brand`, `spec.<key>`,
  `spec.<key>.min`, `spec.<key>.max`, `q`), built from `filters` of the list, so a filtered list
  is an address that works without JavaScript; `catalogListQuery(url.searchParams)` passes the
  query on. A filter the list does not have (an old or hand-written address) answers 400.
- **Search** at `/search?q=…&locale=…` (`search` + `snippetParts`): a plain GET form in the header
  of every page searches the shown language, no JavaScript needed. Results show their type, title,
  and snippet with the matched words in `<mark>`, ten per page. `maxlength` on the form stops most
  queries the CMS would refuse; its `400 query_too_long` is shown as a notice. The page is
  `noindex` with `Cache-Control: private, no-store`, and the language switcher keeps the query.
- **Inquiry form** (`InquiryForm.svelte`, `src/routes/inquiry/`, `src/lib/server/inquiry.ts`), while the
  CMS's inquiries module is on and `BLUEPAX_FORM_KEY` is set: at `/inquiry?locale=…` (with
  `&office=<id>` or `&item=<type>/<slug>`), in block 12 and behind a button on every catalog item. It
  is drawn from `inquiryForm` of `/site` and works without JavaScript; fields for some business types
  only come and go by CSS. The browser posts it to this server, which checks it, adds the visitor's
  address and passes it on with the form key; mistakes come back field by field with 422. The
  visitor's address comes from `createClientAddressResolver` (`src/lib/server/cms.ts`): Cloudflare
  is recognised automatically, with the ranges read from the CMS and kept for an hour. Only behind
  a gateway set `ADDRESS_HEADER=X-Forwarded-For`, or all visitors share one limit. With
  Turnstile set up in the CMS the widget is shown in the page's language (`turnstileLanguage`); it
  does need JavaScript, and the policy allows
  `challenges.cloudflare.com` on pages with a form only. Every form has a number of its own, so a
  visitor who got no confirmation can send it again and the CMS keeps one inquiry.
- **Where visitors come from**: while there is a form, the first campaign (UTM), landing page and
  referring site and the latest ad click IDs are kept for 90 days in the first-party, HttpOnly cookie
  `bluepax_attribution` and sent along with an inquiry. Responses that set it are
  `private, no-store`. Let your CDN cache no HTML that skips this server on a visitor's first page, or
  the campaign is lost. Where consent is needed first, call `noteVisit` (`routes/+layout.server.ts`)
  only once it is given.
- **Tracking** (`tracking` of `/site`, set by admins under "追踪" in the CMS; `null` while the module
  is off): `src/lib/server/tracking.ts` turns it into HTML and hooks.server.ts writes it into
  app.html — the GTM container snippet and the custom head code before `</head>`, the GTM
  `<noscript>` frame and the custom body code right after `<body>`. Custom code is output as it is;
  the CMS does not sanitise it and neither does the site. Every response gets a fresh nonce:
  `script-src 'self' 'nonce-…'` plus the hosts listed in the CMS, and the same hosts for `img-src`,
  `connect-src` and `frame-src`. The nonce is put on the container snippet and on every `<script>` tag
  of the custom code, so inline scripts without it and hosts that are not listed stay blocked — a tag
  a GTM container injects needs its host listed in the CMS (inline "Custom HTML" tags are blocked).
  The conversion events switched on in the CMS (`events`) are pushed to `dataLayer` by
  `static/tracking.js`: `im_click`, `phone_click`, `email_click`, `search` and `inquiry_submit`
  (once per inquiry). With no container and no custom code nothing is output, but the listed hosts
  are still allowed: a proxy in front of the site may add a script by itself, such as Cloudflare Web
  Analytics (list `static.cloudflareinsights.com`). With no hosts either, and on preview pages, the
  policy stays `script-src 'self'`.
  Do not let a CDN cache the HTML of pages with tracking code: a cached page repeats its nonce.
- **Preview** at `/preview?token=…` (the editors' "预览" button): `Cache-Control: no-store` and
  `X-Robots-Tag: noindex, nofollow`.
- **CMS unavailable**: responses are cached with their ETags; while the CMS cannot be reached, cached
  pages are still served and other requests get 503 with `Retry-After`.
- **Webhook** at `POST /api/bluepax-webhook` (only when `BLUEPAX_WEBHOOK_SECRET` is set): every
  request is checked with `verifyWebhook()` (signature, timestamp within 5 minutes, delivery ID not
  seen in the last 24 hours), then the cached responses of the pages it names are dropped (all of
  them for `allPaths`), so unpublished or deleted content is not served from the cache while the CMS
  is down. A repeated delivery gets a 200 and is not handled again; `webhook.test` is only logged.

## Run it in this repository

1. Start the CMS (see [CONTRIBUTING.md](../../CONTRIBUTING.md)), e.g. on `http://localhost:5173`.
2. In the CMS, open **接入与 API** (Integration & API, administrators only):
   - set **前台基础 URL** (frontend base URL) to `http://localhost:5180`: canonical URLs, hreflang and
     preview links point there;
   - **签发 Token**: issue a Delivery Token with the `delivery:read` and `events:write` scopes (the
     latter for the reports: 404s, crawler visits and 301 hits). It is shown once;
   - optionally **生成预览密钥** (create the preview secret; once there is one the button reads
     **更换预览密钥**) and copy it, so `/preview` checks links itself;
   - optionally, under **Webhook**, set the webhook URL to `http://localhost:5180/api/bluepax-webhook`,
     turn on **允许内网地址** (allow private addresses: the CMS refuses localhost otherwise), save,
     then **生成密钥** (create the secret) and copy it. **发送测试事件** (send a test event) checks the
     setup; the deliveries are listed below it.
3. `cp examples/minimal-site/.env.example examples/minimal-site/.env` and fill in
   `BLUEPAX_CMS_URL`, `BLUEPAX_DELIVERY_TOKEN` and, optionally, `BLUEPAX_PREVIEW_SECRET` and
   `BLUEPAX_WEBHOOK_SECRET`. For the inquiry form switch the inquiries module on, create the form key
   there (**生成表单 Key**) and put it into `BLUEPAX_FORM_KEY`.
4. `pnpm --filter @bluepax/minimal-site dev --port 5180` and open `http://localhost:5180`.

## Use it outside this repository

Copy the folder, then replace `"@bluepax/cms-client": "workspace:*"` in `package.json` with the CMS
version you run (both are released together) and run `pnpm install`. The SDK comes from npmjs and
is public: no token or `.npmrc` entry is needed.

## Production

We recommend a container: how to make the image and connect it to the gateway and the CMS is in the
deployment guide, [A frontend in a container](../../deploy/README.md#a-frontend-in-a-container).
To run it without one:

```bash
pnpm build
ORIGIN=https://www.example.com BLUEPAX_CMS_URL=https://cms.example.com BLUEPAX_DELIVERY_TOKEN=… node build
```

`ORIGIN` is this frontend's public URL (adapter-node). Rotate the token in the CMS by issuing a new
one, switching to it and then revoking the old one. In production the webhook URL is public
(`https://www.example.com/api/bluepax-webhook`) and **允许内网地址** stays off. The cache and the
delivery IDs live in the process: when the frontend runs several instances, give them a shared
`ResponseCache` and `WebhookDeliveryStore` (e.g. Redis) instead. The reports to the CMS also wait in the process for
up to 10 seconds; those still queued when it stops are lost.
