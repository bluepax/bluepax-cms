# Changelog

All notable changes to this project are documented in this file.

## 1.4.3 - 2027-01-02

### Bug fixes

- **cms:** Lead back to the page an editor was opened from
- **insights:** Drop the no internal links category from the content audit
- **cms:** Correct admin texts that no longer match what the CMS does
- **seo:** Keep percent signs when redirects are exported and edited
- **seo:** Refuse redirect files whose quotes are not in order
- **cms:** Highlight search results written in combining characters
- **cms:** Keep search snippets short and search as far as the database
- **cms:** Do not publish scheduled content of a module that is off
- **cms:** Keep a scheduled time in the second of two equal hours
- **insights:** Rank the addresses of popular posts by all their views
- **ai:** Treat figures that are a whole text as part of the source

### Documentation

- Record the release of 1.4.2
- **cms:** Specify the links back to where a page was opened
- **insights:** Specify the content audit without internal links
- Bring the spec and the documents in line with the implementation
- Check the documents against the latest changes and the project's state
- Specify how the fixes of issues 20-27 behave
- Name 1.4.3 in the upgrade notes and the install examples

## 1.4.2 - 2027-01-01

### Bug fixes

- **cms:** Keep the page in place when a list is filtered or paged
- **cms:** Keep the filter and the folder when a form is sent
- **seo:** Point page N of a list at itself
- **media:** Let search engines index media while they may index the site
- **seo:** Keep the crawlers turned away while indexing is off

### Documentation

- Record the release of 1.4.1
- Specify the pages of a list for search engines and the indexing of media
- Name 1.4.2 in the upgrade notes and the install examples

## 1.4.1 - 2027-01-01

### Features

- **seo:** Count 22 more search engines and ai crawlers

### Bug fixes

- **cms:** Open the webhook deliveries with the failed ones

### Documentation

- Record the release of 1.4.0
- Specify that the deliveries open with the failed ones
- Specify how the built-in crawlers grow
- Name 1.4.1 in the examples and describe the upgrade to it

## 1.4.0 - 2027-01-01

### Breaking changes

- **site:** [**breaking**] Store times in UTC only and show them in the viewer's time zone

### Features

- **minimal-site:** Show times in the time zone of the visitor's browser

### Bug fixes

- **cms:** Keep what is typed when the browser reports its time zone

### Documentation

- Record the release of 1.3.0
- Explain times in UTC, the visitor's time zone and the upgrade to 1.4
- Correct the upgrade to 1.4, a frontend made for 1.3 keeps working
- Point older records and comments at the time zones of 1.4
- Name 1.4.0 in the examples of installing and upgrading
- Call the removed setting by the name the admin gave it

### Other

- **cms:** Cover the time zones of accounts, browsers and visitors end to end

## 1.3.0 - 2026-12-31

### Features

- **ai:** Add the module with its providers, the call entry and the monthly cost limit
- **ai:** Add the brand facts and the prompt templates
- **posts:** Require a review before an ai draft is published
- **ai:** Add ai writing
- **ai:** Mark figures and standard numbers without grounds in ai drafts
- **ai:** Translate posts, pages and catalog items into drafts
- **ai:** Turn dashboard keywords and questions into writing topics
- **ai:** Fill the other languages of a form with ai translations

### Bug fixes

- **ai:** Mark the tab of the page that is open
- **ai:** Keep an engine's key from a provider that moved
- **ai:** Word counts as labels in English, add the messages of the review fixes
- **ai:** Count the calls a provider does not account for
- **ai:** Refuse inline marks an answer gets wrong, cut text at whole characters
- **ai:** Read dimensions, separators and chained standards in the check
- **ai:** Keep reviews, sources and other people's edits safe around AI text
- **api:** Tell the source of pages and catalog items in the management api
- **ai:** Leave a model that thinks first room for the outline
- **ai:** Word the hints as the module behaves, name a failed translation as one
- **ai:** Read an escaped entity in an item's description only once

