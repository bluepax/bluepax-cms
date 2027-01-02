# BluePax CMS architecture

English | [简体中文](architecture.zh-CN.md)

What BluePax CMS consists of and how the parts work together, for people who want to read the
code, run it or connect a site to it. The [specification](spec/README.md) (in Chinese) has the
rules in full, and the [architecture decision records](adr/README.md) (ADRs, in Chinese) say why
each decision was made. To connect a frontend, read the
[frontend integration guide](frontend-integration.md); to run an instance, the
[deployment guide](../deploy/README.md).

## In one sentence

BluePax CMS is a headless CMS: an admin interface and APIs, and no public page. One site has one
instance (its own database, domain, storage and accounts; no multi-tenancy), and the site builds
its own frontend, which talks to the CMS through versioned APIs.

```mermaid
flowchart LR
  visitor([Visitors]) --> frontend[Frontend site<br/>your own code, server-rendered]
  editor([Editors and admins]) --> admin
  subgraph cms[cms container, one image]
    admin[Admin interface] --- api[APIs<br/>Delivery · Preview · Event<br/>Inquiry · Management]
    api --- worker[Worker<br/>pg-boss queues]
  end
  frontend -- "Delivery Token / form key" --> api
  worker -- "Webhooks, HMAC-signed" --> frontend
  cms --- pg[(PostgreSQL)]
  cms --- uploads[(uploads volume<br/>media files)]
  worker -. optional .-> r2[(Cloudflare R2<br/>media mirror · off-site backups)]
  ops([Operations and internal systems]) -- Management Token --> api
```

## Repository layout

A pnpm workspace with all the code in one repository:

| Path                    | What it holds                                                                                                     |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `apps/cms`              | The CMS itself: a SvelteKit application (adapter-node) with the admin interface, every API and the worker's entry |
| `packages/core`         | The module table, module manifests and their registry, the slug rules                                             |
| `packages/db`           | The Drizzle schema (a file per module), the migrations (a set per module), backups (`pg_dump`), search queries    |
| `packages/jobs`         | The pg-boss queues and the frame job handlers run in; the backup jobs                                             |
| `packages/storage`      | The storage abstraction `StorageDriver` with its two drivers, `local` and `r2`                                    |
| `packages/presets`      | The corporate and blog presets, the format of instance config files, default route templates and module defaults  |
| `packages/cms-blocks`   | **Published on npmjs**: Zod schemas, types and JSON Schema files of the 13 standard blocks and of rich text       |
| `packages/cms-client`   | **Published on npmjs**: the typed SDK (Delivery and Management clients, webhook verification, inquiries, …)       |
| `examples/minimal-site` | A minimal SvelteKit frontend that depends on `@bluepax/cms-client` only: the reference integration                |
| `examples/config`       | Example instance config files (`corporate.yaml`, `blog.yaml`)                                                     |
| `deploy`                | `Dockerfile`, `docker-compose.yml`, `.env.example`, the Caddy gateway container, the guide                        |
| `docs`                  | The specification (`spec`), ADRs (`adr`), acceptance records per milestone (`acceptance`), this text, the guide   |
| `e2e`                   | Playwright end-to-end tests, a file per milestone                                                                 |
| `scripts`               | Licence check, third-party notices, release scripts                                                               |

Inside `apps/cms/src`, `routes/(app)` are the pages of the admin interface and `routes/api` the
three APIs (`delivery/v1`, `inquiry/v1`, `manage/v1`) and the health check. `lib/server` is the
server-side logic: `modules/<module>` has each module's own reads and writes, `delivery`, `manage`
and `inquiry` implement the APIs, and `webhooks`, `mail`, `search`, `security`, `system` and others
are what the modules share.

Only `cms-blocks` and `cms-client` are published; they share their version number with the CMS.
The other packages are internal and built into the image.

## Runtime

### One image, two roles

A deployment has two containers: `cms` (the image `ghcr.io/bluepax/bluepax-cms`) and `postgres`.
There is no Redis and no other middleware. In front of them is a gateway for HTTPS, a container
too: it shares a Docker network with `cms` and forwards by container name, so the CMS publishes no
port on the server. Containers are the only supported way to deploy
(ADR [0068](adr/0068-docker-only-deployment.md)).

