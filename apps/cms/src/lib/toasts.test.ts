import type { ComponentProps } from 'svelte';
import { render } from 'svelte/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { m } from '#lib/paraglide/messages.js';

// On the server neither runs; the pages register them while they initialise.
vi.mock('$app/navigation', () => ({ afterNavigate: vi.fn(), onNavigate: vi.fn() }));

const { Toasts, TOAST_LIMIT } = await import('./toasts.svelte.ts');
const { default: Harness } = await import('./components/toasts/test-page.svelte');

const texts = (toasts: InstanceType<typeof Toasts>) => toasts.items.map((t) => t.lines.join(' '));

describe('Toasts', () => {
  let toasts: InstanceType<typeof Toasts>;
  beforeEach(() => (toasts = new Toasts()));
  const saved = (text: string) => toasts.show({ error: false, text });
  const failed = (text: string) => toasts.show({ error: true, text });

  it('stacks successes, newest first, up to the limit', () => {
    for (const text of ['one', 'two', 'three', 'four']) saved(text);
    expect(TOAST_LIMIT).toBe(3);
    expect(texts(toasts)).toEqual(['four', 'three', 'two']);
  });

  it('ends a failure with the next result, so that a failure is always the newest', () => {
    saved('one');
    failed('no');
    expect(texts(toasts)).toEqual(['no', 'one']);
    failed('still no');
    expect(texts(toasts)).toEqual(['still no', 'one']);
    saved('two');
    expect(texts(toasts)).toEqual(['two', 'one']);
  });

  it('closes one message and leaves the others', () => {
    saved('one');
    saved('two');
    toasts.dismiss(toasts.items[0]!.id);
    expect(texts(toasts)).toEqual(['one']);
  });

  it('drops only failures when the page is left', () => {
    saved('one');
    failed('no');
    toasts.dropFailures();
    expect(texts(toasts)).toEqual(['one']);
  });

  it('shows an action result once, and equal results of two actions twice', () => {
    const read = () => ({ error: false, text: 'Saved.' });
    const first = { saved: 'site' };
    toasts.take(first, read);
    toasts.take(first, read);
    expect(toasts.items).toHaveLength(1);
    toasts.take({ saved: 'site' }, read);
    expect(toasts.items).toHaveLength(2);
    toasts.take(null, read);
    toasts.take(undefined, read);
    expect(toasts.items).toHaveLength(2);
  });

  it('an answer the page shows itself still ends the failure before it, and stays quiet later', () => {
    failed('no');
    const question = { failed: 'update', error: 'confirm_required' };
    toasts.take(question, () => null);
    expect(toasts.items).toHaveLength(0);
    toasts.take(question, () => ({ error: true, text: 'late' }));
    expect(toasts.items).toHaveLength(0);
  });
});

describe('what the server renders, for forms sent without JavaScript', () => {
  const page = (props: ComponentProps<typeof Harness>) => render(Harness, { props }).body;
  /** What each live region holds. */
  const regions = (body: string) => {
    const [, rest = ''] = body.split('role="alert"');
    const [alert = '', status = ''] = rest.split('role="status"');
    return { alert, status };
  };

  it('has both live regions before anything happened', () => {
    const body = page({ form: null });
    expect(body).toContain('role="alert"');
    expect(body).toContain('role="status"');
    expect(body).toContain(`aria-label="${m.toasts_label()}"`);
    expect(body).not.toContain('data-testid="toast"');
  });

  it('announces a success politely and a failure at once, each with a close button', () => {
    const saved = regions(page({ form: { saved: 'site' } }));
    expect(saved.status).toContain(m.saved());
    expect(saved.status).toContain(`aria-label="${m.toast_close()}"`);
    expect(saved.alert).not.toContain('data-testid="toast"');
    const failed = regions(page({ form: { failed: 'site', invalid: ['name'] } }));
    expect(failed.alert).toContain(m.settings_invalid());
    expect(failed.status).not.toContain('data-testid="toast"');
  });

  it('names codes, reasons and saved forms with the texts of the page', () => {
    const props = {
      texts: { clear: 'Cleared.' },
      errorText: (code: string) => `code ${code}`,
      reasonText: (reason: string, details: Record<string, unknown>) =>
        `${reason} ${String(details.count)}`,
    };
    expect(page({ ...props, form: { saved: 'clear' } })).toContain('Cleared.');
    expect(page({ ...props, form: { failed: 'x', error: 'taken' } })).toContain('code taken');
    expect(
      page({ ...props, form: { failed: 'x', reason: 'in_use', details: { count: 2 } } }),
    ).toContain('in_use 2');
  });

  it('shows the result of a redirect, but not next to a newer one', () => {
    const props = { arrived: 'create', texts: { create: 'Created.' } };
    expect(page({ ...props, form: null })).toContain('Created.');
    const later = page({ ...props, form: { saved: 'update' } });
    expect(later).toContain(m.saved());
    expect(later).not.toContain('Created.');
  });

  it('keeps quiet about an answer the page shows itself, and leads to details', () => {
    const form = { failed: 'routes', reason: 'confirm_required' };
    expect(page({ form, silent: true })).not.toContain('data-testid="toast"');
    expect(page({ form, details: true })).toContain(m.toast_details());
    expect(page({ form })).not.toContain(m.toast_details());
  });
});
