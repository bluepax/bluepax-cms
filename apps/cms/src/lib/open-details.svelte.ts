// Lists folded away in a `<details>` that lead to pages with a link back (docs/adr/0087).
import { snapshot } from '$app/navigation';
import { tick } from 'svelte';

/**
 * Which of them are open, for `bind:open`: still the same ones after going back to the page. The
 * router restores the place while they are closed, when the page may be too short for it, so the
 * place is restored once more. Call it while the component is set up; `id` is unique on the page.
 */
export function rememberOpen(id: string): Record<string, boolean | undefined> {
  const open = $state<Record<string, boolean | undefined>>({});
  snapshot<{ open: string[]; y: number }>({
    id,
    capture: () => ({ open: Object.keys(open).filter((key) => open[key]), y: window.scrollY }),
    restore: (saved) => {
      if (saved.open.every((key) => open[key])) return;
      for (const key of saved.open) open[key] = true;
      void tick().then(() => window.scrollTo(window.scrollX, saved.y));
    },
  });
  return open;
}