The `cms` process has two roles; the environment variable `BLUEPAX_ROLES` says which of them it
starts (`web,worker` by default):

- **web**: the admin interface and every API. It answers requests.
- **worker**: background jobs. It only takes work from the queues and never sees a request.

The two are separate in the code and one in deployment: by default a single container runs both.
Under more load, start a second container of the same image with `BLUEPAX_ROLES=worker` (it must
mount the same `uploads` and `backups` volumes); no code changes (ADRs
[0019](adr/0019-jobs-and-daily-backups.md), [0028](adr/0028-image-jobs.md)).

The roles never call each other: they hand work over through rows and queues in PostgreSQL, and
files through the shared volumes. There may be several workers. Several web processes can
technically run too, but this is not recommended; run only one. Rate limits are kept in the memory
of each process, so each web process would count on its own (see "Roles and a separate worker" in
the [deployment guide](../deploy/README.md)).

### Startup

A process does all of this before it serves anything (`apps/cms/src/lib/server/runtime.ts`; ADRs
[0002](adr/0002-migration-sets-and-startup-lock.md), [0015](adr/0015-image-compose-and-startup.md)):

1. It takes a PostgreSQL advisory lock, so only one process upgrades at a time.
2. It looks for pending migrations. If there are any, it first makes a full backup of the database
   and then applies them. Migrations only move forward: to go back, restore that backup.
3. It installs or upgrades the job queue's own tables.
4. It releases the lock and starts the configured roles.

If any step fails the process exits, so it never serves a half-upgraded database. Until an instance
is set up, every request leads to the setup wizard; an instance can also be set up unattended from
an instance config file (ADR [0006](adr/0006-instance-config-and-setup.md)).

### Where the data lives

| Place                    | What                                                                                                                    |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| PostgreSQL (`pgdata`)    | All content, settings, accounts, sessions, logs and the job queues                                                      |
| `uploads` volume         | Original media files and the files derived from them. The local copy is always the primary one                          |
| `backups` volume         | Database backups: before upgrades, daily and manual                                                                     |
| Environment variables    | Secrets: `DATABASE_URL`, `APP_SECRET` (sessions and signatures), `ENCRYPTION_KEY` (encrypts stored third-party secrets) |
| Cloudflare R2 (optional) | A mirror of the media, which can also serve them; a second, private bucket for encrypted off-site backups               |

### Background jobs

Every background task is a pg-boss job, and the queues live in PostgreSQL
(`packages/jobs/src/queues.ts`):

| Queue             | What it does                                                                            |
| ----------------- | --------------------------------------------------------------------------------------- |
| `publish`         | Scheduled publishing                                                                    |
| `webhook`         | Webhook deliveries to the frontend                                                      |
| `inquiry-webhook` | Pushes new inquiries to Feishu, DingTalk, WeCom, Slack or a generic JSON address        |
| `mail`            | Sends mail (password resets, inquiry notices, …)                                        |
| `image`           | Derived images (AVIF and WebP in several widths, the OG image, site icons)              |
| `mirror`          | Syncs media objects to R2 (uploads, header rewrites, deletions)                         |
| `verify`          | Full verification of local storage against R2                                           |
| `origin-check`    | Origin check: reads frontend pages and checks the media addresses in them               |
| `content-scan`    | Scans the live content for the insights dashboards (content audit and readiness)        |
| `gsc-sync`        | Daily sync of Google Search Console for the search panels of the dashboards             |
| `ga4-sync`        | Daily sync of Google Analytics 4 for the traffic and AI referral panels                 |
| `geo-monitor`     | Citation monitoring: puts the question library to each monitoring engine when it is due |
| `ai-draft`        | AI writing: writes one post draft from a brief                                          |
| `ai-translate`    | AI translation: translates one piece of content into one target language, as a draft    |
| `backup`          | Daily and manual database backups                                                       |
| `offsite`         | Encrypts the daily backups and syncs them to the off-site R2 bucket                     |
| `cleanup`         | Daily clean-up of logs past their retention                                             |

