import { fail, type RequestEvent } from '@sveltejs/kit';
import { requirePermission } from '#lib/server/guard.ts';
import { clientIp } from '#lib/server/http.ts';
import { PromptError } from '#lib/server/modules/insights/geo-prompts.ts';
import { INSIGHTS_VIEW } from '#lib/server/modules/insights/settings.ts';
import type { Actor } from '#lib/server/modules/site/settings.ts';

/**
 * Runs a change of the question library (chapter 14; docs/adr/0060): for whoever may view the
 * dashboards. A refusal becomes a message of the page.
 */
export async function promptAction<T>(
  event: RequestEvent,
  saved: string,
  run: (actor: Actor, form: FormData) => Promise<T>,
) {
  const user = requirePermission(event.locals, INSIGHTS_VIEW);
  const form = await event.request.formData();
  try {
    await run({ id: user.id, ip: clientIp(event) }, form);
    return { saved };
  } catch (error) {
    if (!(error instanceof PromptError)) throw error;
    return fail(error.code === 'not_found' ? 404 : 400, {
      failed: 'prompt',
      error: `prompt_${error.code}`,
    });
  }
}