### Refactoring

- **insights:** Share the spend ledger and the provider request helpers

### Documentation

- **cms:** Record the release of 1.2.1
- **deploy:** Explain how to run the frontend in a container
- **ai:** Describe the AI providers in the spec and record the decisions (ADR 0073, 0074)
- **ai:** Record the acceptance of the module skeleton and the providers
- **ai:** Specify the brand facts and the prompt templates
- **ai:** Record the acceptance of the brand facts and the prompt templates
- **ai:** Describe ai writing and the review before publishing in the spec
- **ai:** Record the decisions on ai writing
- **ai:** Record the acceptance of ai writing
- **ai:** Name the chapters the spec changed in
- **ai:** Describe the check of figures and standard numbers in the spec
- **ai:** Record the decisions on the check of ai drafts
- **ai:** Record the acceptance of the check of ai drafts
- **ai:** Describe ai translation in the spec
- **ai:** Record the decisions on ai translation
- **ai:** Record the acceptance of ai translation
- **ai:** Hand dashboard keywords and questions over to ai writing
- **ai:** Record the acceptance of the dashboard topics
- **ai:** Translate names by filling in the form
- **ai:** Record the acceptance of the translation of names
- **ai:** Add the acceptance items of the ai module to the spec
- **ai:** Spell out the ai sections in the example configs
- **ai:** Describe the ai module in the architecture, deployment and sdk docs
- **ai:** Add the guide to the ai module and its screenshots
- **ai:** Record the docs wrap-up of 1.3
- **ai:** Record the fixes of the 1.3 review
- **ai:** Record the acceptance of 1.3 with real providers
- **ai:** Record the comparison with the providers' bills
- **ai:** Bring the spec and the guides in line with the module before 1.3.0
- **ai:** Record the docs audit before 1.3.0
- Name 1.3.0 in the install examples

### Other

- **deps:** Bump the minor-and-patch group with 3 updates
- Skip the checks for pushes that change documents only
- **api:** Send webhook deliveries to a sink after the webhook test
- **deps:** Bump nodemailer from 10.6.7 to 11.4.1
- **deps:** Update minimatch to 11.0.28
- **cms:** Walk the AI providers end to end against a local stand-in
- **cms:** Walk the fact library and the prompt templates end to end
- **ai:** Cover ai writing end to end
- **ai:** Give the export test of the library time under a full run
- **ai:** Check the audit log and the management answer of ai drafts
- **ai:** Cover the check of figures and standard numbers
- **ai:** Cover ai translation
- **ai:** Cover the topics handed over by the dashboards
- **ai:** Cover the translation of names
- **ai:** Teach the stand-in careless and hostile answers
- **ai:** Fix the refusals of translation records as tests
- **ai:** Take the luck out of the 1.3 e2e cases
- **ai:** Write the field numbers of the stand-in's translation as numbers
- **ai:** Give the linear time check of the grounding room on a busy machine

## 1.2.1 - 2026-12-29

### Bug fixes

- **minimal-site:** Allow the listed hosts without tracking code
- **minimal-site:** Keep the server's address of the cms out of the policy

### Documentation

- **cms:** Record the release of 1.2.0
- **cms:** Check the documents before the release of 1.2.1

## 1.2.0 - 2026-12-29

### Features

- **posts:** Add addresses for all posts and all categories
- **minimal-site:** Show all posts and all categories
- **cms:** Redesign the admin

### Bug fixes

- **deploy:** Let a gateway container reach the CMS over a shared network
- **site:** Put the site and its publisher in one settings card
- **media:** Add the missing space before the size of an image

### Documentation

- **cms:** Record the release of 1.1.2 and why 1.1.1 was not published
- **deploy:** Support docker containers as the only way to deploy
- **deploy:** Describe the container gateway in the other guides
- **deploy:** Record the installation done by following the guide
- **deploy:** Recommend a single container with the web role
- **posts:** Add addresses for all posts and all categories to the spec
- **posts:** Explain the list pages in the integration guide
- **cms:** Describe the redesigned admin in the spec
- **cms:** Retake the screenshots of the admin
- **cms:** Check the documents before the release of 1.2.0

