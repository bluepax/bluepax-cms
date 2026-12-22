import {
  isCmsError,
  readInquiryValues,
  validateInquiry,
  type CmsClient,
  type InquiryFieldError,
} from '@bluepax/cms-client';
import { error, fail, redirect } from '@sveltejs/kit';
import { TRAP } from '#lib/inquiry.ts';
import { isLocalPath } from '#lib/links.ts';
import { cms, visitorAddress } from '#lib/server/cms.ts';
import { directionOf, fromCms, siteFor } from '#lib/server/content.ts';
import {
  enteredValues,
  inquiryClient,
  submitProblem,
  visitAttribution,
  withInquiryForm,
  type InquiryProblem,
} from '#lib/server/inquiry.ts';
import type { Actions, PageServerLoad } from './$types';

// The inquiry form: `/inquiry?locale=…`, with `&office=<id>` from "contact this office" and
// `&item=<type>/<slug>` from a catalog item (docs/adr/0045). One path segment that no route
// template uses, like /search. Every form of the site posts here, so errors are shown here too;
// hooks.server.ts answers it with `Cache-Control: private, no-store` and `noindex`.
export const load: PageServerLoad = async ({ url, fetch, locals, request }) => {
  const client = cms(fetch);
  const site = withInquiryForm(
    await fromCms(siteFor(client, url.searchParams.get('locale') || undefined), locals),
  );
  locals.contentLanguage = { lang: site.locale, dir: directionOf(site, site.locale) };
  // The module is off, or this frontend has no form key.
  if (!site.inquiryForm) error(404, 'Not found', { code: 'not_found' });
  const office = url.searchParams.get('office');
  const alternates = Object.fromEntries(
    site.languages.content.map((language) => [
      language.code,
      `/inquiry?${new URLSearchParams({ locale: language.code, ...(office && { office }) })}`,
    ]),
  );
  const sent = url.searchParams.get('sent');
  const [about, contact] = sent
    ? [null, null]
    : await fromCms(
        Promise.all([
          itemOf(client, url.searchParams.get('item'), site.locale),
          officeOf(client, office, site.locale),
        ]),
        locals,
      );
  return { site, alternates, sent, source: sourceOf(request, url), item: about, office: contact };
};

/** The page of this site whose link led here; the form page itself when it was opened directly. */
function sourceOf(request: Request, url: URL): string {
  const referrer = URL.parse(request.headers.get('referer') ?? '');
  return referrer?.origin === url.origin ? referrer.pathname : url.pathname;
}

/** The item the visitor came from; one that is gone leaves a form about nothing in particular. */
async function itemOf(client: CmsClient, param: string | null, locale: string) {
  const [type, slug] = (param ?? '').split('/');
  if (!type || !slug) return null;
  try {
    const item = await client.getCatalogItem(type, slug, { locale });
    return {
      id: item.id,
      label: [item.model, item.name].filter(Boolean).join(' · '),
      businessType: item.defaultBusinessType,
    };
  } catch (cause) {
    if (isCmsError(cause) && (cause.kind === 'not_found' || cause.kind === 'gone')) return null;
    throw cause;
  }
}

async function officeOf(client: CmsClient, id: string | null, locale: string) {
  if (!id) return null;
  try {
    const { regions } = await client.listRegions({ locale });
    const office = regions.flatMap((region) => region.offices).find((entry) => entry.id === id);
    return office ? { id: office.id, name: office.name } : null;
  } catch (cause) {
    if (isCmsError(cause) && cause.kind === 'not_found') return null;
    throw cause;
  }
}

export const actions: Actions = {
  default: async ({ request, url, fetch, locals, cookies, getClientAddress }) => {
    const data = await request.formData();
    const text = (name: string) => {
      const value = data.get(name);
      return typeof value === 'string' ? value : '';
    };
    const site = withInquiryForm(
      await fromCms(siteFor(cms(fetch), text('locale') || undefined), locals),
    );
    const form = site.inquiryForm;
    if (!form) error(404, 'Not found', { code: 'not_found' });

    const source = isLocalPath(text('source')) ? text('source') : '/inquiry';
    const [itemId, officeId, honeypot] = [text('itemId'), text('officeId'), text(TRAP)];
    const again = (status: number, problem: InquiryProblem, errors: InquiryFieldError[] = []) =>
      fail(status, {
        problem,
        errors,
        values: enteredValues(form, data),
        source,
        submissionId: text('submissionId').slice(0, 100),
        item: itemId ? { id: itemId, label: text('itemLabel').slice(0, 300) } : null,
        office: officeId ? { id: officeId, name: text('officeName').slice(0, 300) } : null,
      });

    // The CMS checks all of it again; checking here first saves the round trip.
    const values = readInquiryValues(form, data);
    if (text('formVersion') !== form.version) return again(409, 'outdated');
    const errors = honeypot ? [] : validateInquiry(form.schema, values);
    if (errors.length > 0) return again(422, 'invalid', errors);

    let result;
    try {
      result = await inquiryClient().submit(
        {
          // The same when the visitor sends the form again, so the CMS keeps one of it.
          submissionId: text('submissionId') || null,
          formVersion: form.version,
          locale: site.locale,
          values,
          sourceUrl: new URL(source, url.origin).href,
          catalogItemId: itemId || null,
          officeId: officeId || null,
          attribution: visitAttribution(cookies),
          honeypot,
          turnstileToken: text('cf-turnstile-response') || null,
        },
        // Behind Cloudflare the visitor is the one it reports; otherwise the address of the
        // connection, or the one a gateway on this machine gives (ADDRESS_HEADER). Without an
        // address the CMS refuses the inquiry.
        {
          ip: (await visitorAddress(getClientAddress, request)) ?? '',
          userAgent: request.headers.get('user-agent'),
        },
      );
    } catch (cause) {
      const { status, problem } = submitProblem(cause);
      return again(status, problem);
    }
    if (result.status === 'invalid') return again(422, 'invalid', result.errors);
    if (result.status === 'outdated') return again(409, 'outdated');
    if (result.status === 'unverified') return again(422, 'unverified');
    const query = new URLSearchParams({ locale: site.locale, sent: result.inquiry.id });
    redirect(303, `/inquiry?${query}`);
  },
};
