// AI writing (docs/spec/README.md chapter 14, "写作", "生成草稿", "生成失败"; docs/adr/0076).
// A topic and its brief are one writing record (`ai_briefs`), shared by everyone who may use
// AI. The outline can be asked of the model while the page waits; the draft is written by the
// worker: one call of the model through `aiComplete` with the draft template in effect
// (`aiPrompt`) and the output format the system adds, and from its answer — read as text from
// outside, never trusted — one new post: one language, a draft, source `ai`, not reviewed.
//
// A generation is named by the record's `job_id`. The job takes the record only while it is
// queued under that name and writes its result only while the record is still running under
// it, in the transaction that creates the post. So a job delivered twice calls the model once
// and creates one post, a cancelled or replaced generation writes nothing, and nothing is
// retried on its own: a failure is recorded with its reason and a person asks again.
import { randomUUID } from 'node:crypto';
import type { ModuleRegistry } from '@bluepax/core';
import { isLinkUrl } from '@bluepax/cms-blocks';
import { slugify } from '@bluepax/core';
import { schema, type AiBriefOrigin, type Database, type Executor } from '@bluepax/db';
import type { Jobs } from '@bluepax/jobs';
import type { AiPromptLanguage } from '@bluepax/presets';
import type { StorageDriver } from '@bluepax/storage';
import { and, desc, eq, lt, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import {
  AI_BRIEF_LIMITS,
  AI_BRIEF_ORIGINS,
  type AiBriefStatus,
  type AiDraftError,
  type AiError,
  handedTopic,
  topicKey,
} from '#lib/ai.ts';
import { audit } from '../../audit.ts';
import { publishedItemsById } from '../../delivery/catalog.ts';
import { deliveryContext } from '../../delivery/context.ts';
import { publishedPostSummaries } from '../../delivery/posts.ts';
import { instanceSettings } from '../../instance.ts';
import { log } from '../../log.ts';
import { inactiveModules } from '../../module-switches.ts';
import { isUuid } from '../../content/status.ts';
import { PostError } from '../posts/errors.ts';
import { POSTS_EDIT } from '../posts/manifest.ts';
import { createAiDraft } from '../posts/posts.ts';
import type { Actor } from '../site/settings.ts';
import { can, loadAuthUser } from '../users/auth.ts';
import { aiComplete } from './calls.ts';
import { DRAFT_FORMAT, OUTLINE_FORMAT, parseDraft, parseOutline } from './draft-format.ts';
import { aiPrompt, readPromptSettings } from './prompts.ts';
import type { AiServices } from './providers.ts';
import { AI_USE } from './settings.ts';

const b = schema.aiBriefs;

export type BriefProblem =
  | 'not_found'
  | 'invalid'
  /** 200 records are kept; one has to go first. */
  | 'limit'
  /** The record is being written or is done: it does not change. */
  | 'locked'
  /** Nothing is queued or being written, so there is nothing to cancel. */
  | 'not_running'
  /** A draft needs a topic and an outline. */
  | 'incomplete'
  /** The model could not be asked or did not answer usefully (`reason`). */
  | 'ai_failed';

export class AiBriefError extends Error {
  override name = 'AiBriefError';
  readonly code: BriefProblem;
  readonly fields: string[];
  /** With `ai_failed`: why. */
  readonly reason: AiDraftError | null;

  constructor(code: BriefProblem, options: { fields?: string[]; reason?: AiDraftError } = {}) {
    super(`ai brief: ${code}`);
    this.code = code;
    this.fields = options.fields ?? [];
    this.reason = options.reason ?? null;
  }
}

// ---------------------------------------------------------------------------------------------
// Reading

export interface BriefLink {
  title: string;
  path: string;
}

export interface Brief {
  id: string;
  topic: string;
  locale: string;
  keywords: string;
  intent: string;
  audience: string;
  outline: string;
  catalogItems: string[];
  linkPosts: string[];
  linkLines: string;
  origin: AiBriefOrigin;
  status: AiBriefStatus;
  error: AiDraftError | null;
  queuedAt: Date | null;
  startedAt: Date | null;
  finishedAt: Date | null;
  postId: string | null;
  altSuggestions: string[];
  createdAt: Date;
  updatedAt: Date;
  createdByName: string | null;
  requestedByName: string | null;
}

export interface BriefListItem {
  id: string;
  topic: string;
  locale: string;
  origin: AiBriefOrigin;
  status: AiBriefStatus;
  error: AiDraftError | null;
  postId: string | null;
  hasOutline: boolean;
  updatedAt: Date;
  createdByName: string | null;
}

/** Whether a record can still be edited: before its draft exists and while none is on its way. */
export const isEditable = (status: AiBriefStatus) => status === 'draft' || status === 'failed';

/**
 * Generations whose worker stopped are closed as failed: one that runs for longer than a call
 * can take, and one that waited far longer than a busy queue explains. A generation that
 * merely waits its turn is left alone — closing it would let the person ask again while the
 * job is still on its way (docs/adr/0081, B2). Done wherever records are read, so nobody
 * waits for a job that is gone.
 */
export async function failStaleDrafts(db: Executor, now = new Date()): Promise<number> {
  const before = (minutes: number) => new Date(now.getTime() - minutes * 60_000);
  const stale = await db
    .update(b)
    .set({ status: 'failed', error: 'interrupted', jobId: null, finishedAt: now })
    .where(
      or(
        and(
          eq(b.status, 'running'),
          lt(sql`coalesce(${b.startedAt}, ${b.updatedAt})`, before(AI_BRIEF_LIMITS.staleMinutes)),
        ),
        and(
          eq(b.status, 'queued'),
          lt(
            sql`coalesce(${b.queuedAt}, ${b.updatedAt})`,
            before(AI_BRIEF_LIMITS.queuedStaleMinutes),
          ),
        ),
      ),
    )
    .returning({ id: b.id });
  return stale.length;
}

/** Every writing record, the latest change first. */
export async function listBriefs(db: Executor, now = new Date()): Promise<BriefListItem[]> {
  await failStaleDrafts(db, now);
  const rows = await db
    .select({
      id: b.id,
      topic: b.topic,
      locale: b.locale,
      origin: b.origin,
      status: b.status,
      error: b.error,
      postId: b.postId,
      outline: b.outline,
      updatedAt: b.updatedAt,
      createdByName: schema.users.displayName,
    })
    .from(b)
    .leftJoin(schema.users, eq(schema.users.id, b.createdBy))
    .orderBy(desc(b.updatedAt), desc(b.id))
    .limit(AI_BRIEF_LIMITS.briefs);
  return rows.map(({ outline, error, ...row }) => ({
    ...row,
    error: error as AiDraftError | null,
    hasOutline: outline.trim() !== '',
  }));
}

export async function getBrief(db: Executor, id: string, now = new Date()): Promise<Brief> {
  if (!isUuid(id)) throw new AiBriefError('not_found');
  await failStaleDrafts(db, now);
  const creator = alias(schema.users, 'creator');
  const requester = alias(schema.users, 'requester');
  const [row] = await db
    .select({
      brief: b,
      createdByName: creator.displayName,
      requestedByName: requester.displayName,
    })
    .from(b)
    .leftJoin(creator, eq(creator.id, b.createdBy))
    .leftJoin(requester, eq(requester.id, b.requestedBy))
    .where(eq(b.id, id));
  if (!row) throw new AiBriefError('not_found');
  const { brief } = row;
  return {
    id: brief.id,
    topic: brief.topic,
    locale: brief.locale,
    keywords: brief.keywords,
    intent: brief.intent,
    audience: brief.audience,
    outline: brief.outline,
    catalogItems: brief.catalogItems,
    linkPosts: brief.linkPosts,
    linkLines: brief.linkLines,
    origin: brief.origin,
    status: brief.status,
    error: brief.error as AiDraftError | null,
    queuedAt: brief.queuedAt,
    startedAt: brief.startedAt,
    finishedAt: brief.finishedAt,
    postId: brief.postId,
    altSuggestions: brief.altSuggestions,
    createdAt: brief.createdAt,
    updatedAt: brief.updatedAt,
    createdByName: row.createdByName,
    requestedByName: row.requestedByName,
  };
}

/** The image suggestions of the draft a post came from, for its editor; empty without any. */
export async function altSuggestionsOf(db: Executor, postId: string): Promise<string[]> {
  if (!isUuid(postId)) return [];
  const [row] = await db
    .select({ altSuggestions: b.altSuggestions })
    .from(b)
    .where(eq(b.postId, postId))
    .orderBy(desc(b.finishedAt))
    .limit(1);
  return row?.altSuggestions ?? [];
}

// ---------------------------------------------------------------------------------------------
// The brief

/** The written internal links: one `title | path` per line; a line that is neither is refused. */
export function parseLinkLines(value: string): BriefLink[] | null {
  const links: BriefLink[] = [];
  for (const raw of value.split('\n')) {
    const entry = raw.trim();
    if (entry === '') continue;
    const bar = entry.lastIndexOf('|');
    if (bar < 1) return null;
    const title = entry.slice(0, bar).trim();
    const path = entry.slice(bar + 1).trim();
    if (title === '' || title.length > AI_BRIEF_LIMITS.linkTitleLength) return null;
    // A path of the site: `/…`, never another site and never a scheme.
    if (!path.startsWith('/') || !isLinkUrl(path)) return null;
    links.push({ title, path });
  }
  return links;
}

const clean = (value: string) => value.replace(/\r\n?/g, '\n').replaceAll('\u0000', '').trim();

async function contentLanguages(db: Executor): Promise<{ codes: string[]; primary: string }> {
  const { languages } = await instanceSettings(db);
  return { codes: languages.content.map((l) => l.code), primary: languages.primary };
}

const LOCK = 'ai_briefs';
const lockBriefs = (tx: Executor) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtext(${LOCK}))`);

async function requireRoom(tx: Executor): Promise<void> {
  const [{ count } = { count: 0 }] = await tx.select({ count: sql<number>`count(*)::int` }).from(b);
  if (count >= AI_BRIEF_LIMITS.briefs) throw new AiBriefError('limit');
}

export interface NewBrief {
  topic: string;
  /** Empty: the primary language. */
  locale?: string;
  /** Where the topic came from; typed in unless a dashboard hands it over. */
  origin?: { kind: string; text?: string };
}

function checkedOrigin(origin: NewBrief['origin']): AiBriefOrigin {
  const kind = AI_BRIEF_ORIGINS.find((k) => k === origin?.kind) ?? 'manual';
  if (kind === 'manual') return { kind };
  const text = handedTopic(origin?.text ?? '');
  return text ? { kind, text } : { kind };
}

/**
 * Starts a writing record from a topic. This is also how the dashboards hand a topic over
 * (an opportunity keyword, a monitored question): `origin` says where it came from.
 */
export async function createBrief(db: Database, input: NewBrief, actor: Actor): Promise<string> {
  const topic = clean(input.topic).replace(/\s+/g, ' ');
  const languages = await contentLanguages(db);
  const locale = input.locale?.trim() || languages.primary;
  const fields: string[] = [];
  if (topic === '' || topic.length > AI_BRIEF_LIMITS.topicLength) fields.push('topic');
  if (!languages.codes.includes(locale)) fields.push('locale');
  if (fields.length > 0) throw new AiBriefError('invalid', { fields });
  const origin = checkedOrigin(input.origin);
  return db.transaction(async (tx) => {
    await lockBriefs(tx);
    await requireRoom(tx);
    const [created] = await tx
      .insert(b)
      .values({
        topic,
        locale,
        origin,
        // An opportunity keyword is what the post should rank for (docs/adr/0079).
        keywords: origin.kind === 'opportunity' ? (origin.text ?? '') : '',
        createdBy: actor.id,
        updatedBy: actor.id,
      })
      .returning({ id: b.id });
    await audit(tx, {
      action: 'ai.brief_create',
      actorId: actor.id,
      targetType: 'ai_brief',
      targetId: created!.id,
      details: { locale, origin: origin.kind },
      ip: actor.ip,
    });
    return created!.id;
  });
}

export interface BriefInput {
  topic: string;
  locale: string;
  keywords: string;
  intent: string;
  audience: string;
  outline: string;
  catalogItems: string[];
  linkPosts: string[];
  linkLines: string;
}

type CheckedBrief = Omit<BriefInput, 'topic'> & { topic: string };

async function checkedBrief(db: Executor, input: BriefInput): Promise<CheckedBrief> {
  const fields: string[] = [];
  const topic = clean(input.topic).replace(/\s+/g, ' ');
  if (topic === '' || topic.length > AI_BRIEF_LIMITS.topicLength) fields.push('topic');
  const languages = await contentLanguages(db);
  if (!languages.codes.includes(input.locale)) fields.push('locale');
  const note = (name: 'keywords' | 'intent' | 'audience') => {
    const value = clean(input[name]);
    if (value.length > AI_BRIEF_LIMITS.noteLength) fields.push(name);
    return value;
  };
  const keywords = note('keywords');
  const intent = note('intent');
  const audience = note('audience');
  const outline = clean(input.outline);
  if (outline.length > AI_BRIEF_LIMITS.outlineLength) fields.push('outline');
  const ids = (values: string[]) => [...new Set(values.map((v) => v.trim()).filter(Boolean))];
  const catalogItems = ids(input.catalogItems);
  if (catalogItems.length > AI_BRIEF_LIMITS.catalogItems || !catalogItems.every(isUuid)) {
    fields.push('catalogItems');
  }
  const linkPosts = ids(input.linkPosts);
  const linkLines = clean(input.linkLines);
  const written = parseLinkLines(linkLines);
  if (!linkPosts.every(isUuid)) fields.push('linkPosts');
  if (written === null) fields.push('linkLines');
  else if (linkPosts.length + written.length > AI_BRIEF_LIMITS.links) fields.push('links');
  if (fields.length > 0) throw new AiBriefError('invalid', { fields });
  return {
    topic,
    locale: input.locale,
    keywords,
    intent,
    audience,
    outline,
    catalogItems,
    linkPosts,
    linkLines,
  };
}

async function lockBrief(tx: Executor, id: string) {
  if (!isUuid(id)) throw new AiBriefError('not_found');
  const [row] = await tx.select().from(b).where(eq(b.id, id)).for('update');
  if (!row) throw new AiBriefError('not_found');
  return row;
}

/** Saves the brief; only while the record can still change. */
export async function saveBrief(
  db: Database,
  id: string,
  input: BriefInput,
  actor: Actor,
): Promise<void> {
  const checked = await checkedBrief(db, input);
  await db.transaction(async (tx) => {
    const row = await lockBrief(tx, id);
    if (!isEditable(row.status)) throw new AiBriefError('locked');
    await tx
      .update(b)
      .set({ ...checked, updatedBy: actor.id, updatedAt: new Date() })
      .where(eq(b.id, id));
    await audit(tx, {
      action: 'ai.brief_update',
      actorId: actor.id,
      targetType: 'ai_brief',
      targetId: id,
      ip: actor.ip,
    });
  });
}

/** Deletes a record. The post it became, if any, stays as it is. */
export async function deleteBrief(db: Database, id: string, actor: Actor): Promise<void> {
  await db.transaction(async (tx) => {
    const row = await lockBrief(tx, id);
    // A generation on its way is cancelled first: its call is paid for either way.
    if (row.status === 'queued' || row.status === 'running') throw new AiBriefError('locked');
    await tx.delete(b).where(eq(b.id, id));
    await audit(tx, {
      action: 'ai.brief_delete',
      actorId: actor.id,
      targetType: 'ai_brief',
      targetId: id,
      details: { topic: row.topic, status: row.status, postId: row.postId },
      ip: actor.ip,
    });
  });
}

/** A new record with the brief of another one — the way to write on a finished topic again. */
export async function copyBrief(db: Database, id: string, actor: Actor): Promise<string> {
  return db.transaction(async (tx) => {
    await lockBriefs(tx);
    const row = await lockBrief(tx, id);
    await requireRoom(tx);
    const [created] = await tx
      .insert(b)
      .values({
        topic: row.topic,
        locale: row.locale,
        keywords: row.keywords,
        intent: row.intent,
        audience: row.audience,
        outline: row.outline,
        catalogItems: row.catalogItems,
        linkPosts: row.linkPosts,
        linkLines: row.linkLines,
        origin: row.origin,
        createdBy: actor.id,
        updatedBy: actor.id,
      })
      .returning({ id: b.id });
    await audit(tx, {
      action: 'ai.brief_create',
      actorId: actor.id,
      targetType: 'ai_brief',
      targetId: created!.id,
      details: { locale: row.locale, origin: row.origin.kind, copyOf: id },
      ip: actor.ip,
    });
    return created!.id;
  });
}

// ---------------------------------------------------------------------------------------------
// The outline

/** The language's name as the prompt names it, e.g. `German (de)`. */
function languageLabel(locale: string, prompt: AiPromptLanguage): string {
  try {
    const name = new Intl.DisplayNames([prompt === 'zh' ? 'zh-CN' : 'en'], {
      type: 'language',
    }).of(locale);
    return name && name !== locale ? `${name} (${locale})` : locale;
  } catch {
    return locale;
  }
}

/**
 * Asks the model for an outline of the record's brief and keeps it in the record, where it is
 * edited like one typed in. The page waits for it.
 */
export async function generateOutline(
  db: Database,
  services: AiServices,
  id: string,
  actor: Actor,
): Promise<string> {
  const brief = await getBrief(db, id);
  if (!isEditable(brief.status)) throw new AiBriefError('locked');
  const { language } = await readPromptSettings(db);
  const prompt = await aiPrompt(db, 'outline', {
    locale: brief.locale,
    values: {
      topic: brief.topic,
      language: languageLabel(brief.locale, language),
      keywords: brief.keywords,
      intent: brief.intent,
      audience: brief.audience,
    },
  });
  const result = await aiComplete(db, services, {
    purpose: 'writing',
    actorId: actor.id,
    // No limit of its own: a model that thinks first spends several thousand tokens on that
    // before the outline starts (docs/adr/0082).
    messages: [{ role: 'user', content: `${prompt.text}\n\n${OUTLINE_FORMAT[prompt.language]}` }],
  });
  if (!result.ok) throw new AiBriefError('ai_failed', { reason: result.error });
  if (result.truncated) throw new AiBriefError('ai_failed', { reason: 'truncated' });
  const outline = parseOutline(result.text);
  if (outline === '') throw new AiBriefError('ai_failed', { reason: 'bad_format' });
  await db.transaction(async (tx) => {
    const row = await lockBrief(tx, id);
    if (!isEditable(row.status)) throw new AiBriefError('locked');
    await tx
      .update(b)
      .set({ outline, updatedBy: actor.id, updatedAt: new Date() })
      .where(eq(b.id, id));
    await audit(tx, {
      action: 'ai.outline_generate',
      actorId: actor.id,
      targetType: 'ai_brief',
      targetId: id,
      details: { callId: result.callId, model: result.model },
      ip: actor.ip,
    });
  });
  return outline;
}

// ---------------------------------------------------------------------------------------------
// The draft: asking for it

/**
 * Queues the draft of a record: the worker writes it. The record needs a topic and an outline
 * and must not have a draft or one on its way. Each request is a generation of its own — a
 * retry after a failure is a new call.
 */
export async function requestDraft(
  db: Database,
  jobs: Pick<Jobs, 'send'>,
  id: string,
  actor: Actor,
  now = new Date(),
): Promise<void> {
  const jobId = randomUUID();
  await db.transaction(async (tx) => {
    const row = await lockBrief(tx, id);
    if (!isEditable(row.status)) throw new AiBriefError('locked');
    const fields: string[] = [];
    if (row.topic.trim() === '') fields.push('topic');
    if (row.outline.trim() === '') fields.push('outline');
    if (!(await contentLanguages(tx)).codes.includes(row.locale)) fields.push('locale');
    if (fields.length > 0) throw new AiBriefError('incomplete', { fields });
    await tx
      .update(b)
      .set({
        status: 'queued',
        error: null,
        jobId,
        requestedBy: actor.id,
        queuedAt: now,
        startedAt: null,
        finishedAt: null,
        updatedAt: now,
      })
      .where(eq(b.id, id));
    await audit(tx, {
      action: 'ai.draft_request',
      actorId: actor.id,
      targetType: 'ai_brief',
      targetId: id,
      details: { locale: row.locale },
      ip: actor.ip,
    });
  });
  // After the commit, so the job finds its record. Should this fail, or no worker take the
  // job, the record counts as interrupted after a while (failStaleDrafts).
  await jobs.send('ai-draft', { briefId: id, jobId });
}

/**
 * Cancels the generation on its way: the record can be edited again. A call already sent is
 * paid for, and its answer is thrown away when it arrives.
 */
export async function cancelDraft(db: Database, id: string, actor: Actor): Promise<void> {
  await db.transaction(async (tx) => {
    const row = await lockBrief(tx, id);
    if (row.status !== 'queued' && row.status !== 'running') {
      throw new AiBriefError('not_running');
    }
    await tx
      .update(b)
      .set({ status: 'draft', jobId: null, error: null, updatedAt: new Date() })
      .where(eq(b.id, id));
    await audit(tx, {
      action: 'ai.draft_cancel',
      actorId: actor.id,
      targetType: 'ai_brief',
      targetId: id,
      details: { was: row.status },
      ip: actor.ip,
    });
  });
}

// ---------------------------------------------------------------------------------------------
// The draft: writing it

export interface DraftJobContext {
  db: Database;
  services: AiServices;
  storage: StorageDriver;
  /** The CMS's public origin (media URLs of what is read; none of them goes into the prompt). */
  origin: string;
  registry: ModuleRegistry;
  now?: () => Date;
}

export type DraftJobOutcome =
  /** Not this job's record any more: cancelled, replaced, taken before or deleted. */
  | 'stale'
  | 'done'
  | 'failed'
  /** The answer arrived after the generation was cancelled or replaced. */
  | 'discarded';

const LABELS = {
  en: {
    address: 'Address',
    category: 'Category',
    brand: 'Brand',
    summary: 'Summary',
    applications: 'Applications',
    specs: 'Specifications',
    description: 'Description',
  },
  zh: {
    address: '地址',
    category: '品类',
    brand: '品牌',
    summary: '概述',
    applications: '应用',
    specs: '规格',
    description: '说明',
  },
} as const;

/** Most characters of an item's description that go into a prompt. */
const DESCRIPTION_ROOM = 1_500;

/** The plain text of a description. `&amp;` goes last, so `&amp;lt;` stays the text `&lt;`. */
export const textOf = (html: string) =>
  html
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();

type Item = Awaited<ReturnType<typeof publishedItemsById>>[number];

function specText(spec: Item['specs'][number]): string | null {
  const value =
    spec.type === 'number'
      ? spec.number === null
        ? ''
        : String(spec.number)
      : spec.type === 'text'
        ? (spec.text ?? '')
        : spec.options.map((option) => option.label).join(', ');
  if (value === '') return null;
  return `- ${spec.name}: ${value}${spec.unit ? ` ${spec.unit}` : ''}`;
}

/** A catalog item as the prompt gets it: what the site says about it, word for word. */
function itemText(item: Item, language: AiPromptLanguage): string {
  const label = LABELS[language];
  const lines = [`${item.name}${item.model ? ` (${item.model})` : ''}`];
  lines.push(`${label.address}: ${item.path}`);
  lines.push(`${label.category}: ${item.category.name}`);
  if (item.brand) lines.push(`${label.brand}: ${item.brand.name}`);
  if (item.summary) lines.push(`${label.summary}: ${item.summary}`);
  if (item.applications.length > 0) {
    lines.push(`${label.applications}: ${item.applications.join('; ')}`);
  }
  const specs = item.specs.flatMap((spec) => specText(spec) ?? []);
  if (specs.length > 0) lines.push(`${label.specs}:`, ...specs);
  const description = textOf(item.descriptionHtml).slice(0, DESCRIPTION_ROOM);
  if (description) lines.push(`${label.description}: ${description}`);
  return lines.join('\n');
}

/** The comparable form of an address: without the site's origin, a query, a hash or a last slash. */
function linkKey(href: string, base: string): string {
  let value = href.trim();
  if (base && value.toLowerCase().startsWith(base.toLowerCase())) value = value.slice(base.length);
  value = value.replace(/[?#].*$/, '');
  if (value.length > 1) value = value.replace(/\/+$/, '');
  return value === '' ? '/' : value;
}

interface Material {
  catalogItems: string;
  links: string;
  /** The address a link of the body keeps; null for any other. */
  link: (href: string) => string | null;
}

async function gatherMaterial(
  ctx: DraftJobContext,
  brief: typeof b.$inferSelect,
  language: AiPromptLanguage,
): Promise<Material> {
  const delivery = await deliveryContext({
    db: ctx.db,
    storage: ctx.storage,
    origin: ctx.origin,
    registry: ctx.registry,
    ...(ctx.now && { now: ctx.now() }),
  });
  const items = await publishedItemsById(delivery, brief.locale, brief.catalogItems);
  const posts = await publishedPostSummaries(delivery, brief.locale, {
    ids: brief.linkPosts,
    limit: AI_BRIEF_LIMITS.links,
  });
  const links: BriefLink[] = [
    ...posts.map((post) => ({ title: post.title, path: post.path })),
    ...(parseLinkLines(brief.linkLines) ?? []),
    ...items.map((item) => ({ title: item.name, path: item.path })),
  ];
  const base = delivery.config.frontend.baseUrl.replace(/\/+$/, '');
  const allowed = new Map(links.map((link) => [linkKey(link.path, base), link.path]));
  return {
    catalogItems: items.map((item) => itemText(item, language)).join('\n\n'),
    links: links.map((link) => `- ${link.title}: ${link.path}`).join('\n'),
    link: (href) => allowed.get(linkKey(href, base)) ?? null,
  };
}

const keywordsOf = (value: string) =>
  value
    .split(/[\n,，、;；]+/)
    .map((keyword) => keyword.trim())
    .filter(Boolean);

/**
 * Writes the draft of a queued record; see the file's first lines. Never throws for what a
 * generation can fail with: the failure is recorded on the record.
 */
export async function runDraftJob(
  ctx: DraftJobContext,
  data: { briefId: string; jobId: string },
): Promise<DraftJobOutcome> {
  const { db } = ctx;
  const now = ctx.now ?? (() => new Date());
  if (!isUuid(data.briefId) || !isUuid(data.jobId)) return 'stale';
  const mine = and(eq(b.id, data.briefId), eq(b.jobId, data.jobId));

  // Taken once: a job delivered again finds the record running, done or failed.
  const [brief] = await db
    .update(b)
    .set({ status: 'running', startedAt: now() })
    .where(and(mine, eq(b.status, 'queued')))
    .returning();
  if (!brief) return 'stale';

  const fail = async (error: AiDraftError): Promise<DraftJobOutcome> => {
    const [failed] = await db
      .update(b)
      .set({ status: 'failed', error, jobId: null, finishedAt: now(), updatedAt: now() })
      .where(and(mine, eq(b.status, 'running')))
      .returning({ id: b.id });
    return failed ? 'failed' : 'discarded';
  };

  try {
    return await draft(ctx, data, brief, fail, now);
  } catch (error) {
    // Nothing a generation is known to fail with: the record says so at once instead of
    // looking busy until it counts as interrupted (docs/adr/0081, C11).
    log('error', 'ai draft failed unexpectedly', {
      brief: brief.id,
      error: error instanceof Error ? error.message : String(error),
    });
    return await fail('internal').catch(() => 'failed' as const);
  }
}

/** The generation itself, once the record is taken. */
async function draft(
  ctx: DraftJobContext,
  data: { briefId: string; jobId: string },
  brief: typeof b.$inferSelect,
  fail: (error: AiDraftError) => Promise<DraftJobOutcome>,
  now: () => Date,
): Promise<DraftJobOutcome> {
  const { db } = ctx;
  // Who asked must still be allowed to, with the module on.
  const inactive = await inactiveModules(db, ctx.registry);
  if (inactive.has('ai')) return fail('module_off');
  const user = brief.requestedBy ? await loadAuthUser(db, brief.requestedBy) : null;
  if (!user) return fail('not_allowed');
  const allowed = { ...user, inactiveModules: inactive };
  if (!can(allowed, AI_USE) || !can(allowed, POSTS_EDIT)) return fail('not_allowed');
  if (!(await contentLanguages(db)).codes.includes(brief.locale)) return fail('language_gone');

  const { language } = await readPromptSettings(db);
  const material = await gatherMaterial(ctx, brief, language);
  const prompt = await aiPrompt(db, 'draft', {
    locale: brief.locale,
    values: {
      topic: brief.topic,
      outline: brief.outline,
      language: languageLabel(brief.locale, language),
      catalog_items: material.catalogItems,
      keywords: brief.keywords,
      intent: brief.intent,
      audience: brief.audience,
      links: material.links,
    },
  });

  const result = await aiComplete(db, ctx.services, {
    purpose: 'writing',
    actorId: user.id,
    messages: [{ role: 'user', content: `${prompt.text}\n\n${DRAFT_FORMAT[prompt.language]}` }],
    timeoutMs: AI_BRIEF_LIMITS.draftTimeoutMs,
  });
  if (!result.ok) return fail(result.error satisfies AiError);
  // A draft cut off in the middle is not a draft.
  if (result.truncated) return fail('truncated');

  const parsed = parseDraft(result.text, {
    link: material.link,
    fallbackSlug: slugify(brief.topic).slice(0, 80) || `draft-${brief.id.slice(0, 8)}`,
  });
  if (!parsed.ok) return fail(parsed.error);
  const { draft } = parsed;

  try {
    return await db.transaction(async (tx): Promise<DraftJobOutcome> => {
      // Still this generation? Cancelled or replaced while the model wrote: nothing is kept.
      const [current] = await tx.select().from(b).where(eq(b.id, brief.id)).for('update');
      if (!current || current.jobId !== data.jobId || current.status !== 'running') {
        return 'discarded';
      }
      const post = await createAiDraft(
        tx,
        {
          locale: brief.locale,
          title: draft.title,
          slug: draft.slug,
          excerpt: draft.summary,
          body: draft.body,
          keyTakeaways: draft.keyTakeaways,
          description: draft.description,
          keywords: keywordsOf(brief.keywords),
        },
        { id: user.id, ip: null },
        { briefId: brief.id, callId: result.callId, model: result.model },
      );
      await tx
        .update(b)
        .set({
          status: 'done',
          error: null,
          jobId: null,
          postId: post.id,
          altSuggestions: draft.imageAlts,
          // What the model was given, word for word: the draft's figures and standard numbers
          // are checked against it later (grounding.ts, docs/adr/0077).
          grounding: {
            facts: prompt.facts?.text ?? '',
            catalogItems: material.catalogItems,
            links: material.links,
          },
          finishedAt: now(),
          updatedAt: now(),
        })
        .where(eq(b.id, brief.id));
      return 'done';
    });
  } catch (error) {
    // What the checks of a saved post refuse (too long, too deep, a language that went).
    if (error instanceof PostError) return fail('invalid_content');
    throw error;
  }
}

/** What a dashboard needs to offer "turn into a topic": the records that came from it. */
export interface TopicHandover {
  /** Writing records by the text handed over (see `topicKey`): the latest one's id. */
  opportunity: Record<string, string>;
  question: Record<string, string>;
}

/**
 * The handed-over topics that already have a writing record (chapter 14, "看板联动";
 * docs/adr/0079), for the dashboards to mark. Null for whoever may not use AI or while the
 * module is off: the dashboards then look as they did before the module existed.
 */
export async function topicHandover(
  db: Executor,
  user: Parameters<typeof can>[0],
): Promise<TopicHandover | null> {
  if (!can(user, AI_USE)) return null;
  const rows = await db
    .select({ id: b.id, origin: b.origin })
    .from(b)
    .where(sql`${b.origin}->>'kind' in ('opportunity', 'question')`)
    .orderBy(desc(b.createdAt), desc(b.id))
    .limit(AI_BRIEF_LIMITS.briefs);
  const found: TopicHandover = { opportunity: {}, question: {} };
  for (const { id, origin } of rows) {
    if (origin.kind === 'manual' || !origin.text) continue;
    const key = topicKey(origin.text);
    // Own properties only: a keyword may be called `constructor`.
    if (key && !Object.hasOwn(found[origin.kind], key)) found[origin.kind][key] = id;
  }
  return found;
}