## 1.1.2 - 2026-12-28

### Documentation

- Name 1.1.2 in the install examples and the upgrade from 1.1.0

### Other

- Wait for the fourth message before closing one
- Leave more room when the clock of the messages test is stopped

## 1.1.1 - 2026-12-28

### Bug fixes

- **cms:** Show results of actions as floating messages
- **cms:** Move the results of every admin page to the floating messages
- **cms:** Write refusals that stand without the list after them

### Refactoring

- **minimal-site:** Replace the deprecated const tags with declaration tags
- **cms:** Replace the deprecated svelte actions, class directives and const tags

### Documentation

- **cms:** Record the merge into dev and the release of 1.1.0
- Describe the floating results of the admin
- Name 1.1.1 in the install examples and explain the upgrade from 1.1.0

### Other

- **deps:** Bump the minor-and-patch group with 18 updates
- **cms:** Ignore the deprecation warnings of svelte 5.62
- Read results of actions from the floating messages

## 1.1.0 - 2026-12-28

### Features

- **presets:** Add the insights section and cap the brand terms
- **db:** Switch insights off once on instances that upgrade
- **cms-client:** Describe the data source check of the system status
- **insights:** Add the module, its pages and the technical health panel
- **db:** Log the brand terms an upgrade takes off
- **db:** Add the tables and the queue of the content scan
- **insights:** Add the content audit and content readiness panels
- **db:** Add the tables of the crawlers, their visits and the 301 hits
- **cms-client:** Report crawler visits and 301 hits
- **seo:** Keep one list of crawlers for robots.txt and the statistics
- **insights:** Count crawler visits and 301 hits and show them
- **minimal-site:** Report crawler visits and 301 hits
- **db:** Add the tables and the queue of the Search Console sync
- **insights:** Sync Google Search Console and show its three panels
- **db:** Add the tables and the queue of the GA4 sync
- **insights:** Sync GA4 and show traffic, conversions and AI referrals
- **insights:** Store citation monitoring and name its queue
- **insights:** Ask four engines and keep to a monthly cost limit
- **insights:** Show citation monitoring, its questions and its settings
- **insights:** Put search, conversion and popular post cards on the home
- **insights:** Ask deepseek in citation monitoring
- **insights:** Sign in with a Google account for Search Console and GA4

### Bug fixes

- **insights:** Name the data source in the system status and title the search charts
- **insights:** Show why the Search Console test failed without a reload
- **insights:** Link the search card to the panel that exists
- **insights:** Give the four numbers of the search card two columns
- **insights:** Keep citation monitoring under its cost limit when things go wrong
- **insights:** Keep a run's cost out of what viewers are handed
- **insights:** Let the Google syncs catch up, and stop one that is overtaken
- **insights:** Take crawler and 301 reports whatever their order or oddities
- **insights:** Judge links to files and to the page itself as the spec says
- **insights:** Take the home page from its route, and tidy what lint found
- **insights:** Ask only for the scan's state while a scan runs
- **insights:** Three small things the 1.1 review listed for later
- **seo:** Leave a path too long for an index out of the counts
- **insights:** Check the permission before anything else when signing in with Google
- **insights:** Read the source of a gemini citation from its title and list only site properties
- **insights:** Say in the system status that monitoring may have stopped at the cost limit
- **insights:** Correct ten admin texts and three comments that were out of date
- **presets:** Cut an AI source at its first separator without backtracking

### Documentation