Failed jobs are retried with exponential backoff; each queue has its own limits (`verify`,
`origin-check`, `content-scan`, `geo-monitor`, `ai-draft` and `ai-translate` are never retried
automatically; for the last two see "AI"). The worker also
reads Cloudflare's address ranges from Cloudflare's official endpoint once a day (see "The
visitor's address") and, while `insights` is on, the address ranges crawler operators publish
(see "Insights").

**Outboxes.** Webhooks, mails and inquiry pushes are never sent from within a request. The change
that causes one writes a row saying what to send in the same database transaction; after the
commit the worker hands it to a queue. A change that succeeded is therefore always announced, one
that was rolled back never is, and nothing is lost when the CMS restarts (ADRs
[0022](adr/0022-webhooks.md), [0043](adr/0043-mail.md), [0048](adr/0048-inquiry-webhooks.md)).

## Modules and switches

Features are grouped into modules. Each module registers a manifest with its tables and
migrations, permissions, menu entries, API endpoints, blocks, jobs and webhook events; the core
depends on manifests only (`packages/core`).

| Kind     | Modules                                                                                                                                                                       |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Core     | `dashboard`, `site`, `pages`, `posts`, `media`, `seo`, `api`, `users`                                                                                                         |
| Optional | `catalog`, `inquiries`, `regions` (regions and offices), `tracking` (tracking code), `insights` (SEO / GEO dashboards, from 1.1), `ai` (AI writing and translation, from 1.3) |

Admins switch optional modules under "Settings → Modules". Switching one off changes a single
table and drops nothing: its menu is hidden, its permissions stop counting, its endpoints answer
404, its jobs and blocks stop, and all its data stays for when it comes back (ADR
[0035](adr/0035-module-switches-and-tracking.md)). Each module has its own set of migrations,
which run whether the module is on or off. A module that only arrives with a new version (the
`insights` module of 1.1, the `ai` module of 1.3) starts switched off on an instance that was upgraded, for an admin to
switch on; a newly set up instance has it on as its preset says (ADRs
[0055](adr/0055-insights-base.md), [0074](adr/0074-ai-providers.md)).

The corporate and blog **presets** are two sets of defaults for the same code (which modules are
on, the default route templates, the dashboard layout), not two branches.

A role is a set of permissions (`module.action`). There are two built-in roles, admin (everything)
and editor (content); only admins create accounts. The admin interface and the APIs share one
check, so what the interface does not offer is refused when called directly, too.

## Content model

- **Languages.** Every kind of content has a main table and a `_translations` table. A row there
  is one language version with its own slug, status, SEO fields and publication time. Languages
  are BCP 47 codes; right-to-left scripts are supported.
- **Pages** are put together from 13 standard blocks, whose data structures are defined in
  `@bluepax/cms-blocks`: the CMS and the frontend use the same schemas. **Posts** have categories,
  tags and authors. The optional **catalog** has catalog types, categories, items, a spec
  dictionary and brands, for products, services, cases and the like.
- **Rich text** is stored as Tiptap JSON and only allows semantic elements; the APIs give both the
  JSON and sanitised HTML.
- **Addresses** are not hard-coded. Route templates such as `/{locale}/blog/{slug}` produce the
  address of each kind of content, and the frontend asks the CMS what a requested path is (ADR
  [0011](adr/0011-route-templates.md)). The pages of all posts and of all categories belong to no
  piece of content and get their addresses from templates too (ADR [0069](adr/0069-list-pages.md)).
  Changing a slug leaves a 301, deleting published content a 410 (ADR [0023](adr/0023-seo.md)).

### Publishing and revisions

Content is a draft, in review, published or unpublished, per language. Only publishing writes what
is live (ADR [0020](adr/0020-working-copies-revisions-rollback.md)):

- Edits to published content go into a **working copy**; the live version stays as it is until
  the working copy is published.
- Every publication keeps a **revision**, the latest 50 per content and language. Rolling back
  loads a revision into the working copy, which is then reviewed and published like any edit;
  nothing changes the live version directly.
- **Scheduled publishing** is done by the worker at the set time, from the working copy as well.
  A worker that was down catches up when it is back (ADR [0021](adr/0021-scheduled-publishing.md)).
  If the module the content belongs to is off at that time, nothing is published: it is recorded as
  failed and left to people (ADR [0090](adr/0090-issues-20-27.md)).
- **Previews** are short-lived signed links that show the working copy on the frontend, never
  cached and never indexed.

## APIs

Every API is described in OpenAPI 3.1 and is at v1: fields are only added, never removed or
changed; breaking changes go into a v2. The schemas are written once, in Zod; the OpenAPI
documents, the SDK's types and the contract tests all come from them, so the three cannot disagree
(ADRs [0012](adr/0012-delivery-preview-api.md),
[0013](adr/0013-cms-client-and-cms-blocks-packages.md)).

One exception was made: 1.4 removed `timezone` from `GET /site` within v1, together with the setting
behind it (ADR [0084](adr/0084-time-zones.md)).

**Times** are stored as `timestamptz` and delivered in UTC (ISO 8601) everywhere. Only the display
is converted: the admin to the zone the account chose or, on "automatic", the one its browser
reports; the frontend to that of the visitor's browser. Jobs nobody watches (the daily backup, the
content audit) run by UTC.

