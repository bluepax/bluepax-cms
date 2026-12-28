// The floating messages of the admin (docs/adr/0067): the result of an action shows on top of
// the page wherever it is scrolled to. The admin layout creates one `Toasts` and renders it;
// pages announce results with `resultToast` and `arrivalToast`, called while they initialise.
import { afterNavigate } from '$app/navigation';
import { getContext, setContext, untrack } from 'svelte';

export interface ToastMessage {
  error: boolean;
  /** One paragraph, or several. */
  text: string | string[];
  /** The page shows more about this result in a `ResultDetails`; the toast leads there. */
  details?: boolean;
}

export interface Toast {
  id: number;
  error: boolean;
  lines: string[];
  details: boolean;
}

/** Most messages on the screen at once. */
export const TOAST_LIMIT = 3;
/** How long a success stays. A failure stays until it is closed or something else happens. */
export const TOAST_MS = 5000;
/** The element a toast with `details` leads to. */
export const RESULT_DETAILS_ID = 'result-details';

export class Toasts {
  /** Newest first. */
  items = $state.raw<Toast[]>([]);
  /** Set once the first page is live. Until then the browser repeats what the server rendered. */
  live = false;
  #next = 0;
  #seen = new WeakSet<object>();

  /** Shows a message. The next result ends a failure; successes pile up to the limit. */
  show({ error, text, details = false }: ToastMessage): void {
    const lines = typeof text === 'string' ? [text] : text;
    const toast = { id: this.#next++, error, lines, details };
    this.items = [toast, ...this.items.filter((item) => !item.error)].slice(0, TOAST_LIMIT);
  }

  dismiss(id: number): void {
    this.items = this.items.filter((item) => item.id !== id);
  }

  /** A failure is about the page it happened on and the latest action there. */
  dropFailures(): void {
    if (this.items.some((item) => item.error)) {
      this.items = this.items.filter((item) => !item.error);
    }
  }

  /** Shows an action result once, however often the page renders with it. */
  take(result: unknown, read: () => ToastMessage | null | undefined): void {
    if (typeof result !== 'object' || result === null || this.#seen.has(result)) return;
    this.#seen.add(result);
    const message = read();
    if (message) this.show(message);
    else this.dropFailures();
  }
}

const KEY = Symbol('toasts');

export function provideToasts(): Toasts {
  return setContext(KEY, new Toasts());
}

export function getToasts(): Toasts {
  return getContext<Toasts>(KEY);
}

/**
 * Shows what a form action answered. `result` returns the page's `form`; `read` turns it into a
 * message, or null when the page shows this answer itself (a question, a secret shown once).
 */
export function resultToast(
  result: () => unknown,
  read: () => ToastMessage | null | undefined,
): void {
  const toasts = getToasts();
  // Now, so that the server's HTML has it (a form sent without JavaScript); then on each answer.
  untrack(() => toasts.take(result(), read));
  $effect(() => {
    const value = result();
    untrack(() => toasts.take(value, read));
  });
}

/**
 * Shows the result of an action that redirected here (`?created`, `?deleted`). Only a redirect or
 * a page load counts: not the Back button, nor links that keep the parameter.
 */
export function arrivalToast(read: () => ToastMessage | null | undefined): void {
  const toasts = getToasts();
  const show = () => {
    const message = read();
    if (message) toasts.show(message);
  };
  if (!toasts.live) untrack(show);
  afterNavigate(({ type }) => {
    if (type === 'goto') show();
  });
}
