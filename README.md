# BluePax CMS

English | [简体中文](README.zh-CN.md)

An open-source (MIT), general-purpose headless CMS for corporate websites and blogs. It provides
an admin interface and APIs only and never renders public pages: every site builds its own
frontend and talks to the CMS through the versioned Delivery API, webhooks, preview links and a
typed SDK.

- **Docker image:** `ghcr.io/bluepax/bluepax-cms` on the GitHub Container Registry.
- **npm packages, on npmjs:**
  [`@bluepax/cms-client`](https://www.npmjs.com/package/@bluepax/cms-client), the typed SDK for
  frontends, and [`@bluepax/cms-blocks`](https://www.npmjs.com/package/@bluepax/cms-blocks), the
  schemas of the standard blocks and of rich text. Both are public: installing them needs no
  token.
- **Current release:** 1.x (codename swift). The image and both packages share one version
  number; see the [changelog](CHANGELOG.md).

## Highlights

- One instance per site: its own database, domain, storage and accounts; no multi-tenancy.
- Two presets, corporate and blog, on a single codebase; optional modules can be switched on or off.
- Block pages (13 standard blocks), posts, an optional product catalog with specs and filters,
  regions and offices, and an inquiry form with mail notices and pushes to team chats.
- Working copies, reviews, scheduled publishing, revisions and rollback, signed preview links.
- Multilingual content (BCP 47 locales, RTL support); admin interface in English and Chinese.
- SEO data for the frontend: `seo` objects with JSON-LD, sitemaps, robots.txt, llms.txt, RSS,
  automatic 301s and 410s, a 404 log; site search built on PostgreSQL.
- Webhooks that name the affected frontend paths, so a frontend refreshes exactly those.
- Optional insights dashboards (from 1.1) in two tabs, SEO and GEO (administrators also have a
  settings tab): content audit, technical health, search performance and index status from Search
  Console, traffic and conversions from GA4, AI crawler visits, AI referral traffic, and citation
  monitoring in AI search. Google's data is synced once a day, citation monitoring runs weekly by
  default, and the frontend reports crawler visits as they happen; the dashboards read local data
  only.
- Optional AI writing and translation (from 1.3): connect a model provider of your own (an
  OpenAI-compatible API or the Anthropic API), draft posts from your brand facts, and translate
  posts, pages and catalog items into other languages; figures and standard numbers without a
  source are marked for checking. Whatever AI writes is a draft that must be reviewed before it
  can be published; nothing is published automatically.
- Local storage by default, with optional Cloudflare R2 mirroring and delivery.
- Daily database backups, optionally encrypted and copied to a private R2 bucket.
- SvelteKit + Node.js + PostgreSQL, shipped as one container image with docker compose. No Redis.

## Screenshots

The admin interface with the corporate preset, and the example frontend. Everything shown is
fictional demo content; the numbers of the dashboards come from local stand-ins, not from Google
or an AI engine, and the AI drafts and translations come from a local stand-in model, not from a
real provider.

|                                                                                                                                                                                  |                                                                                                                                                             |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ![The admin home: scheduled and recent publications, and the search, conversion and popular post cards](docs/images/en/dashboard.png)                                            | ![The page editor: the blocks of a page on the left, its SEO panel on the right](docs/images/en/page-editor.png)                                            |
| **Dashboard**: what is in review, new inquiries, scheduled and recent publications, and the search, conversion and popular post cards of the insights module.                    | **Block pages**: a page is a list of blocks, edited per language, with an SEO panel.                                                                        |
| ![The catalog: items with model numbers, status, category and languages](docs/images/en/catalog.png)                                                                             | ![The list of inquiries with business type, status and assignee](docs/images/en/inquiries.png)                                                              |
| **Catalog** (optional module): items, categories, specs and filters.                                                                                                             | **Inquiries** (optional module): form submissions, routing, statistics and CSV export.                                                                      |
| ![The SEO tab of the insights dashboards: clicks, impressions, click-through rate and average position](docs/images/en/insights-seo.png)                                         | ![The GEO tab of the insights dashboards: visits of AI crawlers, verified and unverified apart](docs/images/en/insights-geo.png)                            |
| **Insights · SEO** (optional module): search performance, opportunities, index status, traffic and conversions, content audit, technical health.                                 | **Insights · GEO**: AI crawler visits, AI referral traffic, citation monitoring, content readiness.                                                         |
| ![The post editor: the figures to check marked in the body of an AI draft, and the list of them below](docs/images/en/ai-writing.png)                                            | ![The page editor: the review notice of an AI translation and the figures and standard numbers the source does not have](docs/images/en/ai-translation.png) |
| **AI writing** (optional module): drafts a post from a brief; figures and standard numbers without a basis are marked, and nothing is published before a person has reviewed it. | **AI translation**: draft translations of posts, pages and catalog items, reviewed by a person before they can be published.                                |
| ![The media library: upload, folders and the images of the demo site](docs/images/en/media-library.png)                                                                          | ![The home page of the example frontend, rendered from the content above](docs/images/en/frontend.png)                                                      |
| **Media library**: folders, AVIF and WebP versions made automatically, optional R2.                                                                                              | **Your frontend**: here the [minimal example](examples/minimal-site/README.md), rendering that content.                                                     |

## How it fits together

```mermaid
flowchart LR
  visitor([Visitors]) --> frontend[Your frontend<br/>server-rendered]
  editor([Editors and admins]) --> web
  subgraph cms[cms container, one image]
    web[Admin interface and APIs] --- worker[Worker<br/>pg-boss queues]
  end
  frontend -- "Delivery Token / form key" --> web
  worker -- "Webhooks, HMAC-signed" --> frontend
  cms --- pg[(PostgreSQL)]
  cms --- uploads[(uploads volume)]
  worker -.-> r2[(optional: Cloudflare R2)]
```

- The **CMS** is one SvelteKit application with two roles in one process: `web` (admin interface
  and APIs) and `worker` (background jobs from queues that live in PostgreSQL).
- The **frontend** is yours. It calls the CMS from its server only, asks it what each requested
  path is, and renders the content. The CMS tells it by webhook what changed.
- **APIs:** Delivery (published content), Preview (working copies), Event (404 reports, crawler visits and
  301 hits), Inquiry (form submissions) and Management (system status and read-only content for internal systems),
  all described in OpenAPI 3.1.

The [architecture overview](docs/architecture.md) explains each part.

## Repository layout

| Path                    | What it holds                                                                  |
| ----------------------- | ------------------------------------------------------------------------------ |
| `apps/cms`              | The CMS: admin interface, all APIs and the worker (SvelteKit, adapter-node)    |
| `packages/cms-client`   | Published: the typed SDK for frontends and for the Management API              |
| `packages/cms-blocks`   | Published: Zod schemas, types and JSON Schema of the blocks and of rich text   |
| `packages/core`         | Module table, manifests and registry                                           |
| `packages/db`           | Database schema, migrations per module, backups, search queries                |
| `packages/jobs`         | Job queues (pg-boss)                                                           |
| `packages/storage`      | Storage drivers: local and Cloudflare R2                                       |
| `packages/presets`      | Corporate and blog presets, instance config format, defaults                   |
| `examples/minimal-site` | A minimal SvelteKit frontend that uses the SDK only: the reference integration |
| `examples/config`       | Example instance config files                                                  |
| `deploy`                | Dockerfile, docker compose file, settings, gateway examples, deployment guide  |
| `docs`                  | Architecture, frontend guide, specification, decision records, acceptance      |
| `e2e`                   | Playwright end-to-end tests                                                    |

## Quick start

The CMS, its database and the gateway that handles HTTPS all run as Docker containers; that is the
only supported way to deploy. To install on a server, follow the
[quick start of the deployment guide](deploy/README.md#quick-start): create the shared network,
start the CMS, start the Caddy gateway, open the setup wizard. Upgrades, backups and every setting
are described there too.

For a first look on your own computer you need Docker with the compose plugin. In an empty folder,
fetch the compose files and the settings:

```bash
curl -fsSLO https://raw.githubusercontent.com/bluepax/bluepax-cms/main/deploy/docker-compose.yml
curl -fsSLO https://raw.githubusercontent.com/bluepax/bluepax-cms/main/deploy/docker-compose.local.yml
curl -fsSL -o .env https://raw.githubusercontent.com/bluepax/bluepax-cms/main/deploy/.env.example
```

Open `.env`, fill in the four secrets (each has the command that generates it next to it) and remove
the `# ` in front of the lines `COMPOSE_FILE` and `ORIGIN=http://localhost:3001`. Then start it:

```bash
docker compose up -d
```

Open `http://localhost:3001` and finish the setup wizard with `BLUEPAX_INSTALL_TOKEN`.

## Connect a frontend

1. In the admin under "Integration & API", enter the frontend's base URL and issue a Delivery
   Token.
2. Install the SDK in the frontend, at the version of the CMS you run:

   ```bash
   pnpm add @bluepax/cms-client
   ```

3. On the server, create the client, read the site settings and let the CMS resolve each path:

   ```ts
   import { createCmsClient } from '@bluepax/cms-client';

   const cms = createCmsClient({
     baseUrl: 'https://cms.example.com',
     token: process.env.BLUEPAX_DELIVERY_TOKEN!,
   });

   const site = await cms.getSite({ locale: 'en' });
   const route = await cms.resolveRoute('/en/blog/hello');
   if (route.status === 200 && route.type === 'post') {
     const post = await cms.getPost(route.slug, { locale: route.locale });
   }
   ```

The [frontend integration guide](docs/frontend-integration.md) covers every step: rendering
blocks, `<head>` and JSON-LD, sitemap and robots.txt, caching and webhooks, previews, search, the
inquiry form, tracking and the visitor's real address. The
[minimal SvelteKit frontend](examples/minimal-site/README.md) does all of it with the SDK alone.
Other stacks generate a client from the OpenAPI document (`GET /api/delivery/v1/openapi.json`).

## Documentation

- [Architecture overview](docs/architecture.md): the parts of the system and how they work together.
- [Frontend integration guide](docs/frontend-integration.md): connecting a site, step by step.
- [Deployment guide](deploy/README.md): gateway, upgrades, backups, R2, mail, inquiries, the data
  sources of the dashboards.
- [Using AI writing and translation](docs/ai.md): providers, facts and prompts, writing,
  translation and their limits.
- SDK: [`@bluepax/cms-client`](packages/cms-client/README.md) and
  [`@bluepax/cms-blocks`](packages/cms-blocks/README.md).
- [Specification](docs/spec/README.md) (Chinese): the single source of truth for the implementation.
- [Architecture decisions](docs/adr/README.md) (Chinese): how the implementation interprets the specification, and why.
- [Changelog](CHANGELOG.md)
- [Contributing](CONTRIBUTING.md): development setup, branches and commit rules.
- [Security policy](SECURITY.md)
- [Code of conduct](CODE_OF_CONDUCT.md)

## License

[MIT](LICENSE)
