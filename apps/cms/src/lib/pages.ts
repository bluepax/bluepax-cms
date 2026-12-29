// Client-side helpers of the page editor.
import { m } from '#lib/paraglide/messages.js';

const messages = m as unknown as Record<
  string,
  ((inputs?: Record<string, unknown>) => string) | undefined
>;

export type Status = 'draft' | 'in_review' | 'published' | 'unpublished';

export function statusText(status: string): string {
  return messages[`pages_status_${status}`]?.() ?? status;
}

/** How a status looks: a dot whose colour means the same everywhere (chapter 5). */
export function statusClass(status: string | null): string {
  switch (status) {
    case 'published':
      return 'status tone-success';
    case 'in_review':
      return 'status tone-warning';
    case 'draft':
    case 'unpublished':
      return 'status';
    default:
      return 'status text-muted-foreground before:border before:border-dashed before:border-current before:bg-transparent';
  }
}

/** Name of a block type (`block_<key>` with hyphens as underscores). */
export function blockName(key: string): string {
  return messages[`block_${key.replaceAll('-', '_')}`]?.() ?? key;
}

/** Message for a page error code (`pages_error_<code>`), with its details filled in. */
export function pageErrorText(
  code: string,
  details: { reason?: string; title?: string } = {},
): string {
  if (code === 'media' && details.reason) {
    return messages[`media_error_${details.reason}`]?.({ limit: '', size: '' }) ?? details.reason;
  }
  return messages[`pages_error_${code}`]?.({ title: details.title ?? '' }) ?? code;
}

/** The result of a page form action, as the editor reads it. */
export interface PageFormResult {
  saved?: string;
  failed?: string;
  error?: string;
  invalid?: string[];
  details?: { fields?: string[]; reason?: string; items?: string[]; title?: string };
  slugChanged?: boolean;
}

/** Whether `field`, or anything below it, failed in the last action. */
export function failedIn(form: unknown): (field: string) => boolean {
  const fields = (form as PageFormResult | null | undefined)?.invalid ?? [];
  return (field) => fields.some((f) => f === field || f.startsWith(`${field}.`));
}
