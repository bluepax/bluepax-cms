// The state of a `datetime-local` input that is read in the account's time zone. The zone can
// change under an open form (the browser reports it, or the laptop travels): the input then moves
// to the new zone and keeps the instant, typed or not (docs/adr/0084).
import { untrack } from 'svelte';
import { parseZonedInput, zonedInputValue } from './time.ts';

export class ZonedField {
  /** The input's value, `YYYY-MM-DDTHH:MM`. */
  local = $state('');
  /** The zone `local` is read in; a form sends it along. */
  zone = $state('UTC');

  constructor(initial: Date | string | null | undefined, timeZone: () => string) {
    this.zone = timeZone();
    this.local = zonedInputValue(initial, this.zone);
    $effect(() => {
      const zone = timeZone();
      untrack(() => {
        if (zone === this.zone) return;
        this.local = zonedInputValue(this.instant, zone);
        this.zone = zone;
      });
    });
  }

  get instant(): Date | null {
    return parseZonedInput(this.local, this.zone);
  }
}