| API        | Path                                   | Caller and credential                                            | What                                                                 |
| ---------- | -------------------------------------- | ---------------------------------------------------------------- | -------------------------------------------------------------------- |
| Delivery   | `GET /api/delivery/v1/…`               | Frontend server; Delivery Token (`delivery:read`)                | Published content, site settings, path resolution, SEO data, search  |
| Event      | `POST /api/delivery/v1/events`         | Frontend server; Delivery Token (`events:write`)                 | Events the frontend reports (404s, crawler visits, 301 hits)         |
| Preview    | `GET /api/delivery/v1/preview/{token}` | Frontend server; Delivery Token and the signed token of the link | Working copies                                                       |
| Inquiry    | `POST /api/inquiry/v1/inquiries`       | Frontend server; form key                                        | Submits an inquiry (rate limit, honeypot, optional Turnstile)        |
| Webhook    | CMS → frontend                         | HMAC-SHA256 signature with a timestamp and a delivery ID         | Changes of content and settings, so the frontend refreshes its cache |
| Management | `/api/manage/v1/…`                     | Operations and internal systems; Management Token (scopes)       | System status, origin check, read-only content and inquiries         |
| Health     | `GET /api/health`                      | None                                                             | Overall status, version and build number                             |

What they have in common:

- Server-side calls only. Tokens and the form key must not reach a browser. The database keeps
  only a token's hash; a token is shown once when issued and can have an expiry and scopes.
- An instance serves one frontend: it registers that frontend's base URL and issues its Delivery
  Token, form key, webhook secret and preview secret.
- Responses carry an `ETag`, so a frontend can revalidate its cache; errors are always
  `{ error: { code, message, details } }`.
- Every token and every visitor IP has rate limits; the defaults are in chapter 25 of the
  specification.

### Webhooks

Publishing, unpublishing, deleting and re-addressing content, changes to the site settings, the
navigation, the redirect table, the catalog and the regions, and replaced or processed media all
produce events. The payload names the **frontend paths that are affected**, so the frontend only
refreshes those and does not have to work out what is used where (ADR
[0022](adr/0022-webhooks.md)). Failed deliveries are retried up to 8 times with exponential
backoff. By default a delivery address may not point at the host itself or a private network
(SSRF protection).

### Site search

Search uses PostgreSQL's full-text search; there is no separate search service. The translation
tables have a generated column `search_vector` with a GIN index, and the text search configuration
follows the language. Chinese, Japanese and Korean are split into two-character pieces, and Arabic
is normalised separately (ADR [0024](adr/0024-site-search.md)).

## Media and storage

Every file is read and written through the `StorageDriver` of `packages/storage`; no other code
touches paths or an object storage SDK.

- By default files are local only (the `uploads` volume). With Cloudflare R2 connected, they are
  mirrored to R2 as well, and an admin chooses which side serves them. The local copy is always
  the primary one, so switching R2 off loses nothing (ADRs
  [0027](adr/0027-r2-driver-and-connection.md), [0029](adr/0029-r2-mirror.md),
  [0030](adr/0030-media-origin.md)).
