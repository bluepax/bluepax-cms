import { fail } from '@sveltejs/kit';
import { field, requirePermission } from '#lib/server/guard.ts';
import { clientIp } from '#lib/server/http.ts';
import {
  AiFactsError,
  factLibraryPage,
  moveFact,
  removeFact,
  saveFact,
  saveFactSources,
  saveKeepTerms,
} from '#lib/server/modules/ai/facts.ts';
import { AI_USE } from '#lib/server/modules/ai/settings.ts';
import type { Actor } from '#lib/server/modules/site/settings.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import type { Actions, PageServerLoad, RequestEvent } from './$types';

// The brand fact library (chapter 14, "品牌事实库"; docs/adr/0075): whoever may use AI reads
// and maintains it, while the module is on (404 otherwise). Site data shows in the language
// of the admin interface; a draft gets it in the language it is written in.
export const load: PageServerLoad = async ({ locals }) => {
  const user = requirePermission(locals, AI_USE);
  return factLibraryPage(getDatabase(), user.locale);
};

/** Runs one of the actions; a refusal becomes a message of the page. */
async function act(event: RequestEvent, saved: string, run: (actor: Actor) => Promise<unknown>) {
  // Before anything of the request is looked at: who may.
  const user = requirePermission(event.locals, AI_USE);
  try {
    await run({ id: user.id, ip: clientIp(event) });
    return { saved };
  } catch (error) {
    if (!(error instanceof AiFactsError)) throw error;
    return fail(error.code === 'not_found' ? 404 : 400, {
      failed: 'ai-facts',
      error: `ai_fact_${error.code}`,
    });
  }
}

export const actions: Actions = {
  save: async (event) => {
    requirePermission(event.locals, AI_USE);
    const form = await event.request.formData();
    const id = field(form, 'id');
    return act(event, id === '' ? 'ai-fact-created' : 'ai-fact', (actor) =>
      saveFact(
        getDatabase(),
        { id, group: field(form, 'group'), name: field(form, 'name'), text: field(form, 'text') },
        actor,
      ),
    );
  },
  remove: async (event) => {
    requirePermission(event.locals, AI_USE);
    const form = await event.request.formData();
    return act(event, 'ai-fact-removed', (actor) =>
      removeFact(getDatabase(), field(form, 'id'), actor),
    );
  },
  move: async (event) => {
    requirePermission(event.locals, AI_USE);
    const form = await event.request.formData();
    return act(event, 'ai-fact-moved', (actor) =>
      moveFact(
        getDatabase(),
        field(form, 'id'),
        field(form, 'direction') === 'up' ? 'up' : 'down',
        actor,
      ),
    );
  },
  sources: async (event) => {
    requirePermission(event.locals, AI_USE);
    const form = await event.request.formData();
    return act(event, 'ai-fact-sources', (actor) =>
      saveFactSources(getDatabase(), form.getAll('source').map(String), actor),
    );
  },
  terms: async (event) => {
    requirePermission(event.locals, AI_USE);
    const form = await event.request.formData();
    return act(event, 'ai-keep-terms', (actor) =>
      saveKeepTerms(
        getDatabase(),
        { auto: form.get('auto') !== null, text: field(form, 'terms') },
        actor,
      ),
    );
  },
};
