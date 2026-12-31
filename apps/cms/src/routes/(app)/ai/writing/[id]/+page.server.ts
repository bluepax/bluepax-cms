import { error, fail, redirect } from '@sveltejs/kit';
import { AI_BRIEF_LIMITS } from '#lib/ai.ts';
import { m } from '#lib/paraglide/messages.js';
import { field, requirePermission } from '#lib/server/guard.ts';
import { clientIp } from '#lib/server/http.ts';
import { instanceSettings } from '#lib/server/instance.ts';
import { checkedTransport } from '#lib/server/modules/ai/adapters.ts';
import { readAiDefaults, type AiServices } from '#lib/server/modules/ai/providers.ts';
import { AI_MANAGE, AI_USE } from '#lib/server/modules/ai/settings.ts';
import {
  AiBriefError,
  cancelDraft,
  copyBrief,
  deleteBrief,
  generateOutline,
  getBrief,
  requestDraft,
  saveBrief,
  type BriefInput,
} from '#lib/server/modules/ai/writing.ts';
import { pickItems } from '#lib/server/modules/catalog/items.ts';
import { POSTS_EDIT } from '#lib/server/modules/posts/manifest.ts';
import { pickPosts } from '#lib/server/modules/posts/posts.ts';
import type { Actor } from '#lib/server/modules/site/settings.ts';
import { can } from '#lib/server/modules/users/auth.ts';
import { aiEndpointOverride, encryptionKey, getDatabase, getJobs } from '#lib/server/runtime.ts';
import type { Actions, PageServerLoad, RequestEvent } from './$types';

// One writing record (chapter 14, "写作", "生成草稿"; docs/adr/0076): its brief, the outline
// the model can be asked for while the page waits, and the draft the worker writes — queued
// here, with what became of it. Whoever may use AI works on the brief (`ai.use`); asking for
// the draft also takes the permission to edit posts, since a post is what it makes.

const services = (): AiServices => ({
  encryptionKey: encryptionKey(),
  transport: checkedTransport(aiEndpointOverride()),
  ...(aiEndpointOverride() && { localPrefix: aiEndpointOverride()! }),
});

export const load: PageServerLoad = async ({ locals, params, depends, url }) => {
  const user = requirePermission(locals, AI_USE);
  // The page asks again while a draft is on its way.
  depends('ai:brief');
  const db = getDatabase();
  let brief;
  try {
    brief = await getBrief(db, params.id);
  } catch (failure) {
    if (failure instanceof AiBriefError) error(404, m.error_not_found());
    throw failure;
  }
  const catalog = !user.inactiveModules?.has('catalog');
  const [settings, defaults, items, posts, written] = await Promise.all([
    instanceSettings(db),
    readAiDefaults(db),
    catalog ? pickItems(db, { locale: brief.locale, ids: brief.catalogItems }) : [],
    pickPosts(db, { locale: brief.locale, ids: brief.linkPosts }),
    brief.postId ? pickPosts(db, { locale: brief.locale, ids: [brief.postId] }) : [],
  ]);
  return {
    brief,
    languages: settings.languages.content.map((language) => language.code),
    known: {
      items: Object.fromEntries(items.map((item) => [item.id, item])),
      posts: Object.fromEntries(posts.map((post) => [post.id, post])),
    },
    post: written[0] ? { id: written[0].id, title: written[0].title } : null,
    catalog,
    limits: {
      topicLength: AI_BRIEF_LIMITS.topicLength,
      noteLength: AI_BRIEF_LIMITS.noteLength,
      outlineLength: AI_BRIEF_LIMITS.outlineLength,
      catalogItems: AI_BRIEF_LIMITS.catalogItems,
      links: AI_BRIEF_LIMITS.links,
    },
    copied: url.searchParams.has('copied'),
    modelMissing: defaults.writing === null,
    can: { manage: can(user, AI_MANAGE), posts: can(user, POSTS_EDIT) },
  };
};

const ids = (value: string) => value.split(',').filter(Boolean);

function briefOf(form: FormData): BriefInput {
  return {
    topic: field(form, 'topic'),
    locale: field(form, 'locale'),
    keywords: field(form, 'keywords'),
    intent: field(form, 'intent'),
    audience: field(form, 'audience'),
    outline: field(form, 'outline'),
    catalogItems: ids(field(form, 'catalogItems')),
    linkPosts: ids(field(form, 'linkPosts')),
    linkLines: field(form, 'linkLines'),
  };
}

const STATUS: Partial<Record<AiBriefError['code'], number>> = {
  not_found: 404,
  locked: 409,
  not_running: 409,
  limit: 409,
  ai_failed: 502,
};

/** Runs one of the actions; a refusal becomes a message of the page. */
async function act(
  event: RequestEvent,
  saved: string,
  permissions: string[],
  run: (actor: Actor, form: FormData) => Promise<unknown>,
) {
  // Before anything of the request is looked at: who may.
  const user = requirePermission(event.locals, AI_USE);
  for (const permission of permissions) requirePermission(event.locals, permission);
  const form = await event.request.formData();
  try {
    await run({ id: user.id, ip: clientIp(event) }, form);
    return { saved };
  } catch (failure) {
    if (!(failure instanceof AiBriefError)) throw failure;
    return fail(STATUS[failure.code] ?? 400, {
      failed: 'ai-brief',
      error: `ai_brief_${failure.code}`,
      invalid: failure.fields,
      reason: failure.reason,
    });
  }
}

export const actions: Actions = {
  save: (event) =>
    act(event, 'ai-brief', [], (actor, form) =>
      saveBrief(getDatabase(), event.params.id, briefOf(form), actor),
    ),
  // Both save what the form holds first, so the model gets what the person sees.
  outline: (event) =>
    act(event, 'ai-outline', [], async (actor, form) => {
      const db = getDatabase();
      await saveBrief(db, event.params.id, briefOf(form), actor);
      await generateOutline(db, services(), event.params.id, actor);
    }),
  generate: (event) =>
    act(event, 'ai-draft-queued', [POSTS_EDIT], async (actor, form) => {
      const db = getDatabase();
      await saveBrief(db, event.params.id, briefOf(form), actor);
      await requestDraft(db, getJobs(), event.params.id, actor);
    }),
  cancel: (event) =>
    act(event, 'ai-draft-cancelled', [], (actor) =>
      cancelDraft(getDatabase(), event.params.id, actor),
    ),
  copy: async (event) => {
    let id = '';
    const result = await act(event, 'ai-brief-copied', [], async (actor) => {
      id = await copyBrief(getDatabase(), event.params.id, actor);
    });
    if (id === '') return result;
    redirect(303, `/ai/writing/${id}?copied`);
  },
  remove: async (event) => {
    let removed = false;
    const result = await act(event, 'ai-brief-removed', [], async (actor) => {
      await deleteBrief(getDatabase(), event.params.id, actor);
      removed = true;
    });
    if (!removed) return result;
    redirect(303, '/ai/writing?removed');
  },
};
