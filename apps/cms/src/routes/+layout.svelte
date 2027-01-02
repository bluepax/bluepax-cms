<script lang="ts">
  import './layout.css';
  import { onNavigate } from '$app/navigation';
  import { page } from '$app/state';
  import { trackVisits } from '#lib/back.ts';
  import { reportTimeZone } from '#lib/report-time-zone.ts';
  import type { LayoutProps } from './$types';

  let { children }: LayoutProps = $props();

  // For the links back at the top of pages of the admin (docs/adr/0087).
  trackVisits();

  // app.html reports the time zone when a page is opened. While it stays open the device may move
  // to another zone: the next link is then opened as a whole page, so that all of it is in the new
  // one. Fetching the data again after the page is shown would empty fields already filled in.
  onNavigate(({ type, to }) => {
    if (type !== 'link' || !to || !page.data.timeZoneAuto || !reportTimeZone()) return;
    location.href = to.url.href;
    return new Promise<void>(() => undefined);
  });
</script>

<svelte:head>
  <title>BluePax CMS</title>
</svelte:head>

{@render children()}
