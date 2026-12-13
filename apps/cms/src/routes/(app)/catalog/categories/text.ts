// Client-side helpers of the category pages: error messages and the names of catalog types.
import { m } from '#lib/paraglide/messages.js';

const messages = m as unknown as Record<
  string,
  ((inputs?: Record<string, unknown>) => string) | undefined
>;

/** The result of a category form action, as the pages read it. */
export interface CategoryFormResult {
  saved?: string;
  failed?: string;
  error?: string;
  invalid?: string[];
  details?: { fields?: string[]; reason?: string; title?: string; count?: number };
  created?: boolean;
}

/** Message for a catalog error code (`catalog_error_<code>`), with its details filled in. */
export function categoryErrorText(
  code: string,
  details: { reason?: string; title?: string; count?: number } = {},
): string {
  if (code === 'media' && details.reason) {
    return messages[`media_error_${details.reason}`]?.({ limit: '', size: '' }) ?? details.reason;
  }
  return (
    messages[`catalog_error_${code}`]?.({
      title: details.title ?? '',
      count: details.count ?? 0,
      locales: '',
    }) ?? code
  );
}

/** The name of a catalog type in the primary content language, else in any, else its key. */
export function typeName(
  type: { key: string; name: Record<string, string> },
  primary: string,
): string {
  return type.name[primary] || Object.values(type.name).find(Boolean) || type.key;
}
