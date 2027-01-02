# Using AI writing and translation

English | [简体中文](ai.zh-CN.md)

This guide covers the optional `ai` module (since 1.3): connecting a model provider, keeping the brand facts and the
prompts, drafting posts with AI, translating content into other languages, and turning opportunity keywords of the
dashboards into topics. The rules come from chapter 14 of the [design spec](spec/README.md) (Chinese) and ADRs
[0074](adr/0074-ai-providers.md)–[0082](adr/0082-v1-3-real-acceptance.md).

Names of menus and buttons are given as the English admin shows them.

## Before you start

- **Nothing AI writes goes live by itself.** Posts, pages and catalog items written by AI are always an "AI draft".
  Someone who may both edit and publish that content has to check the text and choose "Mark as reviewed" before it can
  be published or scheduled; there is no automatic way to publish. For names that take effect when saved, AI only fills
  in the inputs, and a person saves.
- **Content is sent to the provider you choose.** Each call sends the prompt, the brand facts, the brief or the text
  to translate to the provider's API. What is sent and to whom is your decision: read the provider's data terms
  first, and keep what must not leave your server out of the facts and the briefs. Image and file data, admin
  accounts, inquiries and visitor data are never sent.
- **It costs money, and the cost shown is an estimate.** The provider bills you per token. The CMS estimates the cost
  of each call from its usage, adds it up per month and can hold it under a monthly limit. The estimate can differ
  from the bill; the provider's bill is what counts.
- **The fact check only points.** The CMS marks figures and standard numbers in a draft that are "not in the
  sources". It does not judge whether they are right, and it finds no mistakes in wording. Check what is marked, and
  read everything else as well.
- **The server must reach the provider.** The CMS calls the provider's API from the server over HTTPS. Where the
  server's network cannot reach it, the connection test fails.

## Switching the module on, and permissions

1. An admin switches "AI" on under "Settings → Modules". On an instance upgraded from 1.2 it starts switched off; on a
   newly initialised instance it is on with either preset (unless the configuration file leaves it out).
2. The menu then has an entry "AI" with six tabs: "Writing", "Translation", "Providers", "Usage", "Facts" and
   "Prompts".
3. The module has two permissions:

   | Permission  | What it allows                                                                              | Who has it                                                |
   | ----------- | ------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
   | `ai.use`    | Writing and translating with AI, keeping the facts; sees "Writing", "Translation", "Facts"  | Admins; the Editor role, when the module is first enabled |
   | `ai.manage` | Providers and keys, default models, the monthly cost limit, usage and call records, prompts | Admins only                                               |

   `ai.use` alone does not change content: generating a draft also takes the permission to edit posts, a translation
   the permission to edit that kind of content, and "Mark as reviewed" the permissions to edit and to publish it.

While the module is off, the "AI" menu and its pages are unavailable; background jobs that have not started are no
longer run (they are recorded as failed), and the one in progress is finished. Providers, facts, prompts and all records are kept and come back when
it is switched on again. The "AI draft" mark and the review check belong to the content itself and stay in force while
the module is off. While it is off, the fact check and the suggested image descriptions are not shown; "Mark as
reviewed" and "Still valid" can still be chosen.

## Connecting a provider (admins)

Choose "Add provider" on "AI → Providers":

- **API type**: "OpenAI-compatible API" (base URL, API key and models) or "Anthropic API" (leave the base URL empty to
  use the official address, or enter another one).
- **Base URL**: public HTTPS addresses only.
- **Models**: 1–10 per provider, one per line. A name alone uses the built-in price; for a model the built-in prices
  do not know, add the input and output prices after it (US dollars per million tokens, e.g. `my-model, 1.5, 6`).
  Without prices it counts as "Unpriced": it works as usual, its cost is recorded as 0, and the monthly limit does
  not hold it back. Give both prices or neither: a model with one price only is not saved.
- **API key**: stored encrypted and never shown again, only its last four characters; it is not part of the
  configuration export or the audit log. Another base URL needs the key typed again.
