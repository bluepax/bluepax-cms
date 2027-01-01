// SvelteKit's `enhance` cancels the native submit itself and sends the form, whatever other
// submit listeners did: a `confirm()` in a form's `onsubmit` does not stop it, so Cancel would
// still delete or rotate. Ask on the submit button (`onclick` + `event.preventDefault()`) or in the
// SubmitFunction (`cancel()`) instead. Without JavaScript neither runs and the form posts as is.
// The question itself is the admin's own (lib/confirm.svelte.ts), never the browser's.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const src = fileURLToPath(new URL('..', import.meta.url));

/** The opening tags of a Svelte file that start so, read up to the `>` outside braces and quotes. */
function openTags(source: string, opening: string): string[] {
  const tags: string[] = [];
  let from = 0;
  for (;;) {
    const start = source.indexOf(opening, from);
    if (start < 0) return tags;
    from = start + opening.length;
    const after = source[from];
    if (after !== undefined && after !== '>' && after !== '/' && after.trim() !== '') continue;
    let depth = 0;
    let quote: string | null = null;
    let end = from;
    for (; end < source.length; end++) {
      const char = source[end];
      if (quote) {
        if (char === quote) quote = null;
      } else if (char === '"' || char === "'" || char === '`') {
        quote = char;
      } else if (char === '{') {
        depth++;
      } else if (char === '}') {
        depth--;
      } else if (char === '>' && depth === 0) {
        break;
      }
    }
    tags.push(source.slice(start, end + 1));
    from = end + 1;
  }
}

const formTags = (source: string) => openTags(source, '<form');

const svelteFiles = () =>
  readdirSync(src, { recursive: true, encoding: 'utf8' }).filter(
    (file) => file.endsWith('.svelte') && !file.includes('paraglide'),
  );

// The attachment, and the older action in case one comes back.
const enhanced = (tag: string) => tag.includes('{@attach enhance(') || tag.includes('use:enhance');
const submitListener = (tag: string) => tag.includes('onsubmit') || tag.includes('on:submit');

describe('admin forms', () => {
  it('reads form tags with arrow functions and strings in their attributes', () => {
    const tags = formTags(
      [
        '<formatted-text>not a form</formatted-text>',
        '<form method="POST" action="?/a" {@attach enhance()} onsubmit={(e) => { if (!confirm(\'>\')) e.preventDefault(); }}>',
        '<form\n  method="POST"\n  action={`?/${name}&x=>`}\n  {@attach enhance(({ cancel }) => { if (!confirm(\'>\')) cancel(); })}\n>',
        '<form method="POST" use:enhance={submit} onsubmit={ask}>',
        '<form class="grid" onsubmit={upload}>',
      ].join('\n'),
    );
    expect(tags).toHaveLength(4);
    expect(tags.map((tag) => enhanced(tag) && submitListener(tag))).toEqual([
      true,
      false,
      true,
      false,
    ]);
    expect(tags[1]).toContain('cancel(); })}');
  });

  it('never put a submit listener next to enhance', () => {
    const files = svelteFiles();
    const forms = files.flatMap((file) =>
      formTags(readFileSync(join(src, file), 'utf8')).map((tag) => ({ file, tag })),
    );
    // The scan sees the admin's forms (a wrong folder would pass with nothing to check).
    expect(forms.filter(({ tag }) => enhanced(tag)).length).toBeGreaterThan(50);
    const listening = forms.filter(({ tag }) => enhanced(tag) && submitListener(tag));
    expect(listening.map(({ file, tag }) => `${file}: ${tag}`)).toEqual([]);
  });

  it("ask with the admin's own dialog, not the one of the browser", () => {
    const native = /(?<![.\w])(?:window\.)?(?:confirm|alert|prompt)\(/;
    expect(native.test('if (!confirm(text)) return;')).toBe(true);
    expect(native.test('{m.settings_routes_confirm()}')).toBe(false);
    const files = svelteFiles();
    expect(files.filter((file) => native.test(readFileSync(join(src, file), 'utf8')))).toEqual([]);
  });

  // A browser leaves disabled inputs out of the form. The ticks of the robots form were disabled
  // while indexing was off, so saving then cleared the crawlers turned away.
  it('send a group of inputs whatever the other inputs say', () => {
    const disabled = svelteFiles().filter((file) =>
      openTags(readFileSync(join(src, file), 'utf8'), '<fieldset').some((tag) =>
        /\sdisabled\b/.test(tag),
      ),
    );
    // Locked as a whole, its submit buttons too: nothing of it can be saved then.
    expect(disabled).toEqual(['routes/(app)/ai/writing/[id]/brief-form.svelte']);
  });
});

// A filter above a list changes what the list shows, not where the reader is. SvelteKit 3 replaced
// `data-sveltekit-noscroll` and `-keepfocus` by `data-sveltekit-reset="false"` and ignores the old
// ones without a word in production.
describe('filters of the admin', () => {
  it('have none of the attributes SvelteKit no longer reads', () => {
    const replaced = /data-sveltekit-(?:noscroll|keepfocus)/;
    expect(
      svelteFiles().filter((file) => replaced.test(readFileSync(join(src, file), 'utf8'))),
    ).toEqual([]);
  });

  it('keep the page where it is scrolled to', () => {
    const groups = svelteFiles().flatMap((file) => {
      const source = readFileSync(join(src, file), 'utf8');
      return [...openTags(source, '<nav'), ...openTags(source, '<div')]
        .filter((tag) => /class="[^"]*\bsegments\b/.test(tag))
        .map((tag) => ({ file, tag }));
    });
    expect(groups.length).toBeGreaterThanOrEqual(5);
    expect(groups.filter(({ tag }) => !tag.includes('data-sveltekit-reset="false"'))).toEqual([]);
  });
});