- **cms:** Record the release of 1.0.1
- **cms:** Add chinese versions of the community files
- **cms:** Add screenshots to the readme
- **cms:** Record the acceptance of the readme screenshots
- **cms:** Show the media library instead of the system status in the readme
- **cms:** Update three chapter numbers left from before the regrouped specification
- **cms:** Record the replaced screenshot and the chapter numbers
- **insights:** Specify the dashboards' skeleton and the order of 1.1
- **insights:** Record the acceptance of the dashboards' skeleton
- **insights:** Specify the content scan behind two panels
- **insights:** Record the acceptance of the content panels
- **insights:** Specify the crawlers, their visits and the 301 hits
- **insights:** Record the acceptance of the crawler statistics
- **insights:** Describe the Google key and the Search Console panels
- **insights:** Record the acceptance of Search Console and explain the set-up
- **insights:** Describe GA4, the traffic panel and the AI referral panel
- **insights:** Record the acceptance of GA4 and explain the set-up
- **insights:** Specify citation monitoring and its four engines
- **insights:** Record the acceptance of citation monitoring
- **insights:** Say that whole-word matching is not for Latin letters only
- **insights:** Specify the dashboard cards of the insights module
- Bring the readers' documents up to the 1.1 dashboards
- Show the insights dashboards in the readme
- **insights:** Record the acceptance of the dashboard cards
- **insights:** Say what was not rechecked in the decision record
- **insights:** Write the fixes of the 1.1 review into the spec
- **insights:** Record the fixes of the 1.1 review (ADR 0062)
- **insights:** Add deepseek as the fifth monitoring engine to the spec (ADR 0063)
- **insights:** Describe the deepseek engine and what is left to verify for real
- **insights:** Authorize a Google account instead of a service account in the spec (ADR 0064)
- **insights:** Explain authorizing a Google account and what is left to verify for real
- **insights:** Correct the google cloud steps and the cost of a question after the real acceptance
- **insights:** Record what was checked for real at google analytics and the engines
- **insights:** Record the acceptance on real services and the decisions taken (ADR 0065)
- **insights:** Bring the spec in line with what 1.1 does (rev 466)
- **cms:** Correct the readers' documents before 1.1.0 and explain the upgrade from 1.0
- **insights:** Record the documentation audit before 1.1.0 (ADR 0066)

### Other

- **insights:** Cover the dashboards end to end
- **cms:** Walk a content problem from the scan to its fix
- **cms:** Walk crawler visits from the example frontend to the dashboards
- **cms:** Walk the Search Console key, a sync and the panels end to end
- **cms:** Walk the GA4 property, a sync and the two panels end to end
- **cms:** Walk citation monitoring end to end against stand-in engines
- **cms:** Wait for the GA4 sync to be asked for before waiting for its end
- **cms:** Walk the insights cards of the home end to end
- **insights:** Type the verifier stand-in of the viewer data test
- **insights:** Keep an end-to-end run clear of the clock and stricter with Google
- **insights:** Have the unindexed address there from the first check
- **insights:** Keep the monthly limit test independent of today's date

## 1.0.1 - 2026-12-22

### Features

- **tracking:** Warn against GTM where Google cannot be reached
- **cms-client:** Recognise requests that came through Cloudflare
- **cms:** Take the visitor's address from Cloudflare when the request came through it
- **minimal-site:** Show Turnstile in the language of the page
- **minimal-site:** Send the visitor's real address behind Cloudflare

### Documentation

- **cms:** Record the release of 1.0.0
- **cms:** Describe the visitor's address behind Cloudflare
- **deploy:** Explain the visitor's address with and without Cloudflare
- **cms:** Record the acceptance of the visitor address work
- **cms:** Regroup the specification into four parts and 29 chapters
- **cms:** Point chapter references at the regrouped specification
- **deploy:** Default to the latest image and advise a DMARC record
- **cms-client:** Open the README with the project and the integration steps
- **cms-blocks:** Say where the package fits and drop the beta notes
- **cms:** Add the architecture overview and the frontend integration guide
- **cms:** Rewrite the READMEs for 1.0 with the system and the repository layout
- **cms:** Record the regrouped specification and the documentation work

### Other

- **cms:** Cover the visitor address check, GET /network and the GTM note
- **deploy:** Describe the image on its package page