- At most 10 providers.

After saving, choose "Test connection of …". The test reads the provider's list of models to check the key, which
costs nothing; where a provider has no such endpoint, it sends one very short message instead (recorded as a call,
with its cost). **Only a provider that passed the test can be chosen as a default**; after another key or base URL it
has to be tested again.

Then choose one model each for "Writing" and "Translation" under "Default models" on the same page and choose "Save
default models". A task without a model cannot be used, and the pages say so.

When choosing a model:

- **A model that thinks before it answers is slow and costs more.** Some models think first by default. The thinking
  is billed as output tokens and counts towards the length limit of one answer (16,000 tokens). The CMS does not
  switch thinking on or off; it uses the provider's default. What a test with real providers showed: such a model
  can take two or three minutes for an outline, and an outline that passes 3 minutes is recorded as timed out (the one
  call of a draft may take up to 10 minutes, each call of a translation up to 5 minutes); translating content that is
  not long can use more than ten thousand tokens in one call; when the thinking uses up the length limit, the call fails
  because the answer was cut off at the length limit, nothing is written, and you can try again. Where calls often time
  out or are cut off, choose a model that does not think by default or thinks less.
- **Put the company and brand names on the list of words not to translate first.** A name that is not on it may be
  translated into something else.

### Import from citation monitoring

When the dashboards (`insights`) are on and citation monitoring has an engine that passed its test and can be used
for chat, the Providers tab shows "Import from citation monitoring": "Import …" creates a provider without typing
the key again. With no such engine the section is not shown. Importing reads the key of a monitoring engine, so the
account needs the permission to manage the dashboards (`insights.manage`) besides `ai.manage`; without it the section
is not shown.

- What is imported is **a copy** of the key. From then on the two sides are independent: removing the engine or
  switching the dashboards off does not affect writing and translation, and the other way round.
- The model is one suggested for writing and translation, not the one monitoring uses; you can change it.
- The cost and limit of monitoring and those of AI are counted apart.
- After the engine got another key, choose "Import key of … again" on the imported provider. A provider whose base
  URL or API type was changed after the import no longer counts as imported and cannot import the key again (so that
  the key is never sent to another address); type the new key by hand there.

### Cost limit and usage

"AI → Usage" shows the estimated cost of the month, calls and tokens per model, and the "Call records".

- "Monthly cost limit (US dollars)" can stay empty: then nothing is limited and usage is only recorded. With a limit,
  the highest possible cost of each call is set aside first, and a call that would pass the limit is refused with a
  message that the AI cost limit of the month is reached; calls work again next month or after raising the limit.
  Cost is added up per UTC month.
- Where a provider's answer states no usage, the cost is estimated from the text sent and received. A call that
  fails after the request was sent (a timeout, an answer that breaks off or cannot be read) counts at the amount
  set aside, because the provider may have charged it.
- A call record holds the time, purpose, user, model, tokens, estimated cost and result. **Prompts and answers are
  not stored.** Records are kept for 90 days.
- The system status on the "About" page has a check "AI providers": it warns when the provider of a default model
  has not passed its test, when its latest call was refused for its key, balance or permissions, and when the limit of
  the month is reached.

## Brand facts

"AI → Facts" holds what AI writing may state as fact; everyone with `ai.use` keeps it. Every draft gets all the facts
you write; of the facts brought along, at most 50 of each kind (for the brands of the catalog, at most 100 names), and
the page says where there are more.

- **Facts you write**: a name and a text each, in one of five groups: "Brand and company", "Services", "Products
  and technology", "Certifications and standards", "Other". Each fact is written once, in any content language. At most
  100 facts of up to 500 characters each, and no more than 20,000 characters for all of them together.
- **Facts brought along**: site data (name, publisher, brand terms, frontend address), legal entities and their
  locations, regions and offices, and the brands of the catalog, without retyping; each kind can be switched off.
  Registration numbers and tax IDs that are not public are not brought along.
