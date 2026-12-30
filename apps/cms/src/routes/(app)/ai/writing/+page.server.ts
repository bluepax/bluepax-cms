import { fail, redirect } from '@sveltejs/kit';
import { AI_BRIEF_LIMITS, AI_BRIEF_ORIGINS, handedTopic } from '#lib/ai.ts';
import { field, requirePermission } from '#lib/server/guard.ts';
import { clientIp } from '#lib/server/http.ts';
import { instanceSettings } from '#lib/server/instance.ts';
import { readAiDefaults } from '#lib/server/modules/ai/providers.ts';
import { AI_MANAGE, AI_USE } from '#lib/server/modules/ai/settings.ts';
import {
  AiBriefError,
  createBrief,
  deleteBrief,
  listBriefs,
} from '#lib/server/modules/ai/writing.ts';
import { POSTS_EDIT } from '#lib/server/modules/posts/manifest.ts';
import { can } from '#lib/server/modules/users/auth.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import type { Actions, PageServerLoad } from './$types';

// AI writing (chapter 14, "写作"; docs/adr/0076): the writing records everyone who may use AI
// shares, and the form a new one starts from, while the module is on (404 otherwise). A topic
// handed over by a dashboard arrives in the address — `?topic=…&from=opportunity|question` —
// and only fills the form in: nothing is created before somebody asks. What the address says is
// anybody's text (docs/adr/0079): cut to a topic's length, and a source that is not one of the two
// counts as typed in.
export const load: PageServerLoad = async ({ locals, url }) => {
  const user = requirePermission(locals, AI_USE);
  const db = getDatabase();
  const [briefs, settings, defaults] = await Promise.all([
    listBriefs(db),
    instanceSettings(db),
    readAiDefaults(db),
  ]);
  const from = AI_BRIEF_ORIGINS.find((kind) => kind === url.searchParams.get('from')) ?? 'manual';
  return {
    briefs,
    languages: settings.languages.content.map((language) => language.code),
    primary: settings.languages.primary,
    limits: { briefs: AI_BRIEF_LIMITS.briefs, topicLength: AI_BRIEF_LIMITS.topicLength },
    start: {
      topic: handedTopic(url.searchParams.get('topic') ?? ''),
      from,
    },
    // Without a model for writing nothing can be generated; admins are shown where to set it.
    removed: url.searchParams.has('removed'),
    modelMissing: defaults.writing === null,
    can: { manage: can(user, AI_MANAGE), posts: can(user, POSTS_EDIT) },
  };
};

export const actions: Actions = {
  create: async (event) => {
    const user = requirePermission(event.locals, AI_USE);
    const form = await event.request.formData();
    const topic = field(form, 'topic');
    const from = field(form, 'from');
    let id: string;
    try {
      id = await createBrief(
        getDatabase(),
        {
          topic,
          locale: field(form, 'locale'),
          // What the dashboard had, as it was: the topic may have been reworded since.
          origin: { kind: from, text: field(form, 'fromText') },
        },
        { id: user.id, ip: clientIp(event) },
      );
    } catch (error) {
      if (!(error instanceof AiBriefError)) throw error;
      return fail(400, {
        failed: 'ai-brief',
        error: `ai_brief_${error.code}`,
        invalid: error.fields,
        topic,
      });
    }
    redirect(303, `/ai/writing/${id}`);
  },
  remove: async (event) => {
    const user = requirePermission(event.locals, AI_USE);
    const form = await event.request.formData();
    try {
      await deleteBrief(getDatabase(), field(form, 'id'), { id: user.id, ip: clientIp(event) });
    } catch (error) {
      if (!(error instanceof AiBriefError)) throw error;
      return fail(error.code === 'not_found' ? 404 : 409, {
        failed: 'ai-brief',
        error: `ai_brief_${error.code}`,
      });
    }
    return { saved: 'ai-brief-removed' };
  },
};