## 1.0.0 - 2026-12-22

### Bug fixes

- **cms:** Call the WeCom group robot by its new name, message push
- **cms:** Stop the push warning of the system status after a resend

### Documentation

- **cms:** Record the online stage of the M4 acceptance
- **cms:** End the push warning once a failed push was sent again
- **cms:** Record the password reset mail and the push warning change

## 1.0.0-beta.90 - 2026-12-21

### Features

- **storage:** Add the r2 driver and a local s3 emulator
- **media:** Connect and test cloudflare r2 in the storage settings
- **db:** Track the derived files of media
- **jobs:** Add the image queue
- **media:** Make derived files in the worker
- **media:** Show the processing of derived files
- **db:** Track mirror uploads and deletions of media
- **storage:** Keep Content-Disposition with R2 objects
- **jobs:** Add the mirror queue
- **presets:** Allow the mirror storage mode
- **media:** Strip external references from SVG files
- **cms-client:** Describe the storage sync check
- **media:** Mirror media to R2 in the worker
- **media:** Show and switch the R2 mirror
- **presets:** Add the media distribution origin to the storage config
- **db:** Record full verifications of media against R2
- **jobs:** Add the verify queue for full verifications
- **media:** Switch the media origin between the CMS and R2
- **media:** Verify local storage against R2
- **cms:** Report the media origin and the latest verification
- **media:** Switch the origin and run full verifications in the admin
- **minimal-site:** Allow both media prefixes in the CSP
- **db:** Record origin checks of the frontend
- **jobs:** Add the origin-check queue
- **cms-client:** Describe the origin check in the management contract
- **media:** Check which origin the frontend's media come from
- **api:** Start and read origin checks through the management api
- **cms:** Show origin checks on the storage and about pages
- **jobs:** Encrypt the daily backups and sync them off-site
- **cms:** Switch daily backups off and set up the off-site backup
- **cms:** Ship a command to restore from the off-site backup
- **core:** Let manifests declare conversion events
- **db:** Record when the editor role got a module's permissions
- **presets:** Add the tracking section to the instance configuration
- **cms-client:** Add tracking to the site contract
- **cms:** Switch optional modules on and off in the admin
- **tracking:** Add the tracking module
- **minimal-site:** Output the tracking code under a nonce
- **db:** Add the regions and regional offices tables
- **presets:** Keep the relation types of offices in the instance config
- **cms-blocks:** Give the service network block its fields
- **cms-client:** Add listRegions and the regions.updated event
- **regions:** Manage regions and offices and deliver the service network
- **minimal-site:** Render the service network block
- **db:** Add the catalog tables
- **presets:** Keep the catalog definitions in the instance config
- **catalog:** Manage catalog types, categories, items, specs and brands
- **site:** Let the admin choose the available blocks
- **presets:** Add the route templates of the catalog
- **db:** Add the model key of catalog items
- **cms-client:** Read the catalog and verify its previews
- **catalog:** Deliver the catalog at addresses of its own
- **minimal-site:** Show the catalog's type, category and item pages
- **cms-blocks:** Let rich text hold catalog item cards
- **cms-client:** Describe catalog blocks, cards and related items
- **catalog:** Show the catalog in pages, posts and menus
- **minimal-site:** Render catalog blocks, cards and the selector bar
- **db:** Store the address of a language that goes offline
- **db:** Add the mail log and password resets
- **jobs:** Add the mail queue
- **cms:** Send mail and reset passwords by mail
- **cms:** Report mail in the system status
- **presets:** Add the inquiries section
- **db:** Add inquiries, their notes and the form key
- **cms-client:** Describe, check and submit the inquiry form
- **inquiries:** Take, list and export inquiries
- **db:** Add the routing rules of inquiries
- **presets:** Configure who is told about an inquiry
- **cms-client:** Remember where a visitor came from
- **inquiries:** Route inquiries and mail their recipients
- **minimal-site:** Show the inquiry form and pass inquiries on
- **minimal-site:** Note the page an inquiry was written from
- **db:** Note when an inquiry left the spam and what was submitted
- **cms:** Page the mail log and send all failed mails again
- **inquiries:** Mail inquiries to addresses only
- **inquiries:** Push new inquiries to chat bots and other systems
- **inquiries:** Count inquiry pushes in the system status
- **cms-client:** Read content and inquiries with the management client
- **api:** Read content and inquiries through the Management API
- **cms-client:** Allow a null visitor and export the search limits
- **db:** Index publications and copies in review for the admin home
- **dashboard:** Show what needs attention on the admin home

