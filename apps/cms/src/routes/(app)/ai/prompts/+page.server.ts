import { error, fail } from '@sveltejs/kit';
import { m } from '#lib/paraglide/messages.js';
import { field, requirePermission } from '#lib/server/guard.ts';
import { clientIp } from '#lib/server/http.ts';
import {
  AI_PROMPT_LIMITS,
  AiPromptError,
  isPromptKey,
  previewPrompt,
  readPromptSettings,
  resetPromptTemplate,
  savePromptOptions,
  savePromptTemplate,
} from '#lib/server/modules/ai/prompts.ts';
import { AI_MANAGE } from '#lib/server/modules/ai/settings.ts';
import type { Actor } from '#lib/server/modules/site/settings.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import type { Actions, PageServerLoad, RequestEvent } from './$types';

// The prompt templates (chapter 14, "提示词模板"; docs/adr/0075): admins only, while the module
// is on (404 otherwise). Nothing on this page calls a model: the preview fills a template with
// example material and shows the text.
export const load: PageServerLoad = async ({ locals }) => {
  requirePermission(locals, AI_MANAGE);
  return { prompts: await readPromptSettings(getDatabase()), limits: AI_PROMPT_LIMITS };
};

/** The template field is not trimmed like other fields: its own check tidies it. */
const templateText = (form: FormData) => {
  const value = form.get('text');
  return typeof value === 'string' ? value : '';
};

/**
 * Runs one of the actions; a refusal becomes a message of the page, with the template it is
 * about so that the reasons show under that one.
 */
async function act<T>(
  event: RequestEvent,
  saved: string,
  run: (actor: Actor) => Promise<T>,
  key?: string,
) {
  // Before anything of the request is looked at: who may.
  const user = requirePermission(event.locals, AI_MANAGE);
  try {
    const result = await run({ id: user.id, ip: clientIp(event) });
    return { saved, ...(result as object) };
  } catch (refused) {
    if (!(refused instanceof AiPromptError)) throw refused;
    return fail(400, {
      failed: 'ai-prompts',
      error: `ai_prompt_${refused.code}`,
      issues: refused.issues,
      ...(key ? { key } : {}),
    });
  }
}

/** The template a form names; one that does not exist is not there. */
function templateKey(form: FormData) {
  const key = field(form, 'key');
  if (!isPromptKey(key)) error(404, m.error_not_found());
  return key;
}

export const actions: Actions = {
  options: async (event) => {
    requirePermission(event.locals, AI_MANAGE);
    const form = await event.request.formData();
    return act(event, 'ai-prompt-options', (actor) =>
      savePromptOptions(
        getDatabase(),
        { language: field(form, 'language'), style: field(form, 'style') },
        actor,
      ),
    );
  },
  save: async (event) => {
    requirePermission(event.locals, AI_MANAGE);
    const form = await event.request.formData();
    const key = templateKey(form);
    return act(
      event,
      'ai-prompt',
      async (actor) => {
        const { modified } = await savePromptTemplate(
          getDatabase(),
          key,
          templateText(form),
          actor,
        );
        return { key, ...(modified ? {} : { saved: 'ai-prompt-default' }) };
      },
      key,
    );
  },
  reset: async (event) => {
    requirePermission(event.locals, AI_MANAGE);
    const form = await event.request.formData();
    const key = templateKey(form);
    return act(event, 'ai-prompt-reset', async (actor) => {
      await resetPromptTemplate(getDatabase(), key, actor);
      return { key };
    });
  },
  // Fills the template as typed (saved or not) with example material; sends nothing anywhere.
  preview: async (event) => {
    requirePermission(event.locals, AI_MANAGE);
    const form = await event.request.formData();
    const key = templateKey(form);
    return act(
      event,
      'ai-prompt-preview',
      async () => ({
        key,
        preview: await previewPrompt(getDatabase(), key, templateText(form)),
      }),
      key,
    );
  },
};
