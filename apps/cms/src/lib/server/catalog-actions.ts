// Form actions of the catalog module. Items need `catalog.edit`; publishing, taking offline
// and scheduling also `catalog.publish`, deleting `catalog.delete`. Categories need
// `catalog.categories`; catalog types and the spec and brand dictionaries need `catalog.manage`,
// which only admins have (chapter 4). UI and API refuse alike (chapter 28).
import { error, fail, type RequestEvent } from '@sveltejs/kit';
import { m } from '#lib/paraglide/messages.js';
import { requirePermission } from './guard.ts';
import { clientIp } from './http.ts';
import { CatalogError, catalogErrorStatus } from './modules/catalog/errors.ts';

export {
  CATALOG_CATEGORIES,
  CATALOG_DELETE,
  CATALOG_EDIT,
  CATALOG_MANAGE,
  CATALOG_PUBLISH,
} from './modules/catalog/manifest.ts';

export interface Actor {
  id: string;
  ip: string | null;
}

/**
 * Runs one catalog form after checking every permission in `permissions` (the first is the
 * area's own). A CatalogError comes back as 400 / 409 with its code, fields and details; a
 * missing record is a 404. `run` may redirect.
 */
export async function catalogAction(
  event: RequestEvent,
  permissions: readonly [string, ...string[]],
  formName: string,
  run: (form: FormData, actor: Actor) => Promise<unknown>,
) {
  let user = requirePermission(event.locals, permissions[0]);
  for (const permission of permissions.slice(1)) {
    user = requirePermission(event.locals, permission);
  }
  const form = await event.request.formData();
  let result: unknown;
  try {
    result = await run(form, { id: user.id, ip: clientIp(event) });
  } catch (err) {
    if (!(err instanceof CatalogError)) throw err;
    if (err.code === 'not_found') error(404, m.error_not_found());
    return fail(catalogErrorStatus(err.code), {
      failed: formName,
      error: err.code,
      invalid: err.details.fields ?? [],
      details: err.details,
    });
  }
  return { saved: formName, ...(result && typeof result === 'object' ? result : {}) };
}

/** Loads a record, turning a missing one into a 404. */
export async function loadOr404<T>(load: () => Promise<T>): Promise<T> {
  try {
    return await load();
  } catch (err) {
    if (err instanceof CatalogError && err.code === 'not_found') error(404, m.error_not_found());
    throw err;
  }
}
