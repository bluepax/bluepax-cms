import type { beforeNavigate } from '$app/navigation';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type BeforeNavigate = Parameters<Parameters<typeof beforeNavigate>[0]>[0];
let leave: (navigation: BeforeNavigate) => void = () => {};
const goto = vi.fn();
vi.mock('$app/navigation', () => ({
  afterNavigate: vi.fn(),
  beforeNavigate: (callback: typeof leave) => (leave = callback),
  goto,
}));

const { answer, ask, confirmation, confirmSubmit, guardUnsaved } =
  await import('./confirm.svelte.ts');

const question = { text: 'Delete it?', action: 'Delete', danger: true };
const settled = () => new Promise((resolve) => setTimeout(resolve));

/** A submit button in a form, as far as `confirmSubmit` looks at them. */
function submitButton(options: { valid?: boolean; variant?: string } = {}) {
  const form = { noValidate: false, reportValidity: () => options.valid ?? true, sent: 0 };
  const button = {
    form: { ...form, requestSubmit: vi.fn() },
    formNoValidate: false,
    dataset: { variant: options.variant ?? 'outline' },
    isConnected: true,
    disabled: false,
    textContent: ' Take offline ',
    getAttribute: () => null as string | null,
  };
  const event = { currentTarget: button, preventDefault: vi.fn() };
  return { button, event, send: () => confirmSubmit(event as unknown as Event, 'Sure?') };
}

beforeEach(() => {
  answer(false);
  goto.mockClear();
});

describe('ask', () => {
  it('shows the question until it is answered', async () => {
    const reply = ask(question);
    expect(confirmation.question).toEqual(question);
    answer(true);
    expect(confirmation.question).toBeNull();
    expect(await reply).toBe(true);
  });

  it('answers an older question with no when a new one comes', async () => {
    const first = ask(question);
    const second = ask({ ...question, text: 'And this?' });
    expect(await first).toBe(false);
    expect(confirmation.question?.text).toBe('And this?');
    answer(true);
    expect(await second).toBe(true);
  });
});

describe('confirmSubmit', () => {
  it('sends the form with the button that was clicked, and only after a yes', async () => {
    const { button, event, send } = submitButton();
    send();
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(confirmation.question).toEqual({ text: 'Sure?', action: 'Take offline', danger: false });
    answer(false);
    await settled();
    expect(button.form.requestSubmit).not.toHaveBeenCalled();
    send();
    answer(true);
    await settled();
    expect(button.form.requestSubmit).toHaveBeenCalledExactlyOnceWith(button);
  });

  it('marks what a red button does as dangerous', () => {
    submitButton({ variant: 'destructive' }).send();
    expect(confirmation.question?.danger).toBe(true);
  });

  it('asks nothing while a field is wrong', () => {
    const { event, send } = submitButton({ valid: false });
    send();
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(confirmation.question).toBeNull();
  });

  it('sends nothing when the button is gone by the time of the answer', async () => {
    const { button, send } = submitButton();
    send();
    button.isConnected = false;
    answer(true);
    await settled();
    expect(button.form.requestSubmit).not.toHaveBeenCalled();
  });
});

describe('guardUnsaved', () => {
  const link = () => {
    const cancel = vi.fn();
    const to = { url: new URL('https://cms.example.com/posts') };
    leave({ type: 'link', to, willUnload: false, cancel } as unknown as BeforeNavigate);
    return cancel;
  };

  it('lets the page go when everything is saved', () => {
    guardUnsaved(() => false);
    expect(link()).not.toHaveBeenCalled();
    expect(confirmation.question).toBeNull();
  });

  it('holds the page, and goes on after a yes without asking again', async () => {
    guardUnsaved(() => true);
    expect(link()).toHaveBeenCalledOnce();
    answer(false);
    await settled();
    expect(goto).not.toHaveBeenCalled();
    link();
    answer(true);
    await settled();
    expect(goto).toHaveBeenCalledOnce();
    expect(link()).not.toHaveBeenCalled();
  });

  it('leaves the closing of the tab to the browser', () => {
    guardUnsaved(() => true);
    const cancel = vi.fn();
    leave({ type: 'leave', to: null, willUnload: true, cancel } as unknown as BeforeNavigate);
    expect(cancel).toHaveBeenCalledOnce();
    expect(confirmation.question).toBeNull();
  });
});
