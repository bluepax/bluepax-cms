// The admin's own "are you sure" (chapter 5, "界面样式"; docs/adr/0070) in place of the browser's.
// A submit button asks with `data-confirm="…"`; code asks with `confirmSubmit` or `ask`. The
// dialog itself is in components/confirm-dialog.svelte, once, in the admin layout.
//
// Without JavaScript nobody asks and the form posts as is, as it always did.
import { afterNavigate, beforeNavigate, goto } from '$app/navigation';
import { m } from '#lib/paraglide/messages.js';

export interface Question {
  /** What will happen, as a question. */
  text: string;
  /** The word on the button that goes ahead: what the button that was clicked says. */
  action: string;
  /** It destroys something: the button is red. */
  danger: boolean;
}

/** The open question. Only event handlers in the browser write it, never the server. */
export const confirmation = $state<{ question: Question | null }>({ question: null });

let settle: ((yes: boolean) => void) | null = null;

/** Asks, and says whether the person went ahead. A question still open is answered with no. */
export function ask(question: Question): Promise<boolean> {
  settle?.(false);
  confirmation.question = question;
  return new Promise((resolve) => (settle = resolve));
}

export function answer(yes: boolean): void {
  settle?.(yes);
  settle = null;
  confirmation.question = null;
}

function hold(event: Event, button: HTMLButtonElement, text: string): void {
  event.preventDefault();
  const form = button.form;
  if (!form) return;
  // What the browser would complain about anyway comes before the question.
  if (!form.noValidate && !button.formNoValidate && !form.reportValidity()) return;
  void ask({
    text,
    action: button.getAttribute('aria-label') ?? button.textContent.trim(),
    danger: button.dataset.variant === 'destructive',
  }).then((yes) => {
    // The page may have moved on while the question was open.
    if (yes && button.isConnected && !button.disabled) form.requestSubmit(button);
  });
}

/** In a submit button's `onclick`: holds the form back until the question is answered. */
export function confirmSubmit(event: Event, text: string): void {
  hold(event, event.currentTarget as HTMLButtonElement, text);
}

/** For the whole admin, on the window: submit buttons with `data-confirm` ask first. */
export function confirmMarked(event: MouseEvent): void {
  if (event.defaultPrevented || !(event.target instanceof Element)) return;
  const button = event.target.closest<HTMLButtonElement>('button[data-confirm]');
  if (button?.dataset.confirm && !button.disabled) hold(event, button, button.dataset.confirm);
}

/**
 * Asks before leaving a page with unsaved changes. Call it while the component is set up. When
 * the whole browser tab closes, only the browser itself may ask.
 */
export function guardUnsaved(unsaved: () => boolean): void {
  let leaving = false;
  afterNavigate(() => (leaving = false));
  beforeNavigate((navigation) => {
    if (leaving || !unsaved()) return;
    navigation.cancel();
    if (navigation.type === 'leave') return;
    const url = navigation.to?.url;
    const steps = navigation.type === 'popstate' ? navigation.delta : undefined;
    const outside = navigation.willUnload;
    void ask({ text: m.pages_unsaved(), action: m.leave_page(), danger: false }).then((yes) => {
      if (!yes) return;
      leaving = true;
      if (steps) history.go(steps);
      else if (url && outside) location.assign(url.href);
      else if (url) void goto(url);
    });
  });
}
