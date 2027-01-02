# Contributing to BluePax CMS

English | [简体中文](CONTRIBUTING.zh-CN.md)

Thanks for your interest in BluePax CMS. The [specification](docs/spec/README.md) is the
single source of truth: when a change affects behaviour, the specification is updated first,
then the code. Code, comments, commit messages and issues are written in English.

Decisions that interpret or deviate from the specification are recorded in
[docs/adr](docs/adr/README.md).

## Repository layout

```
apps/cms/            SvelteKit app: admin UI, all APIs and the startup entry
packages/core/       module manifests and registry, permissions, events (private)
packages/db/         Drizzle schema, migration sets, backups and search queries (private)
packages/jobs/       the pg-boss queues and the backup jobs; other handlers live in apps/cms (private)
packages/presets/    corporate and blog presets, instance config format (private)
packages/storage/    storage drivers: local and Cloudflare R2 (private)
packages/cms-blocks/ block and rich text schemas, published as @bluepax/cms-blocks
packages/cms-client/ typed SDK for frontends and the Management API, and the API contract, published as @bluepax/cms-client
examples/config/     fictional instance config files
examples/minimal-site/ minimal SvelteKit frontend that only uses @bluepax/cms-client (private)
deploy/              image (Dockerfile), docker compose files, Caddy gateway (deploy/README.md)
deploy/dev/          development database and S3 emulator for R2 (docker compose)
docs/                architecture overview, frontend integration guide and AI guide
docs/spec/           the specification
docs/adr/            architecture decision records
docs/acceptance/     acceptance records
docs/images/         screenshots for the README and the AI guide
e2e/                 Playwright end-to-end tests
scripts/             repository tooling: license gate, release scripts, third-party notices
```

Packages that are not published are marked `"private": true`. Only `@bluepax/cms-client` and
`@bluepax/cms-blocks` are published, to npmjs (docs/adr/0017). In the workspace their `exports`
point at the TypeScript sources; `pnpm build` writes `dist/` and `publishConfig.exports` points the
packed package there (docs/adr/0013). The Delivery API's response schemas live in
`packages/cms-client/src/contract.ts`: the CMS generates its OpenAPI document from them.

## Development setup

Requirements: Node.js 26 (see `.nvmrc`), pnpm 12 (see `packageManager` in `package.json`)
and Docker.

```bash
pnpm install                                     # also installs the git hooks
docker compose -f deploy/dev/compose.yaml up -d  # PostgreSQL and the S3 emulator (R2)
cp .env.example .env
pnpm --filter @bluepax/storage dev:bucket        # public bucket `bluepax-dev` on the emulator
pnpm --filter @bluepax/cms seed:dev              # fictional instance + admin from .env
pnpm --filter @bluepax/cms dev                   # runs pending migrations on first request
pnpm check                                       # lint, typecheck and unit tests
```

Integration tests run when `TEST_DATABASE_URL` is set and are skipped otherwise; they
wipe that database, so never point it at real data:

```bash
TEST_DATABASE_URL=postgres://bluepax:bluepax@127.0.0.1:5432/bluepax_test pnpm test
```

Cloudflare R2 is replaced by an S3 emulator in development, tests and CI (Versity Gateway in
`deploy/dev/compose.yaml`, docs/adr/0027). Tests that need it run when `TEST_S3_ENDPOINT` is
set; each creates and removes its own bucket:

```bash
TEST_DATABASE_URL=postgres://bluepax:bluepax@127.0.0.1:5432/bluepax_test \
TEST_S3_ENDPOINT=http://127.0.0.1:7070 pnpm test
```

