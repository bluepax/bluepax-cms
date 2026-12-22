// The inquiry form as HTML (docs/adr/0045). Without JavaScript the fields of a business type
// are shown and hidden by CSS alone.
import type { InquiryForm, Site } from '@bluepax/cms-client';

/** Where Cloudflare's script and its frame come from, for the Content-Security-Policy. */
export const TURNSTILE_ORIGIN = 'https://challenges.cloudflare.com';
/** On the element the widget goes into; hooks.server.ts looks for it. */
export const TURNSTILE_MARK = 'class="cf-turnstile"';

/**
 * The languages Turnstile's widget speaks (developers.cloudflare.com/turnstile/reference/
 * supported-languages): full codes, and the two-letter codes it also takes.
 */
const TURNSTILE_FULL = new Set(
  (
    'ar-eg bg-bg zh-cn zh-tw hr-hr cs-cz da-dk nl-nl en-us fa-ir fi-fi fr-fr de-de el-gr he-il ' +
    'hi-in hu-hu id-id it-it ja-jp tlh ko-kr lt-lt ms-my nb-no pl-pl pt-br ro-ro ru-ru sr-ba ' +
    'sk-sk sl-si es-es sw-ke sv-se tl-ph th-th tr-tr uk-ua vi-vn'
  ).split(' '),
);
const TURNSTILE_SHORT = new Set(
  (
    'ar bg zh hr cs da nl en fa fi fr de el he hi hu id it ja ko lt ms nb pl pt ro ru sr sk sl ' +
    'es sw sv tl th tr uk vi'
  ).split(' '),
);

/**
 * `data-language` of the Turnstile widget for a page in `locale`, so the widget speaks the
 * page's language and not the browser's. Turnstile shows English for a code it does not know;
 * for a language it does not speak at all, `auto` (the visitor's browser language) is the
 * better guess.
 */
export function turnstileLanguage(locale: string): string {
  const code = locale.toLowerCase();
  if (TURNSTILE_FULL.has(code)) return code;
  const [language = '', ...rest] = code.split('-');
  if (language === 'zh') {
    // Traditional script or a region that writes it; everything else reads Simplified.
    return rest.some((part) => ['hant', 'tw', 'hk', 'mo'].includes(part)) ? 'zh-tw' : 'zh-cn';
  }
  // Norwegian: Turnstile has Bokmål only.
  if (language === 'no' || language === 'nn') return 'nb';
  return TURNSTILE_SHORT.has(language) ? language : 'auto';
}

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
