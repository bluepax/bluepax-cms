// Tracking code from the CMS ("追踪" in the admin; `tracking` of `GET /site`). The CMS only
// stores it: this file turns it into the HTML written into app.html and the sources added to
// the Content-Security-Policy. Whoever may edit tracking in the CMS (admins only) can run
// scripts on every page of the site — that is what the feature is for.
import type { Site } from '@bluepax/cms-client';

export type Tracking = NonNullable<Site['tracking']>;

export interface TrackingOutput {
  /** Written before `</head>`. */
  head: string;
  /** Written right after `<body>`. */
  body: string;
  /** CSP sources for scripts, images, connections and frames. */
  sources: string[];
}

const GTM = 'https://www.googletagmanager.com';
const CONTAINER_ID = /^GTM-[A-Z0-9]{4,12}$/;
const EVENT_KEY = /^[a-z][a-z0-9_]*$/;
// `https://host`, `https://*.host`, with a port if any: what the CMS stores. Anything else is
// dropped rather than written into a response header.
const SOURCE = /^https:\/\/(\*\.)?[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[0-9]{1,5})?$/;

/** A fresh value for each response; scripts without it do not run. */
export function createNonce(): string {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(18))));
}

/**
 * Custom code with the response's nonce on its `<script>` tags, so the policy lets them run.
 * Tags that already carry a `nonce` attribute are left alone. This is a text replacement, not
 * an HTML parser: `<script` inside a comment or a string gets the attribute too, which does no
 * harm.
 */
export function withNonce(code: string, nonce: string): string {
  return code.replace(/<script(?=[\s/>])(?![^>]*\snonce\s*=)/gi, `<script nonce="${nonce}"`);
}

/** Google's container snippet, with the nonce on it and handed on to the script it loads. */
function containerLoader(id: string, nonce: string): string {
  return (
    `<script nonce="${nonce}">(function(w,d,s,l,i){w[l]=w[l]||[];w[l].push({'gtm.start':` +
    `new Date().getTime(),event:'gtm.js'});var f=d.getElementsByTagName(s)[0],` +
    `j=d.createElement(s),dl=l!='dataLayer'?'&l='+l:'';j.async=true;j.src=` +
    `'${GTM}/gtm.js?id='+i+dl;var n=d.querySelector('[nonce]');` +
    `n&&j.setAttribute('nonce',n.nonce||n.getAttribute('nonce'));f.parentNode.insertBefore(j,f);` +
    `})(window,document,'script','dataLayer','${id}');</script>`
  );
}

function containerFrame(id: string): string {
  return (
    `<noscript><iframe src="${GTM}/ns.html?id=${id}" height="0" width="0" ` +
    `style="display:none;visibility:hidden"></iframe></noscript>`
  );
}

/**
 * What to output for the tracking settings, or null when there is nothing to output: the
 * module is off (`tracking` is null) or it is empty. Then the page and its policy stay as they
 * are without tracking. Hosts alone change the policy but add nothing to the page.
 */
export function trackingOutput(
  tracking: Tracking | null | undefined,
  nonce: string,
): TrackingOutput | null {
  if (!tracking) return null;
  const id =
    tracking.gtmContainerId && CONTAINER_ID.test(tracking.gtmContainerId)
      ? tracking.gtmContainerId
      : null;
  const sources = [...new Set(tracking.cspDomains.filter((source) => SOURCE.test(source)))];
  if (!id && !tracking.headCode && !tracking.bodyCode) {
    return sources.length > 0 ? { head: '', body: '', sources } : null;
  }
  const events = tracking.events.filter((key) => EVENT_KEY.test(key));
  const head = [
    id ? containerLoader(id, nonce) : '',
    withNonce(tracking.headCode, nonce),
    // Conversion events (static/tracking.js): only the ones switched on in the CMS.
    events.length > 0
      ? `<script nonce="${nonce}" src="/tracking.js" data-events="${events.join(' ')}" defer></script>`
      : '',
  ];
  const body = [id ? containerFrame(id) : '', withNonce(tracking.bodyCode, nonce)];
  return {
    head: head.filter(Boolean).join('\n'),
    body: body.filter(Boolean).join('\n'),
    sources,
  };
}
