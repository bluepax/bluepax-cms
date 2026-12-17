// Client-side helpers of the catalog definition pages (catalog types, specs and brands;
// docs/adr/0037).
import { m } from '#lib/paraglide/messages.js';

/** The text in the primary language, else in any language, else a dash. */
export function nameIn(values: Record<string, string>, primary: string): string {
  return values[primary] ?? Object.values(values)[0] ?? '—';
}

/** The message of a CatalogError that a definition form got back (`catalogAction`). */
export function definitionError(code: string, form: unknown): string {
  const details =
    (form as { details?: { count?: number; reason?: string; title?: string } } | null | undefined)
      ?.details ?? {};
  switch (code) {
    case 'key_taken':
      return m.catalog_error_key_taken();
    case 'key_reserved':
      return m.catalog_error_key_reserved();
    case 'key_in_use':
      return m.catalog_error_key_in_use({ count: details.count ?? 0, title: details.title ?? '' });
    case 'in_use':
      return m.catalog_error_in_use({ count: details.count ?? 0 });
    case 'referenced':
      return m.catalog_error_referenced({ count: details.count ?? 0 });
    case 'has_categories':
      return m.catalog_error_has_categories({ count: details.count ?? 0 });
    case 'in_routing':
      return m.catalog_error_in_routing();
    case 'too_many':
      return m.catalog_error_too_many();
    case 'media':
      return details.reason === 'not_image'
        ? m.catalog_dict_error_media_not_image()
        : m.catalog_error_media();
    default:
      return m.catalog_error_invalid();
  }
}