- An upload writes the original and its database row and is usable at once. The worker makes the
  derived images in the background (sharp) and then sends a `media.processed` event.
- The APIs give media as absolute URLs on the current origin; a single file that is not on R2 yet
  falls back to its local URL.

## Backups and observability

- **Backups.** A full `pg_dump` every day, keeping the daily backups of the last 7 days and the
  Sunday (UTC) backups of the last 4 weeks, and one before every upgrade. Optionally the daily backups
  are encrypted (AES-256-GCM, with a key derived from `ENCRYPTION_KEY`) and synced to a private R2
  bucket of their own; the image contains the command to restore from it (ADRs
  [0019](adr/0019-jobs-and-daily-backups.md), [0032](adr/0032-offsite-backup.md)). Media files
  are not in the backups: mirror them to R2 for redundancy.
- **System status.** `GET /api/manage/v1/system/status` and the admin's "About" page show the same
  checks: database, worker heartbeat, queues, backups and their off-site sync, disk, webhook and
  mail failures, storage sync, the latest origin check, modules, the visitor's address and, while
  `insights` is on, the sync of its data sources, and the AI providers while `ai` is on (ADR
  [0025](adr/0025-management-api-and-system-status.md)). The CMS sends no alerts itself; an
  external monitor reads the status.
- **Logs.** Structured JSON (time, level, message and related fields). The audit log records logins, permissions,
  settings, publications, deletions, tokens and storage switches.

## Insights

The optional module `insights` (from 1.1) brings how the site does in search and in AI engines
into the admin: six panels on the SEO tab (search performance, opportunities, index status,
traffic and conversions, content audit, technical health), four on the GEO tab (AI crawler
visits, AI referral traffic, citation monitoring, content readiness), and three cards on the
admin home (search summary, conversion summary, popular posts). One rule holds throughout: **a
page reads the local database only**. The worker brings external data in on a schedule; when a
provider cannot be reached, the panels keep showing what was brought back and the system status
warns under "data source sync" (ADR [0055](adr/0055-insights-base.md)).

| Data                                         | Where it comes from                                                                                                      | Where it is kept (tables of `insights`)                       |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------- |
| Content audit, content readiness             | The worker scans the live content once a day (03:00 UTC), or on request                                                  | `content_scans`, `content_issues`                             |
| Top 404s, recent publications                | The 404 log and the revisions that already exist                                                                         | Core tables, nothing extra                                    |
| AI crawler visits, 301 hits                  | The frontend reports them through the Event API (`crawler_visit`, `redirect_hit`); the CMS verifies where they come from | `crawler_hits_daily`, `crawler_visits`, `redirect_hits_daily` |
| Search performance, opportunities, indexing  | Fetched daily from Google Search Console (an authorized Google account, read only)                                       | `gsc_*`                                                       |
| Traffic and conversions, AI referral traffic | Fetched daily from Google Analytics 4 (the same authorization, read only)                                                | `ga4_*`                                                       |
| Citation monitoring                          | A question library is put to the monitoring engines (with web search) at the set frequency, under a monthly cost limit   | `geo_prompts`, `geo_runs`, `geo_results`, `geo_spend`         |

- **Recognising and verifying crawlers.** The list of crawlers belongs to the core `seo` module
  (it is the list robots.txt uses). The frontend recognises User-Agents with the SDK and reports
  them; the CMS then verifies the source address against the ranges the operator publishes or by
  reverse DNS, so a forged User-Agent counts as "unverified" (ADR
  [0057](adr/0057-crawlers-and-redirect-hits.md)).
- **Credentials.** The secret of the Google OAuth client, the refresh token an authorization
  gives and the engines' API keys are stored encrypted with `ENCRYPTION_KEY`; the admin shows
  their last four characters only (nothing of the refresh token) and the configuration export
  leaves them out. Google is authorized with OAuth 2.0: an admin agrees with a Google account of
  their own on the settings page, the callback address lies under the CMS's own address and
  carries a one-time mark and PKCE; once an authorization has ended the sync stops and asks for a
  new one (ADRs [0064](adr/0064-google-account-authorization.md),
  [0058](adr/0058-google-credentials-and-search-console.md),
  [0060](adr/0060-citation-monitoring.md), [0063](adr/0063-deepseek-engine.md)).
