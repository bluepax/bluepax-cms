// Where an inquiry came from (docs/spec/README.md chapter 11, "归因字段"; docs/adr/0045): what a
// frontend remembers of a visit until the visitor sends the form. The first visit's campaign,
// landing page and referrer stay; an ad click replaces the click IDs of an earlier one. These are
// pure functions: the frontend decides where the state is kept (a first-party cookie, for
// example), for how long, and whether the visitor has to agree first.
import type { InquiryAttribution } from './contract.ts';
import { CLICK_IDS, UTM_PARAMETERS } from './inquiry-constants.ts';
import { cutText } from './text.ts';

/** Days after which a frontend should forget an attribution, as a suggestion for the cookie. */
export const ATTRIBUTION_DAYS = 90;

// Shorter than what the CMS takes, so that the state fits a cookie (4096 bytes, name and
// attributes included) once it is URL-encoded.
const UTM_LENGTH = 100;
const CLICK_ID_LENGTH = 200;
const URL_LENGTH = 500;
const COOKIE_LENGTH = 3800;

export interface AttributionVisit {
  /** The address the visitor opened, with its query. */
  url: string | URL;
  /** The `Referer` header. */
  referrer?: string | null | undefined;
}

const clean = (value: unknown, max: number) =>
  typeof value === 'string' ? cutText(value.trim(), max).toWellFormed() : '';

function parse(value: string | URL): URL | null {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url : null;
  } catch {
    return null;
  }
}

/** The texts of `names` that are not empty, or undefined. */
function pick<K extends string>(
  names: readonly K[],
  read: (name: K) => unknown,
  max: number,
): Partial<Record<K, string>> | undefined {
  const entries = names.map((name) => [name, clean(read(name), max)] as const);
  const found = entries.filter(([, value]) => value !== '');
  return found.length > 0 ? (Object.fromEntries(found) as Partial<Record<K, string>>) : undefined;
}

/**
 * The attribution after a page view. `previous` is what earlier views left (null for a new
 * visitor). Returns `previous` itself when nothing changed, so there is nothing to store.
 *
 * - The landing page and the referrer's host are those of the first view.
 * - The UTM parameters are those of the first view that had any.
 * - The click IDs are the latest: a view with any replaces all earlier ones.
 */
export function updateAttribution(
  previous: InquiryAttribution | null,
  visit: AttributionVisit,
): InquiryAttribution | null {
  const url = parse(visit.url);
  if (!url) return previous;
  const query = url.searchParams;
  const utm = previous?.utm ?? pick(UTM_PARAMETERS, (name) => query.get(`utm_${name}`), UTM_LENGTH);
  const clicked = pick(CLICK_IDS, (name) => query.get(name), CLICK_ID_LENGTH);
  const same = JSON.stringify(clicked) === JSON.stringify(previous?.clickIds ?? undefined);
  if (previous && utm === previous.utm && (!clicked || same)) return previous;

  const first = previous ?? firstView(url, visit.referrer);
  const clickIds = clicked ?? previous?.clickIds;
  return { ...first, ...(utm && { utm }), ...(clickIds && { clickIds }) };
}

function firstView(url: URL, referrer: string | null | undefined): InquiryAttribution {
  const from = referrer ? parse(referrer) : null;
  // The whole query when it fits; the page alone is worth more than a cut one.
  const full = `${url.origin}${url.pathname}${url.search}`;
  const landingUrl = full.length <= URL_LENGTH ? full : `${url.origin}${url.pathname}`;
  return {
    landingUrl: landingUrl.length <= URL_LENGTH ? landingUrl : url.origin,
    // A page of the site itself is no source.
    ...(from && from.host !== url.host && { referrerDomain: from.hostname.slice(0, 253) }),
  };
}

/**
 * The attribution as a cookie value (URL-safe, no quotes or spaces). When it does not fit, what
 * tells least goes first: the landing page, then the ends of the campaign's texts, then the
 * campaign. The click IDs and the referrer's host stay, unless somebody made up click IDs that
 * fill the cookie by themselves.
 */
export function writeAttribution(attribution: InquiryAttribution): string {
  const { utm, clickIds, referrerDomain } = attribution;
  const campaign = (names: readonly (keyof NonNullable<typeof utm>)[], max: number) =>
    pick(names, (name) => utm?.[name], max);
  const main = ['source', 'medium', 'campaign'] as const;
  const rest = { referrerDomain, clickIds };
  const shorter: InquiryAttribution[] = [
    attribution,
    { ...rest, utm },
    { ...rest, utm: campaign(UTM_PARAMETERS, 50) },
    { ...rest, utm: campaign(UTM_PARAMETERS, 20) },
    { ...rest, utm: campaign(main, 20) },
    rest,
    { referrerDomain, utm: campaign(main, 20) },
  ];
  const encode = (value: InquiryAttribution) => encodeURIComponent(JSON.stringify(value));
  return (
    shorter.map(encode).find((text) => text.length <= COOKIE_LENGTH) ?? encode({ referrerDomain })
  );
}

/**
 * Reads what `writeAttribution` wrote, also when a cookie library has decoded it already. A
 * visitor can change a cookie: only the known fields with texts are taken, and anything else is
 * treated like a new visitor.
 */
export function readAttribution(value: string | null | undefined): InquiryAttribution | null {
  if (!value) return null;
  let stored: unknown;
  try {
    stored = JSON.parse(value.startsWith('{') ? value : decodeURIComponent(value));
  } catch {
    return null;
  }
  if (typeof stored !== 'object' || stored === null || Array.isArray(stored)) return null;
  const { utm, clickIds, landingUrl, referrerDomain } = stored as Record<string, unknown>;
  const record = (part: unknown) =>
    (typeof part === 'object' && part !== null ? part : {}) as Record<string, unknown>;
  const campaign = pick(UTM_PARAMETERS, (name) => record(utm)[name], UTM_LENGTH);
  const clicks = pick(CLICK_IDS, (name) => record(clickIds)[name], CLICK_ID_LENGTH);
  const landing = clean(landingUrl, URL_LENGTH);
  const domain = clean(referrerDomain, 253);
  return {
    ...(landing && { landingUrl: landing }),
    ...(domain && { referrerDomain: domain }),
    ...(campaign && { utm: campaign }),
    ...(clicks && { clickIds: clicks }),
  };
}
