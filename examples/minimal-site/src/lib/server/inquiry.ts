// The inquiry form on this frontend's server (chapter 11; docs/adr/0045): the browser posts to
// /inquiry, and this server passes the inquiry on to the CMS with the form key, the visitor's
// address and where the visitor came from. Server-only, like the Delivery client.
import {
  ATTRIBUTION_DAYS,
  createInquiryClient,
  inquiryMayHaveArrived,
  isCmsError,
  readAttribution,
  updateAttribution,
  writeAttribution,
  type InquiryClient,
  type InquiryForm,
  type Site,
} from '@bluepax/cms-client';
import type { Cookies } from '@sveltejs/kit';
import { BLUEPAX_CMS_URL, BLUEPAX_FORM_KEY } from '$app/env/private';

/** First-party and HttpOnly: only this server reads it, when an inquiry is sent. */
const ATTRIBUTION_COOKIE = 'bluepax_attribution';

let client: InquiryClient | undefined;

export function inquiryClient(): InquiryClient {
  if (!BLUEPAX_CMS_URL || !BLUEPAX_FORM_KEY) {
    throw new Error('Set BLUEPAX_CMS_URL and BLUEPAX_FORM_KEY (see .env.example)');
  }
  client ??= createInquiryClient({ baseUrl: BLUEPAX_CMS_URL, formKey: BLUEPAX_FORM_KEY });
  return client;
}

let warned = false;

/**
 * The site with the form only when this frontend can send one: without a form key it behaves as
 * if the inquiries module were off, so pages show no form that would fail.
 */
export function withInquiryForm(site: Site): Site {
  if (!site.inquiryForm || BLUEPAX_FORM_KEY) return site;
  if (!warned) console.warn('[cms] no inquiry form: BLUEPAX_FORM_KEY is not set');
  warned = true;
  return { ...site, inquiryForm: null };
}

/**
 * Notes the visit for a later inquiry: the first campaign, landing page and referrer, and the
 * latest ad clicks. Returns whether the cookie changed. A site that has to ask for consent
 * first calls this only once it is given.
 */
export function noteVisit(cookies: Cookies, request: Request, url: URL): boolean {
  const previous = readAttribution(cookies.get(ATTRIBUTION_COOKIE));
  const next = updateAttribution(previous, { url, referrer: request.headers.get('referer') });
  if (!next || next === previous) return false;
  cookies.set(ATTRIBUTION_COOKIE, writeAttribution(next), {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: url.protocol === 'https:',
    maxAge: ATTRIBUTION_DAYS * 24 * 60 * 60,
    // It is encoded already.
    encode: (value) => value,
  });
  return true;
}

export const visitAttribution = (cookies: Cookies) =>
  readAttribution(cookies.get(ATTRIBUTION_COOKIE));

/** What the visitor typed, by input name, to show the form again as it was. */
export function enteredValues(
  form: Pick<InquiryForm, 'fields'>,
  data: FormData,
): Record<string, string[]> {
  const names = form.fields.flatMap((field) =>
    field.type === 'dateRange' ? [`${field.name}.from`, `${field.name}.to`] : [field.name],
  );
  return Object.fromEntries(
    names.map((name) => [name, data.getAll(name).filter((v) => typeof v === 'string')]),
  );
}

/** What went wrong with the form as a whole; the texts are in i18n.ts. */
export type InquiryProblem =
  'invalid' | 'outdated' | 'unverified' | 'rate_limited' | 'unsure' | 'unavailable';

/** A failed submission: what to tell the visitor. A wrong key or address is for the log. */
export function submitProblem(cause: unknown): { status: number; problem: InquiryProblem } {
  if (!isCmsError(cause)) throw cause;
  if (cause.kind === 'rate_limited') return { status: 429, problem: 'rate_limited' };
  const unsure = inquiryMayHaveArrived(cause);
  const what = unsure ? 'not confirmed' : 'not sent';
  console.error(`[cms] inquiry ${what}: ${cause.kind} ${cause.code} (${cause.message})`);
  // "Not sent" only when that is certain. Otherwise the visitor is asked to send it once more:
  // with the same `submissionId` the CMS keeps one of it.
  return unsure ? { status: 504, problem: 'unsure' } : { status: 503, problem: 'unavailable' };
}
