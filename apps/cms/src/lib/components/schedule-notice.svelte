<script lang="ts">
  // What the page and post editors say about a language's scheduled publication (docs/adr/0021):
  // when it goes live and that later saves go with it, that it is overdue, or why it did not run.
  import * as Alert from '#lib/components/ui/alert/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { scheduleErrorText, scheduleTime, type ScheduleDetails } from '#lib/schedules.ts';

  let {
    schedule,
    timeZone,
    errorText,
  }: {
    schedule: ScheduleDetails;
    timeZone: string;
    /** The module's text for one of its error codes (pages_error_* / posts_error_*). */
    errorText: (code: string, details: Record<string, unknown>) => string;
  } = $props();

  const time = $derived(scheduleTime(schedule.publishAt, timeZone));
  const fields = $derived(
    Array.isArray(schedule.errorDetails?.fields) ? (schedule.errorDetails.fields as string[]) : [],
  );
</script>

{#if schedule.status === 'failed'}
  <Alert.Root variant="destructive" role="alert">
    <Alert.Title>{m.schedule_failed_title({ time, timeZone })}</Alert.Title>
    <Alert.Description>
      <p>{scheduleErrorText(schedule, errorText)}</p>
      {#if fields.length > 0}
        <p class="font-mono text-xs">{m.schedule_failed_fields({ fields: fields.join(', ') })}</p>
      {/if}
      <p>{m.schedule_failed_hint()}</p>
    </Alert.Description>
  </Alert.Root>
{:else}
  <div
    class="rounded-md border border-violet-300 bg-violet-50 p-3 text-sm text-violet-950 dark:border-violet-800 dark:bg-violet-950 dark:text-violet-100"
    role="status"
  >
    <p class="font-medium">
      {m.schedule_info({ time, timeZone, name: schedule.scheduledBy ?? '—' })}
    </p>
    <p class="text-xs">{m.schedule_info_hint()}</p>
    {#if schedule.overdue}
      <p class="mt-1 text-xs font-medium text-red-700 dark:text-red-300">
        {m.schedule_overdue()}
      </p>
    {/if}
  </div>
{/if}
