// The inquiry form as HTML (docs/adr/0045). Without JavaScript the fields of a business type
// are shown and hidden by CSS alone.
import type { InquiryForm, Site } from '@bluepax/cms-client';

/** Where Cloudflare's script and its frame come from, for the Content-Security-Policy. */
export const TURNSTILE_ORIGIN = 'https://challenges.cloudflare.com';
/** On the element the widget goes into; hooks.server.ts looks for it. */
export const TURNSTILE_MARK = 'class="cf-turnstile"';

/** Name of the input that only robots fill in; it stands for nothing a browser would offer. */
export const TRAP = 'leave-empty';

const KEY = /^[a-z][a-z0-9-]*$/;

/**
 * Rules that hide the fields which are not for the chosen business type. A browser without
 * `:has()` shows them all; the server leaves out what does not belong to the chosen type.
 */
export function businessTypeRules(form: Pick<InquiryForm, 'fields'>, id: string): string {
  const types = form.fields.find((field) => field.name === 'businessType')?.options ?? [];
  if (!form.fields.some((field) => field.businessTypes.length > 0)) return '';
  const chosen = (value: string) =>
    `#${id}:has([name="businessType"] option[value="${value}"]:checked)`;
  return [
    `${chosen('')} [data-types]{display:none}`,
    ...types
      .filter((type) => KEY.test(type.key))
      .map(
        (type) => `${chosen(type.key)} [data-types]:not([data-types~="${type.key}"]){display:none}`,
      ),
  ].join('\n');
}

/** The address of the form page; `item` is `<type>/<slug>` of a catalog item. */
export function inquiryPath(
  site: Pick<Site, 'locale'>,
  about: { office?: string; item?: string } = {},
): string {
  const query = new URLSearchParams({ locale: site.locale });
  if (about.office) query.set('office', about.office);
  if (about.item) query.set('item', about.item);
  return `/inquiry?${query}`;
}
