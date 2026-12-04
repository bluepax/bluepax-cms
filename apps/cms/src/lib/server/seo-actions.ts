// Form actions of the SEO pages (docs/spec/README.md chapter 3, docs/adr/0023). Defaults, the
// redirect table and the 404 log need `seo.edit` (editors have it); robots and the site
// verification tags need `seo.manage` (admins only). UI and API refuse alike (chapter 12).
import { error, fail, type RequestEvent } from '@sveltejs/kit';
import { m } from '#lib/paraglide/messages.js';
import { deliveryContext, type DeliveryContext } from './delivery/context.ts';
import { requirePermission } from './guard.ts';
import { clientIp } from './http.ts';
import { registry } from './modules.ts';
import { SeoError, seoErrorStatus } from './modules/seo/errors.ts';
import type { RedirectActor } from './modules/seo/store.ts';
import { InvalidInputError } from './modules/site/values.ts';
import { getDatabase, getStorage } from './runtime.ts';

export { SEO_EDIT, SEO_MANAGE } from './modules/seo/settings.ts';

/**
 * Runs one SEO form after checking `permission`. A SeoError comes back with its status, code
 * and details (fields, CSV rows), invalid settings as 400 with the fields; a missing entry is a
 * 404. `run` may redirect.
 */
export async function seoAction(
  event: RequestEvent,
  permission: string,
  formName: string,
  run: (form: FormData, actor: RedirectActor & { id: string }) => Promise<unknown>,
) {
  const user = requirePermission(event.locals, permission);
  const form = await event.request.formData();
  let result: unknown;
  try {
    result = await run(form, { id: user.id, ip: clientIp(event) });
  } catch (err) {
    if (err instanceof SeoError) {
      if (err.code === 'not_found') error(404, m.error_not_found());
      return fail(seoErrorStatus(err.code), {
        failed: formName,
        error: err.code,
        invalid: err.details.fields ?? [],
        details: err.details,
      });
    }
    if (err instanceof InvalidInputError) {
      return fail(400, {
        failed: formName,
        error: 'invalid',
        invalid: err.fields,
        ...(err.reason && { reason: err.reason }),
      });
    }
    throw err;
  }
  return { saved: formName, ...(result && typeof result === 'object' ? result : {}) };
}

/** What the Delivery API would answer, for the previews (sitemap status, robots.txt, llms.txt). */
export function seoPreviewContext(event: Pick<RequestEvent, 'url'>): Promise<DeliveryContext> {
  return deliveryContext({
    db: getDatabase(),
    storage: getStorage(),
    origin: event.url.origin,
    registry,
  });
}
