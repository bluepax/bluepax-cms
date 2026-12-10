# Changelog

All notable changes to this project are documented in this file.

## 1.0.0-beta.56 - 2026-12-10

### Documentation

- Record the dist-tags of the first npmjs publish

## 1.0.0-beta.54 - 2026-12-10

### Features

- **db:** Record backup runs, hook into the migration lock and stop pg_dump on demand
- **presets:** Add the backups section to the instance configuration
- **jobs:** Add the pg-boss job queue and the backup job
- **cms:** Start the worker role and take daily backups
- **site:** Add settings → backups with schedule, files, results and downloads
- **db:** Add the drafts and revisions tables
- **pages:** Keep live pages unchanged until their working copy is published
- **posts:** Publish posts and their shared fields from working copies
- **api:** Preview the working copies of pages and posts
- **minimal-site:** Say when a preview shows unpublished changes
- **cms:** Show working copies, version history and rollback in the editors
- **db:** Add the publish_schedules table
- **jobs:** Add the publish queue for scheduled publications
- **pages:** Schedule the publication of a language
- **posts:** Schedule posts and confirm shared changes when scheduling
- **cms:** Publish scheduled content from the worker
- **cms:** Schedule, reschedule and cancel publications in the editors
- **db:** Add the webhook settings and the webhook_deliveries table
- **jobs:** Add the webhook and cleanup queues
- **cms-client:** Verify webhooks and describe their events
- **cms:** Write webhook deliveries in an outbox and send them from the worker
- **api:** Store the webhook settings, list and resend deliveries
- **pages:** Announce published, unpublished, moved and deleted pages
- **posts:** Announce posts, categories, tags and authors
- **media:** Announce replaced media files
- **site:** Announce changes of the site settings, navigation and entities
- **api:** Describe webhooks in the OpenAPI document
- **cms:** Configure webhooks and inspect deliveries on the integration page
- **minimal-site:** Receive webhooks and drop cached responses
- **db:** Add the redirects and not_found_log tables
- **presets:** Keep the 404 log and the audit log for configurable days
- **cms-client:** Add the SEO data, the Event API and the XML writers
- **seo:** Keep a redirect table, a 404 log and the SEO settings
- **seo:** Write 301 and 410 entries when content moves or is deleted
- **api:** Serve the SEO data and the Event API
- **cms:** Manage redirects, the 404 log and the SEO settings
- **minimal-site:** Serve the SEO files, follow redirects and report 404s
- **db:** Give the translation tables search vectors
- **cms-client:** Add site search and snippetParts
- **api:** Serve site search
- **minimal-site:** Add a search page and a header search box
- **db:** Allow management tokens
- **jobs:** Report waiting and failed jobs per queue
- **cms-client:** Add the management api client and contract
- **api:** Serve the management api and the system status
- **api:** Issue management tokens and show the system status to admins

### Bug fixes

- **release:** Let the release commit on main pass commitlint and git-cliff
- **db:** Wait for pg_dump to exit before removing the partial dump
- **cms:** Give the admin its own error pages for 403, 404 and 500
- **cms-client:** Remember delivery IDs for a duration on the store's clock
- **media:** Refuse an svg when dompurify returns no dom

### Refactoring

- **api:** Share the token and response helpers between the apis

### Documentation

- Record the v1.0.0-beta.34 release in the m1 acceptance
- Explain installing the npm packages from github packages
- Mark the branch rules and package visibility done in the m1 acceptance
- Move the npm packages from github packages to npmjs in the spec
- Point the readmes and the example at the npm packages on npmjs
- Plan m2 and record the job queue and backup decisions
- **deploy:** Describe daily backups, restoring them and a separate worker
- Start the m2 acceptance record with the backup checks
- Mark the admin error page follow-up of the m1 acceptance as fixed
- **deploy:** Say that a restored instance briefly lists the old worker
- Decide working copies, version snapshots and rollback
- Record the acceptance of working copies, revisions and rollback
- Decide how pages and posts are published on schedule
- Record the acceptance of scheduled publishing
- Decide how webhooks are sent, retried and verified
- Point the earlier decisions at the webhook ADR
- Record the acceptance of webhooks
- Settle the seo module in the specification
- Decide the redirect table, the SEO data and the 404 log
- Point the earlier decisions at the seo ADR
- Record the acceptance of seo
- Let the webhook delivery store count its 24 hours itself
- Specify site search and record its decisions
- Point the earlier decisions at the search ADR
- Record the acceptance of search
- Specify the management api and record its decisions
- Record the acceptance of the management api

### Other

