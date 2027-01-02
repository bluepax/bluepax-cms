<script lang="ts">
  // "← name" above the title of a page (docs/adr/0087): back to where the page was opened from,
  // or to the list it belongs to. The server and a browser without JavaScript show the latter.
  import { afterNavigate } from '$app/navigation';
  import { backName, backTarget, goBack, type BackTarget } from '#lib/back.ts';

  interface Props {
    /** The list the page belongs to, when nothing is known about where one came from. */
    href: string;
    label: string;
    class?: string;
  }
  let { href, label, class: className }: Props = $props();

  let target = $state.raw<BackTarget | null>(null);
  afterNavigate(() => {
    target = backTarget();
  });
</script>

<div class={['flex text-sm', className]}>
  <a
    href={target?.href ?? href}
    class="text-muted-foreground flex max-w-full min-w-0 gap-1 hover:underline"
    onclick={(event) => goBack(event, href)}
    data-testid="back-link"
  >
    <span aria-hidden="true">←</span>
    <bdi class="max-w-96 truncate">{target ? backName(target) : label}</bdi>
  </a>
</div>
