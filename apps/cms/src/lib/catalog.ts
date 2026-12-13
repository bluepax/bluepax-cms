// Client-side helpers of the catalog item pages: error messages and the result of a form.
import { m } from '#lib/paraglide/messages.js';

const messages = m as unknown as Record<
  string,
  ((inputs?: Record<string, unknown>) => string) | undefined
>;

/** Message for a catalog error code (`catalog_error_<code>`), with its details filled in. */
export function catalogErrorText(
  code: string,
  details: { reason?: string; title?: string; count?: number; locales?: string[] } = {},
): string {
  if (code === 'media' && details.reason) {
    return messages[`media_error_${details.reason}`]?.({ limit: '', size: '' }) ?? details.reason;
  }
  return (
    messages[`catalog_error_${code}`]?.({
      title: details.title ?? '',
      count: details.count ?? 0,
      locales: (details.locales ?? []).join(m.list_separator()),
    }) ?? code
  );
}

/** The result of a catalog item form action, as the pages read it. */
export interface CatalogFormResult {
  saved?: string;
  failed?: string;
  error?: string;
  invalid?: string[];
  details?: {
    fields?: string[];
    reason?: string;
    title?: string;
    count?: number;
    locales?: string[];
  };
  slugChanged?: boolean;
  workingCopy?: boolean;
  scheduledAt?: Date;
}