- **release:** Publish the npm packages to npmjs with trusted publishing
- **cms-client:** Publish to npmjs and explain installing from there
- **cms-blocks:** Publish to npmjs and explain installing from there
- Check backups end to end
- Give every database suite an explicit timeout
- **deps:** Bump the minor-and-patch group across 1 directory with 6 updates
- Check the admin error pages end to end
- Check working copies, publishing and rollback end to end
- Check scheduled publishing end to end
- **cms:** Check webhook events, deliveries, retries and cleanup
- Check webhooks end to end
- **deps:** Update cross-spawn to 7.1.2
- Check redirects, SEO files and 404 reports end to end
- **jobs:** Give every partial backup file its own time
- **deps:** Bump the minor-and-patch group across 1 directory with 28 updates
- Check site search end to end
- **deps:** Update minimatch to 11.0.12
- Check the management api end to end

## 1.0.0-beta.34 - 2026-11-27

### Features

- **core:** Add module manifest and registry
- **db:** Add core schema and locked startup migrations
- **cms:** Add sveltekit app with startup and health endpoint
- **users:** Add accounts, roles, sessions and the admin shell
- **presets:** Add corporate and blog presets and the instance config format
- **cms:** Add the setup wizard and unattended initialisation
- **presets:** Add publisher, brand terms and instant messaging to the site config
- **db:** Add the site tables for legal entities, locations and navigation
- **site:** Add the site settings module and admin pages
- **storage:** Add the storage driver interface and the local driver
- **db:** Add the media tables
- **presets:** Add the media cache lifetime and upload limits to the storage config
- **media:** Add the media library on local storage
- **cms-blocks:** Define the standard blocks and rich text with zod
- **pages:** Add block pages with language versions, status and seo panel
- **posts:** Add posts, categories, tags and authors
- **site:** Explain the publisher image fallbacks in the settings
- **presets:** Validate route templates and build frontend paths
- **site:** Edit route templates and resolve frontend paths
- **api:** Add delivery tokens and the preview secret
- **api:** Serve the delivery api with seo objects and safe html
- **api:** Add the integration page and preview links
- **cms-client:** Add the typed delivery api client
- **minimal-site:** Add the minimal sveltekit frontend example
- **db:** Back up the database with pg_dump before migrations
- **cms:** Back up before migrating and check deployment settings at startup

### Bug fixes

- **core:** Accept only object.event webhook event names
- **cms:** Import shadcn and animation styles by path
- **deps:** Update sharp to 0.35.5 for the librsvg vulnerability
- **storage:** Trim trailing slashes without a backtracking regex
- **presets:** Trim the frontend base URL without a backtracking regex
- **users:** Check e-mail addresses without a backtracking regex
- **posts:** Stop running parallel queries on one transaction client

### Documentation

- Add design specification
- Add readme, license and contribution guides
- Add code of conduct
- Publish npm packages to github packages
- Document the development database and migrations
- Add architecture decision records and contributor details
- Sync the specification with the design document
- Describe the owner workflow and the settled license rule
- Run the production build before every push
- Record the instance config and setup decisions
- Record the site settings decisions
- Record the media module decisions
- **pages:** Record the block page decisions in adr 0009
- **posts:** Record the posts decisions in adr 0010
- **site:** Keep the publisher image out of the instance config
- **site:** Record the route template decisions in adr 0011
- **api:** Record the delivery api decisions in adr 0012
- **cms-client:** Record the sdk and package decisions in adr 0013
- **minimal-site:** Record the example frontend decisions in adr 0014
- **deploy:** Document the deployment and record the decisions in adr 0015
- Record the m1 acceptance and the decisions in adr 0016

### Reverts

- Undo the unconventional funding username commit

### Other

- Set up pnpm workspace and tooling
- Add ci, codeql and dependabot configuration
- Publish releases to github packages with the workflow token
- Check licenses of all workspace packages
- Lint and format svelte files
- Run integration tests on postgres and build the app
- Run the release script tests next to the workspace projects
- Skip commit message rules for dependabot commits
- Fix the github username in funding.yml
- Run the production build in the pre-push hook
- **media:** Give the image processing tests more time
- **api:** Check delivered media urls without hostname regexes
- **cms-blocks:** Publish the package with built files and json schemas
- **deploy:** Add the image and the docker compose quick start
- **release:** Build and push the image to GHCR
- **deps:** Bump the minor-and-patch group with 5 updates
- **deps:** Bump jsdom from 30.1.3 to 31.0.1
- **deps:** Bump tailwind-variants from 3.3.1 to 4.0.2
- **api:** Reject response fields the delivery contract does not describe
- **users:** Check the admin routes with the seeded editor role
- Add playwright end-to-end tests of the m1 flows
- **db:** Fail database tests on overlapping queries on one client