- **Words not to translate**: words a translation leaves as they are, one list for all languages; the site's brand
  terms and the names of the catalog's brands are included unless you switch that off.

Figures and standard numbers written in the facts count as sourced in the fact check. So what stands here must be
right: it is the model's material and the baseline of the check.

## Prompts (admins)

"AI → Prompts" has three templates: "Outline", "Draft" and "Translation". Each has a built-in version in Chinese and
in English with the same content; "Prompt language" decides which one is used and has nothing to do with the
language a post is written in.

- What the page shows is what the model gets. You can change a template and reset it. Templates take their material
  through placeholders written `{{name}}`; the required and optional ones are listed below each template. A template
  that lacks a required placeholder or names an unknown one is not saved, and the page says why.
- "Writing style notes" is an optional text the outline and draft templates use.
- Each template has a preview button that carries its name (such as "Preview “Outline”"); it fills the placeholders with
  example material and the current facts. No model is called and nothing is charged.
- The output format is added by the system outside the template and cannot be changed.
- When a new version brings new built-in prompts, unchanged templates follow them; changed ones stay as they are,
  and the page tells you.

## Writing

AI drafts **posts** only. The steps: topic → brief → outline → draft → check → "Mark as reviewed" → publish.

![Post editor: the notice of an AI draft, figures marked in the body and the list of what to check](images/en/ai-writing.png)

1. **New topic.** Under "New topic" on "AI → Writing", enter the topic, choose the "Language of the draft" and
   choose "Start"; "Draft with AI" on the list of posts leads here too. A topic and its brief are one writing
   record; everyone who may use AI shares the list, which holds 200 records at most.
2. **Brief.** Optionally fill in "Target keywords", "Search intent" and "Readers", and choose "Catalog items to draw
   on" (12 at most) and "Internal links" (10 at most). The model gets the names, model numbers and specs of the
   catalog items as material.
3. **Outline.** "Generate outline" lets the model write one while you wait, or write it yourself; the model's
   outline can be edited too. An outline is required.
4. **Draft.** Choose "Generate draft" (it takes the permission to edit posts). The job runs in the background, and
   the page shows "Queued", "Generating", "Failed" or "Generated"; before it has finished you can choose "Cancel
   generation", though a call already sent is charged.
5. **The result is a new post** with one language version, a draft marked "AI draft". Choose "Open the post" on the list
   of writing records, or the title of the post on the record's page. A record produces one post and no longer changes
   afterwards; "Copy as a new topic" starts another.
6. **Check and review.** See the next section.
7. **Publish.** After the review, publish or schedule it like any other post.

A failed generation creates no post. The record states the reason (the model refused, the answer was cut off or not
in the form asked for, the provider failed, the cost limit was reached, the server failed, and so on), and a person
chooses "Try again"; no generation starts again by itself (only a call the provider turned away as too many requests
or temporarily unavailable is sent once more, after 2 seconds). A generation interrupted on the way counts as failed after 20
minutes; one that is only waiting in the queue does not, and fails after 4 hours in the queue.

Limits to know:

- The model's answer is treated as untrusted content. The body keeps headings, paragraphs, lists, tables, quotes,
  bold, italics and links; **images, HTML and code blocks are dropped**, and inline code is kept as plain text.
- Only the internal links given in the brief are kept as links; any other link is kept as text.
- "Image suggestions from AI" are listed in the editor for reference; no image is inserted.
- Deleting a writing record leaves its post alone, but the fact check of that draft goes with it (nothing is left to
  compare with).

### The fact check and "Mark as reviewed"

For an AI draft that is not reviewed yet, the editor lists "Figures and standards to check": those in the current
content that were not in the sources the draft was written from. The sources are the brand facts and the specs of
the cited catalog items as they were at that moment, and what people wrote into the brief. The outline is part of the
brief: figures in an outline the model generated that you did not change are not marked once they are in the draft, so
check the figures of the outline before generating the draft.

- These places are marked in the body, and a list stands below it. The marks are only shown in the editor: they are
  not written into the post and appear in no preview or API.
