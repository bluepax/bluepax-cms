import { fail } from '@sveltejs/kit';
import { AI_TRANSLATION_LIMITS } from '#lib/ai.ts';
import { field, requirePermission } from '#lib/server/guard.ts';
import { clientIp } from '#lib/server/http.ts';
import { readAiDefaults } from '#lib/server/modules/ai/providers.ts';
import { AI_MANAGE, AI_USE } from '#lib/server/modules/ai/settings.ts';
import {
  AiTranslationProblem,
  cancelTranslation,
  deleteTranslationRecord,
  listTranslations,
  retryTranslation,
  translationEditPermission,
  translationTarget,
} from '#lib/server/modules/ai/translation.ts';
import type { Actor } from '#lib/server/modules/site/settings.ts';
import { can } from '#lib/server/modules/users/auth.ts';
import { getDatabase, getJobs } from '#lib/server/runtime.ts';
import type { Actions, PageServerLoad, RequestEvent } from './$types';

// AI translation (chapter 14, "翻译"; docs/adr/0078): every translation record and where it
// stands, for whoever may use AI while the module is on (404 otherwise). A translation is
// asked for on the editor of the post, page or catalog item; here it can be cancelled, asked
// for again and removed from the list — each by who may also edit that kind of content.
export const load: PageServerLoad = async ({ locals, depends }) => {
  const user = requirePermission(locals, AI_USE);
  depends('ai:translations');
  const db = getDatabase();
  const [records, defaults] = await Promise.all([listTranslations(db), readAiDefaults(db)]);
  return {
    records: records.map((record) => ({
      ...record,
      // Whether this account may open, cancel, repeat and remove it.
      mine: can(user, translationEditPermission(record.type)),
    })),
    limit: AI_TRANSLATION_LIMITS.records,
    modelMissing: defaults.translation === null,
    can: { manage: can(user, AI_MANAGE) },
  };
};

/** Runs an action on one record after checking that the account may edit its content. */
async function onRecord(
  event: RequestEvent,
  done: string,
  run: (id: string, form: FormData, actor: Actor) => Promise<void>,
) {
  // Before anything of the request is looked at: who may.
  const user = requirePermission(event.locals, AI_USE);
  const form = await event.request.formData();
  const id = field(form, 'id');
  try {
    const target = await translationTarget(getDatabase(), id);
    requirePermission(event.locals, translationEditPermission(target.type));
    await run(id, form, { id: user.id, ip: clientIp(event) });
  } catch (err) {
    if (!(err instanceof AiTranslationProblem)) throw err;
    return fail(err.code === 'not_found' ? 404 : 409, {
      aiError: err.code,
      aiLocales: err.locales,
    });
  }
  return { ai: done };
}

export const actions: Actions = {
  cancel: (event) =>
    onRecord(event, 'translate-cancelled', (id, _form, actor) =>
      cancelTranslation(getDatabase(), id, actor),
    ),
  retry: (event) =>
    onRecord(event, 'translate-queued', (id, form, actor) =>
      retryTranslation(getDatabase(), getJobs(), id, field(form, 'overwrite') === '1', actor),
    ),
  remove: (event) =>
    onRecord(event, 'translation-removed', (id, _form, actor) =>
      deleteTranslationRecord(getDatabase(), id, actor),
    ),
};