### Bug fixes

- **cms:** Ask on the submit button so cancel stops enhanced forms
- **cms:** Word the origin check counts as label and number
- **cms:** Say what the off-site status counts before the first copy
- **cms:** Give the off-site copies in R2 as label and number
- **storage:** Ask R2 for the stored bytes, not a compressed answer
- **media:** Say that cached copies keep the old cache lifetime
- **catalog:** Count only the spec values an item shows as in use
- **catalog:** Publish an item only in languages its category has
- **catalog:** Keep the item editor's side controls from breaking the form
- **catalog:** Give roles with part of the catalog a menu entry
- **catalog:** Keep redirects and webhooks right for moved addresses
- **api:** Answer 400 to U+0000 and find nothing for a slug that is too long
- **cms-client:** Export the types of the selector bar and category cards
- **minimal-site:** Keep the categories of a type page that only has a page number
- **cms:** Redirect the old address of an author page that was switched off
- **cms:** Refuse null characters in admin requests
- **cms-client:** Count a line break of a posted form once
- **inquiries:** Do not forbid the answer a mail asks for
- **cms-client:** Make a repeated submission safe and keep the campaign
- **inquiries:** Lose and repeat nothing when inquiries are handled
- **minimal-site:** Say what is known about an inquiry without an answer
- **inquiries:** Warn only of failed pushes that can be sent again
- **inquiries:** Defuse mentions after cleaning and fit Feishu's whole body
- **inquiries:** Keep inquiries and resends safe from deleted addresses
- **api:** Give null for hits without a working copy and search in one pass
- **posts:** Show the menu entry to roles with only categories or authors
- **users:** Open the requested page after the login
- **cms:** Lock outbox rows in id order in the daily clean-up
- **cms:** Keep the admin menu on one scrolling row on narrow screens
- **cms:** Show every admin time in the site time zone

### Performance

- **jobs:** Work through image and mirror backlogs without waiting for each poll
- **cms:** Read the settings, not the dictionaries, on a request
- **catalog:** Search models and names through their indexes

### Refactoring

- **cms:** Share the hand-over and clean-up of the webhook outbox

### Documentation

