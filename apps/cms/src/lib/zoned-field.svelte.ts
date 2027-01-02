// The state of a `datetime-local` input that is read in the account's time zone. The zone can
// change under an open form (the browser reports it, or the laptop travels): the input then moves
// to the new zone and keeps the instant, typed or not (docs/adr/0084). While the input shows what
// it was filled with, its instant is exactly that one, also in the hour that comes twice when
// daylight saving ends (docs/adr/0090).
import { untrack } from 'svelte';
import { readZonedInput, zonedInputValue } from './time.ts';

export class ZonedField {
  /** The input's value, `YYYY-MM-DDTHH:MM`. */
  local = $state('');
  /** The zone `local` is read in; a form sends it along. */
  zone = $state('UTC');
  /** The instant `local` was filled with (ISO 8601), empty for none; a form sends it along. */
  shown = $state('');

  constructor(initial: Date | string | null | undefined, timeZone: () => string) {
    this.#fill(initial, timeZone());
    $effect(() => {
      const zone = timeZone();
      untrack(() => {
        if (zone === this.zone) return;
        this.#fill(this.instant, zone);
      });
    });
  }

  #fill(value: Date | string | null | undefined, zone: string) {
    this.zone = zone;
    this.local = zonedInputValue(value, zone);
    this.shown = value instanceof Date ? value.toISOString() : (value ?? '');
  }

  get instant(): Date | null {
    return readZonedInput(this.local, this.zone, this.shown);
  }
}
