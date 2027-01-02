<script lang="ts">
  // "定时发布…" in the page and post editors (docs/adr/0021): a time in the account's time zone and
  // the buttons to schedule (it saves the form first, like the other status buttons), reschedule
  // or cancel. It sits inside the editor's form, so it renders no form of its own, and it works
  // without JavaScript (a <details> element).
  import { Button, buttonVariants } from '#lib/components/ui/button/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { nextFullHour, type ScheduleView } from '#lib/schedules.ts';
  import { zonedInputValue } from '#lib/time.ts';
  import { ZonedField } from '#lib/zoned-field.svelte.ts';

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
  const at = new ZonedField(schedule ? schedule.publishAt : nextFullHour(now), () => timeZone);
  // svelte-ignore state_referenced_locally
  const earliest = new Date(Date.parse(now) + 60_000);
  // In the hour that comes twice, a later instant can show an earlier time than `earliest` does:
  // the browser must not refuse what the input was filled with.
  const min = $derived.by(() => {
    const first = zonedInputValue(earliest, at.zone);
    const shown = zonedInputValue(at.shown, at.zone);
    return Date.parse(at.shown) >= earliest.getTime() && shown < first ? shown : first;
  });
</script>

<details class="relative" open={invalid}>
  <summary class="{buttonVariants({ size: 'sm', variant: 'outline' })} cursor-pointer list-none">
    {schedule ? m.schedule_open_rescheduled() : m.schedule_open()}
  </summary>
  <div
    class="bg-popover text-popover-foreground absolute end-0 top-full z-20 mt-2 grid w-80 gap-3 rounded-md border p-3 shadow-md"
  >
    <label class="grid gap-1 text-sm">
      <span class="font-medium">{m.schedule_at({ timeZone: at.zone })}</span>
      <!-- Not an edit of the content: keep the editor's "unsaved changes" mark out of it. -->
      <Input
        type="datetime-local"
        name="scheduleAt"
        bind:value={at.local}
        {min}
        aria-invalid={invalid}
        oninput={(event: Event) => event.stopPropagation()}
      />
      <input type="hidden" name="scheduleZone" value={at.zone} />
      <input type="hidden" name="scheduleShown" value={at.shown} />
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