- Check each one against a source you trust: choose "Checked" when it is right ("Undo" takes that back), or correct
  the text. What you correct is no longer listed.
- The comparison follows fixed rules and calls no model: a figure is sourced only when its value and its unit are the
  same; where one side names no unit, only the values are compared, and units are not converted; years and dates, times
  of day, ordinal numbers, whole numbers from 0 to 10 without a unit and codes such as model numbers are not checked.
- What the rules miss: figures written in Chinese numerals (such as "三千台"), standards of bodies that are not on the
  built-in list and standard prefixes in lower case, and whole numbers from 1900 to 2099 without a unit (taken for
  years). Only reading the text finds these.
- Someone who may both edit and publish that content then chooses "Mark as reviewed". If figures are still not marked as
  checked, the confirmation says how many, and it can be confirmed all the same. Reviewing and publishing are two steps;
  the author of a draft may review it.
- "Mark as reviewed" confirms the version you opened. If someone saved that language version or AI rewrote it since
  you opened it, the review is refused with a message to reload; reload, read it again and confirm then.
- After the review the mark reads "AI-written · reviewed" and the fact check is gone. Later edits by people need no
  new review; when AI rewrites that language version, it is unreviewed again.

## Translating content: posts, pages, catalog items

![Page editor: the review notice of an AI translation and the figures and standard numbers the source does not have](images/en/ai-translation.png)

These three kinds of content go through publishing, so a translation starts as a draft:

1. Open the editor of the content and **save first** (the saved content is what gets translated). On the tab of a
   language that has content, tick one or more target languages under "AI translation", then choose "Translate with AI";
   or open the tab of a language that has no content yet, choose the language to translate from, then "Translate with
   AI". It takes `ai.use` and the permission to edit that kind of content.
2. Each target language is a translation record of its own, runs in the background and succeeds or fails by itself.
   "AI → Translation" lists all records with their progress; "Cancel" and "Try again" are there.
3. A target language that **does not exist yet** is created as a draft. One that **has content** is announced as
   "has content, which the translation replaces": a version that is not live is replaced directly, a live one gets
   the translation as its working copy, and what is live does not change.
4. Once written, that language version is an "AI draft": as with posts written by AI, someone who may both edit and
   publish that content has to choose "Mark as reviewed" before it can be published. For pages and catalog items the
   review confirms the saved content, so save your changes first; if the language version was saved or rewritten since
   you opened it, reload before confirming.
5. To drop a translation AI wrote into a working copy, discard the working copy: the language version is back to
   what it was before (its earlier source and review). After publishing there is no such way back.

What is translated and what is not:

- The texts of that language version: title, excerpt, body, the texts in blocks, names and descriptions, SEO texts.
- Images and media, link addresses, the settings and order of blocks, the values of stats and the like are carried
  over as they are and never pass through the model.
- Codes, figures, units, brands and the "Words not to translate" stay untranslated.
- For a new language version the model proposes the slug; an existing version keeps its address.

Limits to know:

- **Internal links in a translation still point to the addresses of the source language.** Change them to the target
  language's addresses by hand where needed.
- If any call fails, the whole translation fails and nothing is written (calls already sent are charged); nothing is
  retried automatically.
- Bold, italics and links inside a paragraph travel as numbered markers. If the model loses, adds or does not close
  a marker, the whole translation fails as not in the form asked for; try again.
- **If someone touched the target language version meanwhile** (created, changed or deleted it), the translation
  fails and their content is not replaced; start it again.
- **If the source was changed meanwhile**, the translation is written and marked "May be out of date" at once.
- A translation interrupted on the way counts as failed after 20 minutes without progress; one that is only waiting
  in the queue does not, and fails after 4 hours in the queue.
- Content longer than one translation can take is not translated, and the record says so.
- An unreviewed translation has a fact check as well, with the source text of the translation run that wrote this
  language version as its source: figures and standard numbers that were added or changed on the way are listed. A
  translation follows its source, so two things differ from a draft: years are checked too, and every number the
  source has (years, dates, ordinals and so on) counts as sourced.
