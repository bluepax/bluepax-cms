// What the admin error pages say for a status (403, 404, 500 and the rest). A server error never
// shows its message: an unexpected error could carry internals (SvelteKit already replaces it
// with "Internal Error", but the page does not rely on that).
import { m } from '#lib/paraglide/messages.js';

export type ErrorKind = 'forbidden' | 'not_found' | 'server' | 'other';

export function errorKind(status: number): ErrorKind {
  if (status === 403) return 'forbidden';
  if (status === 404 || status === 410) return 'not_found';
  if (status >= 500) return 'server';
  return 'other';
}

export interface ErrorText {
  title: string;
  description: string;
}

export function errorText(status: number, message: string | undefined): ErrorText {
  switch (errorKind(status)) {
    case 'forbidden':
      return { title: m.error_page_forbidden_title(), description: m.error_page_forbidden_text() };
    case 'not_found':
      return { title: m.error_page_not_found_title(), description: m.error_page_not_found_text() };
    case 'server':
      return { title: m.error_page_server_title(), description: m.error_page_server_text() };
    default:
      // Other client errors (400, 405, 413 …) carry a message meant for the user.
      return {
        title: m.error_page_other_title(),
        description: message?.trim() || m.error_page_other_text(),
      };
  }
}
