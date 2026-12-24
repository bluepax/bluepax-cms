<script lang="ts">
  // Where a GA4 panel's data stands (chapter 14; docs/adr/0059): not set up, set up and
  // waiting for its first sync, or the day the data reaches. With `empty` it stands in place
  // of the panel's content.
  import { m } from '#lib/paraglide/messages.js';
  import type { Ga4Standing } from '#lib/server/modules/insights/ga4-report.ts';
  import { formatDate } from '#lib/ui.ts';

  let {
    standing,
    empty,
    settings,
  }: {
    standing: Ga4Standing;
    /** The panel has nothing to show. */
    empty: boolean;
    /** The dashboards' settings, for those who may open them. */
    settings: string | null;
  } = $props();

  const state = $derived(
    !standing.configured
      ? 'off'
      : standing.error
        ? 'failed'
        : standing.lastSuccessAt
          ? 'ok'
          : 'waiting',
  );
</script>

{#if empty}
  <div
    class="text-muted-foreground grid gap-2 rounded-md border border-dashed px-3 py-6 text-center text-sm"
    data-ga4-empty={state}
  >
    <p>
      {#if state === 'off'}
        {m.insights_ga4_not_configured()}
      {:else if state === 'failed'}
        {m.insights_ga4_empty_failed()}
      {:else if state === 'waiting'}
        {m.insights_ga4_waiting()}
      {:else}
        {m.insights_ga4_no_data()}
      {/if}
    </p>
    {#if settings && state !== 'ok'}
      <p>
        <a href={settings} class="underline underline-offset-4">{m.insights_gsc_open_settings()}</a>
      </p>
    {/if}
  </div>
{:else}
  <p class="text-muted-foreground text-xs" data-ga4-standing={state}>
    {#if standing.dataThrough}
      {m.insights_ga4_data_through({ day: standing.dataThrough, zone: standing.timeZone })}
    {/if}
    {#if state === 'off'}
      {m.insights_ga4_stopped()}
    {:else if state === 'failed'}
      {m.insights_ga4_failed_note()}
    {:else if standing.lastSuccessAt}
      {m.insights_ga4_synced_at({ at: formatDate(standing.lastSuccessAt) })}
    {/if}
  </p>
{/if}