- At most 500 translation records are kept, without the translated text. Beyond that, finished records are removed:
  first those no longer needed (failed ones, and those whose translation is reviewed or was replaced by other
  content), and only then those an unreviewed translation still needs for its fact check. Removing a record leaves
  the translation it wrote in place, but the fact check of that unreviewed translation goes with it.

### Suggested image descriptions

Where an image used in the source has a description (alt text) in the source language and none in the target
language, the translated description is listed in the editor as a suggestion. Someone who may edit that content and may
edit media chooses "Use" for each one to write it into the media library; a description that already exists in that
language is not replaced.

### "May be out of date"

When other text is published in the source language after a translation was written, the translation is marked "May
be out of date" on content lists, language tabs and in the editor. The mark does not stop publishing and appears in
no public API. Choose "Translate again", or "Still valid" where nothing needs to change. Only language versions
translated by AI carry this mark. Only text and numbers are compared: a change of spaces, bold, italics or links
alone is no change, a change in the order of the text is.

## Translating names: inputs are filled in, a person saves

Categories, tags, authors, catalog categories, specs and their options, regions and offices, navigation and footer,
inquiry fields, the default SEO descriptions, image descriptions in the media library and similar texts take effect
when saved and have no draft. "Translate with AI" on these forms only **fills in the inputs and saves nothing**:

- A form that shows all languages side by side is filled from the primary language for all other languages at once.
  A form with a tab per language (categories, tags, authors, catalog categories) and a catalog item's text specs and
  download titles are filled for the language shown, with a "Source language" to choose.
- **Only empty inputs are filled**; inputs with text are left alone.
- Filled inputs are marked "Filled in by AI, not saved yet". Check and change each of them, then save yourself;
  leaving without saving keeps nothing.
- **Slugs are not translated**, and neither are the legal names of legal entities and the addresses of locations.
- The calls happen at once and count in the call records and the monthly cost as usual. Once saved, the texts are
  like any typed by hand: no "AI draft" mark, no fact check and no "May be out of date".

## "Turn into a topic" on the dashboards

When both `ai` and the dashboards (`insights`) are on and an account may view the dashboards and has `ai.use`, the
dashboards show "Turn into a topic":

- on the "Opportunities" panel of "Insights → SEO", one per keyword (the column "AI writing");
- on the "Citation monitoring" panel of "Insights → GEO" and on a question's own page, one per question that is not
  mentioned: at least one engine answered, yet none of the answers names the brand or cites the site.

It only opens the "New topic" form on the Writing tab with the topic filled in (an opportunity keyword also goes
into the keywords). The writing record is created after you reword it, choose the language and choose "Start";
positions, impressions and other numbers are not carried over. A keyword or question that was turned before is
marked "Has a topic", which links to that record; it can be turned again.

## What the configuration export holds

The YAML downloaded from "Instance configuration" in the settings has three sections:

| Section     | Content                                                                                |
| ----------- | -------------------------------------------------------------------------------------- |
| `ai`        | `monthlyLimit`: the monthly cost limit (`null` for none)                               |
| `aiFacts`   | The facts you wrote, the switches of what is brought along, the words not to translate |
| `aiPrompts` | The prompt language, the style notes, and the templates **you changed**                |

**Providers, keys, models and the default models are not part of the export.** After initialising a new instance
from a configuration file, add and test the providers again on "AI → Providers". Writing records, translation
records and call records are data: they are in the database backup, not in the configuration. Examples are in
[`examples/config`](../examples/config).

## APIs

AI does not change the Delivery API: what the frontend gets carries no AI marks. The Management API is read-only and
has two additions (see the [`@bluepax/cms-client` README](../packages/cms-client/README.md#management-api)): the
`aiProviders` check of the system status, and `source` and `aiReviewedAt` on every language version of a post, a
page and a catalog item. No API can start a generation, a translation or a publication.