The dev server sends R2 requests to the emulator when `.env` has `BLUEPAX_R2_ENDPOINT` (see
`.env.example`); enter the bucket printed by `dev:bucket` in Media → Storage settings. Never set
`BLUEPAX_R2_ENDPOINT` in production: it also allows http and private addresses for the public
domain. No real Cloudflare account is needed for development. `BLUEPAX_TURNSTILE_ENDPOINT` does the same
for the Turnstile check of inquiries: an address that answers like Cloudflare's `siteverify`.
`BLUEPAX_GOOGLE_ENDPOINT` points the Google account authorization (OAuth) and the Search Console and GA4 syncs of the dashboards at a
stand-in (`node e2e/fake-google.ts`, see the file's first lines): no Google account is needed for
development, and the tests never ask Google. `BLUEPAX_GEO_ENDPOINT` does the same for the five engines
of citation monitoring (`node e2e/fake-engines.ts`): no API key is needed for development, and the
tests never ask an engine or spend anything. `BLUEPAX_AI_ENDPOINT` does it for the providers of AI
writing and translation (`node e2e/fake-ai.ts`): below that address a provider's base URL may be http
and local, and a monitoring engine imported as a provider is asked there. Only the development server
(`vite dev`) uses it; a built instance ignores it unless `BLUEPAX_INSIGHTS_SCHEDULES=off` is set as well, as
the end-to-end tests do. `BLUEPAX_INSIGHTS_SCHEDULES=off` (set by `e2e/serve.ts`)
keeps the worker from starting the dashboards' timed jobs by itself, so an end-to-end run cannot
meet the daily scan, a sync or a monitoring run it did not start.

Integration tests also fail on a query sent while another one still runs on the same database
client, which pg 9 refuses. A transaction holds one client, so code that may run in one reads in
parallel with `allQueries` from `@bluepax/db` (side by side on the pool, one after another in
a transaction) instead of `Promise.all`.

Give every suite that uses the database an explicit timeout (`{ timeout: 30_000 }` on its
`describe`): on CI runners a disk stall can make a test that normally takes half a second take
several, beyond Vitest's default of 5 seconds.

End-to-end tests (Playwright, `e2e/`) drive the built CMS on an empty database
(`<TEST_DATABASE_URL>_e2e`) and the built example frontend through setup, permissions,
publishing, the Delivery API and the frontend:

```bash
pnpm exec playwright install chromium   # once
pnpm build
TEST_DATABASE_URL=postgres://bluepax:bluepax@127.0.0.1:5432/bluepax_test \
TEST_S3_ENDPOINT=http://127.0.0.1:7070 pnpm e2e   # without the emulator the R2 tests are skipped
```

New migrations are generated per migration set (`core` or a module ID) from
`packages/db/src/schema/<set>.ts`:

```bash
pnpm --filter @bluepax/db generate <set> <label>
```

Git hooks (installed by `pnpm install`):

- `commit-msg` checks the commit message with commitlint.
- `pre-push` runs lint, typecheck, unit tests and the production build (`pnpm build`).

## Branches (BluePax Flow)

| Branch                   | Purpose                                                     |
| ------------------------ | ----------------------------------------------------------- |
| `main`                   | Releases only. Every commit is a release merged from `dev`. |
| `dev`                    | Default branch for development and hotfixes.                |
| `feature/xxx`, `fix/xxx` | Branch off `dev`, named after the main feature or fix.      |

1. Fork the repository and create `feature/xxx` or `fix/xxx` from the latest `dev`.
2. Before opening a pull request, merge the latest `dev` into your branch and make sure CI passes.
3. Open the pull request against `dev`. It is merged with a merge commit; squash and rebase
   merges are disabled, and history is never rewritten.

Hotfixes use `fix/xxx` branches too. The repository owner merges their own branches, hotfixes
included, locally with `git merge --no-ff` and pushes `dev` directly (the owner bypasses the
pull request rule); the `pre-push` hook replaces the CI pre-check, and CI still runs after the
push, except for a push that only changes documents (Markdown files and `docs/`).

## Commit messages

```
<type>[(scope)][!]: <description> [#issue]

[optional body]

Signed-off-by: Your Name <you@example.com>
```

- Types: `feat`, `fix`, `perf`, `refactor`, `docs`, `test`, `build`, `ci`, `revert`, `chore`.
- Scope is optional. When given, it is a module ID or a package name, for example
  `feat(storage): add R2 backfill #42`. Allowed scopes:
  - core modules: `dashboard`, `site`, `pages`, `posts`, `media`, `seo`, `api`, `users`
  - optional modules: `catalog`, `inquiries`, `regions`, `tracking`, `insights`, `ai`
  - apps and packages: `cms`, `core`, `db`, `jobs`, `presets`, `storage`, `cms-blocks`,
    `cms-client`, `minimal-site`, `deploy`
  - housekeeping: `deps`, `release`
- The description is an imperative sentence in English, lowercase, without a trailing period.
- `!` or a `BREAKING CHANGE:` footer marks a breaking change.

CI checks every commit of a pull request and of every push to `dev` with commitlint, and runs
lint, typecheck, unit and integration tests (against PostgreSQL, including the Delivery API
contract tests), the end-to-end tests, the license gate and the build; CodeQL runs alongside. Commits made by Dependabot are exempt from the commit message rules,
because its subject format cannot be configured.

## Developer Certificate of Origin

By contributing you certify the [Developer Certificate of Origin](https://developercertificate.org/).
Sign off every commit with `git commit -s`; commits without a `Signed-off-by` line fail the check.

## Code of conduct

This project follows the [Contributor Covenant](CODE_OF_CONDUCT.md).
