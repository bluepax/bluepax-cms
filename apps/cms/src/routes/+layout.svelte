<script lang="ts">
  import './layout.css';
  import { afterNavigate, invalidateAll } from '$app/navigation';
  import { page } from '$app/state';
  import { reportTimeZone } from '#lib/report-time-zone.ts';
  import type { LayoutProps } from './$types';

  let { children }: LayoutProps = $props();

  // On every page, the login included: the first page after it is then in the right time zone
  // already. Only an account on automatic has anything to show again.
  afterNavigate(() => {
    if (reportTimeZone() && page.data.timeZoneAuto) void invalidateAll();
  });
</script>

<svelte:head>
  <title>BluePax CMS</title>
</svelte:head>

{@render children()}
