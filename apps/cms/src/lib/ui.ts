// Small client-side helpers shared by admin pages.
import type { SubmitFunction } from '$app/forms';
import { page } from '$app/state';
import { m } from '#lib/paraglide/messages.js';
import { getLocale } from '#lib/paraglide/runtime.js';

const messages = m as unknown as Record<string, (() => string) | undefined>;

/** Turns an error code returned by a form action into a message (`error_<code>`). */
export function errorText(code: string | null | undefined): string | null {
  if (!code) return null;
  return messages[`error_${code}`]?.() ?? code;
}

/**
 * A time in the account's time zone, which the admin layout puts into the page data: the same on
 * server and client, and the same as the home page, the inquiries and the schedules show.
 * Outside the admin layout (no `timeZone` in the page data) it is the runtime's own zone.
 */
export function formatDate(value: Date | string | null | undefined): string {
  if (!value) return m.never();
  const timeZone = (page.data as { timeZone?: string }).timeZone;
  return new Date(value).toLocaleString(getLocale() === 'zh' ? 'zh-CN' : 'en', { timeZone });
}

/** Like formatDate, in a given time zone (e.g. UTC), the same on server and client. */
export function formatDateIn(value: Date | string | null | undefined, timeZone: string): string {
  if (!value) return m.never();
  return new Date(value).toLocaleString(getLocale() === 'zh' ? 'zh-CN' : 'en', { timeZone });
}

/** A `mailto:` link. What the address has before the `@` may contain `?`, `&` and `%`. */
export function mailtoHref(address: string): string {
  return `mailto:${encodeURIComponent(address).replaceAll('%40', '@')}`;
}

/** Native <select> styled like the shadcn inputs. */
export const selectClass =
  'native-select border-input bg-background h-9 rounded-md border ps-2.5 pe-7 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/30';

/** Multi-line counterpart of the shadcn input. */
export const textareaClass =
  'border-input bg-background min-h-20 w-full rounded-md border px-2.5 py-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/30 aria-invalid:border-destructive';

/**
 * `enhance` that keeps what is in the form after saving. Settings forms show the stored
 * values, which the reloaded data brings back; resetting would show the first page load's.
 */
export const keepValues: SubmitFunction =
  () =>
  async ({ update }) => {
    await update({ reset: false });
  };

/**
 * `enhance` for a page whose address says what it shows (`?pushes=failed&page=2`): `?/action` has
 * none of that, and following it would drop the filter and scroll to the top.
 */
export const inPlace: SubmitFunction =
  () =>
  async ({ update }) => {
    await update({ navigate: false });
  };

/** `inPlace` and `keepValues` in one. */
export const keepValuesInPlace: SubmitFunction =
  () =>
  async ({ update }) => {
    await update({ navigate: false, reset: false });
  };

/**
 * Field check for a form action result of the settings pages: whether `field`, or anything
 * below it (`content.1.code` under `content`), failed in the form called `name`.
 */
export function failedFields(form: unknown, name: string): (field: string) => boolean {
  const result = form as { failed?: string; invalid?: string[] } | null | undefined;
  const fields = result?.failed === name ? (result.invalid ?? []) : [];
  return (field) => fields.some((f) => f === field || f.startsWith(`${field}.`));
}

/** Attachment: scrolls what just appeared into view, unless it is already there. */
export function reveal(element: Element): void {
  element.scrollIntoView({ block: 'nearest' });
}