- Plan M3 and specify the R2 connection
- Document the r2 setup and record its acceptance
- Specify image jobs and record the decisions
- **deploy:** Describe the image jobs and their concurrency
- Record the image jobs acceptance
- Specify media mirroring and record the decisions
- **deploy:** Describe mirroring media to R2
- Record the R2 mirror acceptance
- Specify the media origin switch and full verification
- **deploy:** Describe the media origin and full verification
- Record the media origin acceptance
- Specify the frontend origin check
- Note how the origin check counts and reads pages
- **deploy:** Describe the frontend origin check
- Record the acceptance of the origin check
- Specify the backup switch and the encrypted off-site backup
- **deploy:** Describe the off-site backup and its restore
- **deploy:** Sync once after restoring from the off-site backup
- Record the acceptance of the off-site backup
- **deploy:** Describe Cloudflare's cached copies and its HEAD answers
- Record the fixes from accepting M3 on real R2
- Record the acceptance of M3 on real R2
- Specify the module switches and the tracking settings
- Record the acceptance of the module switches and tracking
- Specify regions, offices and the service network block
- Record the decisions and the acceptance of regions and offices
- Align the tables of the M4 acceptance record
- Specify the catalog's data, admin and available blocks
- Record the decisions and the acceptance of the catalog admin
- Record the catalog review, its decisions and its checks
- Fill in the test counts of the catalog review
- Specify the delivery of the catalog
- Record the acceptance of the catalog's delivery
- Specify the catalog in pages, posts and menus
- Record the acceptance of the catalog's embeds
- Decide what moves while catalog content is offline or switched off
- Record the acceptance of the catalog delivery fixes
- Record the fixes of the review leftovers
- Specify mail and password reset by mail
- Record mail, its setup and its acceptance
- **inquiries:** Specify inquiries and record the decisions
- **inquiries:** Record the acceptance of the first part and the setup
- **inquiries:** Settle business types, routing and mails
- **inquiries:** Record routing, mails and the form
- **inquiries:** Record the acceptance of the second part
- **inquiries:** Specify the fixes of the mail and inquiries review
- **inquiries:** Record the fixes of the mail and inquiries review
- **inquiries:** Mail inquiries to addresses only
- **inquiries:** Record that only addresses get the mail of inquiries
- **inquiries:** Specify inquiry webhooks and their templates
- **deploy:** How to set up inquiry pushes to chat bots
- **inquiries:** Record the acceptance of inquiry pushes
- **inquiries:** Record the review fixes of inquiry pushes
- **api:** Specify reading content and inquiries through the Management API
- **api:** Record the acceptance of reading content and inquiries
- **api:** Limit the admin search and fix the wording of 409
- **api:** Record the review fixes of reading content and inquiries
- **dashboard:** Describe the cards and reminders of the admin home
- **dashboard:** Record the decisions and acceptance of the admin home
- **cms-client:** Say that an empty type list searches every type
- **cms:** Show admin times in the site time zone and keep the narrow menu on one row
- **cms:** Record the M4 acceptance and what moves to the online stage

### Other

- Run the s3 emulator in the test and e2e jobs
- Check the r2 connection end to end
- Check derived files end to end
- **deps:** Bump the minor-and-patch group with 4 updates
- Check the R2 mirror end to end
- **api:** Pin each webhook delivery the e2e test waits for
- **media:** Cover the media origin and full verification
- **media:** Cover the media origin end to end
- **media:** Check R2 URLs by their full prefix
- **media:** Cover the origin check end to end
- **cms:** Refuse submit listeners next to use:enhance
- **cms:** Cancel and confirm each destructive admin form end to end
- **media:** Read only the first 2 MB of a frontend page
- **api:** Refuse a management request body over 64 KB
- **deps:** Bump the minor-and-patch group across 1 directory with 8 updates
- **cms:** Cover the off-site backup and the backup switch end to end
- **cms:** Cover the module switches and tracking end to end
- **cms:** Cover regions, offices and the service network end to end
- **cms:** Cover the catalog admin and the available blocks end to end
- **cms:** Cover the catalog review fixes end to end
- **cms:** Cover the catalog's delivery end to end
- **cms:** Cover the catalog in pages, posts and menus end to end
- **cms:** Wait for the new entry, not for a notice that is already there
- **cms:** Keep the origin check tests independent of the machine's load
- **cms:** Cover mail and password reset end to end
- **cms:** Look for raw tags in mails without a regular expression
- **inquiries:** Cover the form key, submissions and handling end to end
- **inquiries:** Cover routing, mails and the form end to end
- **inquiries:** Cover the fixes of the review end to end
- **minimal-site:** Drop comments from the form without a regular expression
- **inquiries:** Expect addresses as the only recipients
- **inquiries:** Cover inquiry pushes and who may set them up
- **inquiries:** Push inquiries end to end and list the new queue
- **inquiries:** Make room for the push spec's Delivery Token
- **deps:** Bump the minor-and-patch group with 15 updates
- **api:** Cover reading content and inquiries end to end
- **api:** Check all nine operations and the working copies of hits
- **cms:** Cover the admin home for each account, module and preset
- **cms:** Expect the page asked for after the two-step login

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

