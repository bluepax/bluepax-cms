import { error, redirect } from '@sveltejs/kit';
import { GEO_LIMITS } from '#lib/insights.ts';
import { field, requirePermission } from '#lib/server/guard.ts';
import { topicHandover } from '#lib/server/modules/ai/writing.ts';
import { deletePrompt, updatePrompt } from '#lib/server/modules/insights/geo-prompts.ts';
import { promptDetail } from '#lib/server/modules/insights/geo-report.ts';
import { INSIGHTS_VIEW } from '#lib/server/modules/insights/settings.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import type { Actions, PageServerLoad } from './$types';
import { promptAction } from '../actions.ts';

// One question of the library (chapter 14, "引用监测"; docs/adr/0060): its wording, whether it
// is asked, and what each engine answered lately — the text and the links for 90 days.
export const load: PageServerLoad = async ({ locals, params }) => {
  const user = requirePermission(locals, INSIGHTS_VIEW);
  const db = getDatabase();
  const detail = await promptDetail(db, params.id);
  if (!detail) error(404, 'Not found');
  return {
    ...detail,
    // "Turn into a topic", for those who may use AI while that module is on (docs/adr/0079).
    topics: (await topicHandover(db, user))?.question ?? null,
    length: GEO_LIMITS.promptLength,
    keepDays: GEO_LIMITS.answerKeepDays,
    history: GEO_LIMITS.history,
  };
};

export const actions: Actions = {
  edit: (event) =>
    promptAction(event, 'prompt-saved', (actor, form) =>
      updatePrompt(getDatabase(), event.params.id, { text: field(form, 'text') }, actor),
    ),
  // Pause or resume: a paused question stays in the library and is not asked.
  toggle: (event) =>
    promptAction(event, 'prompt-toggled', (actor, form) =>
      updatePrompt(
        getDatabase(),
        event.params.id,
        { enabled: field(form, 'enabled') === 'true' },
        actor,
      ),
    ),
  remove: async (event) => {
    const result = await promptAction(event, 'prompt-removed', (actor) =>
      deletePrompt(getDatabase(), event.params.id, actor),
    );
    if ('saved' in result) redirect(303, '/insights/geo/prompts?removed=1');
    return result;
  },
};