- **Outbound requests go to fixed addresses only**: Google (`oauth2.googleapis.com` for exchanging and revoking tokens,
  `www.googleapis.com`, `searchconsole.googleapis.com`, `analyticsdata.googleapis.com`), the
  monitoring engines that are set up (`api.openai.com`, `api.anthropic.com`, `api.perplexity.ai`,
  `generativelanguage.googleapis.com`, `api.deepseek.com`), and the files in which crawler operators publish their
  address ranges. A server that cannot reach them gets no new data for those panels; everything
  else works.
- **Charts** are drawn by the admin itself (SVG), without a chart library; every value can be read
  by hovering, with the keyboard or from the table under the chart.
- **Switching the module off** stops its menu, permissions, schedules, home cards and the
  recording of crawler events; the data stays.
- The dashboards' data is not served by the Delivery or the Management API (the "data source sync"
  check of the system status aside).

The [deployment guide](../deploy/README.md) says how to connect each data source.

## AI

The optional module `ai` (from 1.3) lets the admin call a model provider an admin connected, to draft posts and
translate content. One rule holds throughout: **nothing AI writes goes live by itself**. A language version of a
post, page or catalog item written by AI is an "AI draft" until someone who may publish marks it as reviewed. The
check sits on the one publishing path of each kind of content (publishing by hand, saving and publishing, and a
schedule coming due all pass it), belongs to the content itself and stays in force while the module is off (ADRs
[0076](adr/0076-ai-writing.md), [0078](adr/0078-ai-translation.md)).

| Part            | How                                                                                                                                                       | Where it is stored (tables and settings of `ai`)                               |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Providers, cost | Two API types (OpenAI-compatible, Anthropic); every call goes through one entry, is recorded and adds to an estimated monthly cost with an optional limit | `ai_providers`, `ai_calls`, `ai_spend`                                         |
| Facts, prompts  | Facts written by hand plus site data brought along; three templates (outline, draft, translation)                                                         | Two settings rows (`ai.facts`, `ai.prompts`), part of the configuration export |
| Writing         | Topic, brief and outline, then a worker writes one post draft (queue `ai-draft`)                                                                          | `ai_briefs`                                                                    |
| Translation     | Posts, pages and catalog items, field by field, into a draft (queue `ai-translate`); names are only filled into forms and not saved                       | `ai_translations`                                                              |
| Fact check      | Marks figures and standard numbers of a draft or translation that are not in its sources; fixed rules, no model call                                      | The sources are kept on the writing and translation records                    |

- **A model's answer is always untrusted content.** Writing converts headings, paragraphs, lists, tables, quotes
  and links only; HTML, images and code are dropped. Translation takes texts back by their number and puts them
  where they came from; structure, link addresses and media come from the source language version. The result then
  passes the same checks as content saved by a person.
- **Credentials.** A provider's API key is stored encrypted with `ENCRYPTION_KEY`; the admin shows its last four
  characters, and it is in no configuration export, audit entry or log. While the dashboards are on, a citation
  monitoring engine that passed its test (except Perplexity) can be imported as a provider (this also takes
  `insights.manage`): the key is copied, and the two sides are independent from then on; a provider whose address or API
  type was changed cannot import the key again (ADR [0074](adr/0074-ai-providers.md)).
- **Outbound requests** go to the provider addresses an admin registered only: public HTTPS addresses, no
  redirects, connections to checked addresses only. What is sent is the prompt, the facts, the brief and the text
  to translate; call records keep neither prompts nor answers.
- **Neither queue retries by itself**: a failure states its reason and a person tries again; a running generation
  without a result after 20 minutes, or a running translation without progress for 20 minutes, counts as interrupted,
  one that only waits in the queue after 4 hours.
- **Writing never replaces someone else's changes**: a translation whose target language version is no longer what
  it was when the translation was started fails and writes nothing; "Mark as reviewed" confirms the version the
  reviewer saw and is refused after a later save or rewrite until the page is reloaded. Transactions that write AI
  text take their locks in the same order as saving and publishing by hand (ADR
  [0081](adr/0081-v1-3-review-fixes.md)).
