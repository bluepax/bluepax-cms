// Client-side helpers of the regions pages (docs/adr/0036).
import { m } from '#lib/paraglide/messages.js';

/** The text in the primary language, else in any language, else a dash. */
export function localizedName(values: Record<string, string>, primary: string): string {
  return values[primary] ?? Object.values(values)[0] ?? '—';
}

/**
 * Why a regions service refused, for the notice of a form: a region that still has offices, a
 * region or legal entity that a service network block names, relation types in use, a limit.
 */
export function regionsReason(
  reason: string,
  details: Record<string, unknown>,
): string | undefined {
  const list = (value: unknown) => (Array.isArray(value) ? value.join(m.list_separator()) : '');
  switch (reason) {
    case 'has_offices':
      return m.regions_error_has_offices({ count: Number(details.offices ?? 0) });
    case 'in_blocks':
      return m.regions_error_in_blocks({ pages: list(details.pages) });
    case 'in_routing':
      return m.regions_error_in_routing();
    case 'in_use':
      return m.regions_error_in_use({ keys: list(details.keys) });
    case 'too_many':
      return m.regions_error_too_many({ max: Number(details.max ?? 0) });
    default:
      return undefined;
  }
}
