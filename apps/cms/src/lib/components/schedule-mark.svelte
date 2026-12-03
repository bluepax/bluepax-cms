<script lang="ts">
  // A clock next to a language that has a scheduled publication (docs/adr/0021): violet while it
  // waits, red when it failed or is overdue. The text is in the title and for screen readers.
  import ClockIcon from '@lucide/svelte/icons/clock';
  import { scheduleBadge, type ScheduleView } from '#lib/schedules.ts';

  let { schedule, timeZone }: { schedule: ScheduleView; timeZone: string } = $props();

  const text = $derived(scheduleBadge(schedule, timeZone));
  const trouble = $derived(schedule.status === 'failed' || schedule.overdue);
</script>

<ClockIcon
  class="size-3.5 shrink-0 {trouble
    ? 'text-red-600 dark:text-red-400'
    : 'text-violet-600 dark:text-violet-400'}"
  aria-hidden="true"
>
  <title>{text}</title>
</ClockIcon>
<span class="sr-only">{text}</span>