- **Switching the module off** stops its menu, permissions, pages and jobs; the data stays, and the "AI draft" and
  "May be out of date" marks are still shown.
- AI does not change the Delivery API. The Management API stays read-only and gains the `aiProviders` check of the
  system status and `source` and `aiReviewedAt` on the language versions of posts, pages and catalog items; no API
  can start a generation, a translation or a publication.

How to use it: [Using AI writing and translation](ai.md).

## The visitor's address

Rate limits, the audit log and inquiries need the visitor's real IP address. There is one rule and
no setting (ADR [0052](adr/0052-client-address-and-cloudflare.md)):

- When the address a request came from (the one the gateway reports, or the connection's remote
  address without a gateway) is in **Cloudflare's official address ranges**, the visitor is the
  address in `CF-Connecting-IP`.
- Otherwise the visitor is that address itself, and a `CF-Connecting-IP` header in the request is
  ignored.

So the CMS needs no configuration whether it is behind Cloudflare or not, and nobody can pose as
another visitor by forging the header. The worker reads the ranges from Cloudflare's official
endpoint once a day and stores them; when that fails the last ones stay in use, at first the ones
shipped with the version. A frontend reads the same ranges from `GET /network`, and
`resolveClientAddress()` in the SDK is the very rule the CMS applies.

## Security

- **Accounts.** Argon2id passwords of at least 12 characters; optional TOTP two-step verification;
  login rate limits and lockout; sessions stored in the database, which an admin can end.
- **Sessions and requests.** Cookies are `HttpOnly`, `Secure` and `SameSite=Lax`; writes in the
  admin are checked against CSRF; responses carry CSP, HSTS and the other security headers.
- **Secrets.** In environment variables only. Third-party secrets (the SMTP password, R2 keys, the
  secret of the Google OAuth client and its refresh token, the monitoring engines' API keys and so on) are stored encrypted
  with `ENCRYPTION_KEY`.
- **Uploads.** The type is taken from the file's content, and SVGs are sanitised (scripts, event
  handlers and external references are removed).
- **Outbound requests.** Webhooks, inquiry pushes and origin checks go to addresses an admin
  entered: http and https only, no redirects followed, the host itself and private networks
  refused by default, and the connection only uses the addresses that were checked. The data
  sources of the dashboards are reached at their providers' fixed addresses only (see "Insights");
  the address of an AI provider must be a public HTTPS address (see "AI").
- **The CMS's domain is `noindex`**, except for the media files below `/uploads/` while the site itself
  may be indexed; public pages exist on the frontend only.

Report vulnerabilities as [SECURITY.md](../SECURITY.md) describes.

## Stack

| Layer       | Choice                                                           |
| ----------- | ---------------------------------------------------------------- |
| Application | SvelteKit (adapter-node) + Svelte 5 + TypeScript                 |
| Admin       | shadcn-svelte + Tailwind CSS, Paraglide (Chinese and English)    |
| Data        | PostgreSQL + Drizzle ORM, Zod validation exported as JSON Schema |
| Queues      | pg-boss (on PostgreSQL)                                          |
| Rich text   | Tiptap                                                           |
| Images      | sharp                                                            |
| Tests       | Vitest, OpenAPI contract tests, Playwright                       |

## Read on

- The [specification](spec/README.md) (Chinese): part one is the overview, part two the admin and
  content, part three the APIs and the frontend integration, part four operations and engineering.
- The [architecture decision records](adr/README.md) (Chinese), by number. ADRs written before the
  specification was regrouped use the old chapter numbers; the appendix at the end of the
  specification maps old to new.
- The [frontend integration guide](frontend-integration.md) and
  [`examples/minimal-site`](../examples/minimal-site/README.md).
- The [deployment guide](../deploy/README.md): gateway, upgrades, backups and restoring, R2, mail,
  inquiries, the data sources of the dashboards.
- [Using AI writing and translation](ai.md): providers, facts and prompts, writing, translation and
  their limits.
- The [contributing guide](../CONTRIBUTING.md): development environment, branches and commits.
