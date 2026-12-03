<script lang="ts">
  // "定时发布…" in the page and post editors (docs/adr/0021): a time in the site's time zone and
  // the buttons to schedule (it saves the form first, like the other status buttons), reschedule
  // or cancel. It sits inside the editor's form, so it renders no form of its own, and it works
  // without JavaScript (a <details> element).
  import { Button, buttonVariants } from '#lib/components/ui/button/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { nextFullHour, type ScheduleView } from '#lib/schedules.ts';
  import { zonedInputValue } from '#lib/time.ts';

  let {
    schedule,
    timeZone,
    now,
    canSchedule,
    act,
    submitting,
    invalid,
    confirm,
  }: {
    schedule: ScheduleView | null;
    timeZone: string;
    /** When the page was loaded (ISO 8601), the same on the server and in the browser. */
    now: string;
    /** There is something to publish (the publish button's condition). */
    canSchedule: boolean;
    act: (name: string) => string;
    submitting: boolean;
    invalid: boolean;
    /** Question asked before scheduling, e.g. the languages the shared changes reach. */
    confirm?: string | undefined;
  } = $props();

  // svelte-ignore state_referenced_locally
  const initial = zonedInputValue(schedule ? schedule.publishAt : nextFullHour(now), timeZone);
  // svelte-ignore state_referenced_locally
  const min = zonedInputValue(new Date(Date.parse(now) + 60_000), timeZone);
</script>

<details class="relative" open={invalid}>
  <summary class="{buttonVariants({ size: 'sm', variant: 'outline' })} cursor-pointer list-none">
    {schedule ? m.schedule_open_rescheduled() : m.schedule_open()}
  </summary>
  <div
    class="bg-popover text-popover-foreground absolute end-0 top-full z-20 mt-2 grid w-80 gap-3 rounded-md border p-3 shadow-md"
  >
    <label class="grid gap-1 text-sm">
      <span class="font-medium">{m.schedule_at({ timeZone })}</span>
      <!-- Not an edit of the content: keep the editor's "unsaved changes" mark out of it. -->
      <Input
        type="datetime-local"
        name="scheduleAt"
        value={initial}
        {min}
        aria-invalid={invalid}
        oninput={(event: Event) => event.stopPropagation()}
      />
      <span class="text-muted-foreground text-xs">{m.schedule_at_hint()}</span>
    </label>
    <div class="flex flex-wrap gap-2">
      {#if canSchedule}
        <Button
          type="submit"
          size="sm"
          formaction={act('schedule')}
          data-confirm={confirm}
          disabled={submitting}
        >
          {schedule ? m.schedule_resubmit() : m.schedule_submit()}
        </Button>
      {/if}
      {#if schedule}
        <Button
          type="submit"
          size="sm"
          variant="outline"
          formaction={act('unschedule')}
          formnovalidate
          data-confirm={m.schedule_cancel_confirm()}
          disabled={submitting}
        >
          {m.schedule_cancel()}
        </Button>
      {/if}
    </div>
  </div>
</details>
