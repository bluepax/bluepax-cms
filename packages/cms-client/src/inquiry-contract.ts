// The Inquiry API v1 (docs/spec/README.md chapter 6; docs/adr/0044): the body of
// `POST /api/inquiry/v1/inquiries` and its answer. What the visitor typed is in `values` and is
// checked strictly against the form's schema (`validateInquiry`); the rest describes where the
// inquiry came from and is never a reason to turn a visitor away, so texts that are too long are
// cut and addresses that are none are dropped.
//
// Without a `.meta({ id })`, so they stay out of Zod's global registry and the Delivery document.
import { z } from 'zod';
import { CLICK_IDS } from './inquiry-constants.ts';

const cut = (max: number) =>
  z
    .string()
    .nullish()
    .transform((value) => (value ?? '').slice(0, max).trim());

const address = (max: number) =>
  z
    .string()
    .nullish()
    .transform((value) => {
      if (!value) return '';
      try {
        const url = new URL(value);
        if (url.protocol !== 'https:' && url.protocol !== 'http:') return '';
        return url.href.slice(0, max);
      } catch {
        return '';
      }
    });

export const inquiryAttributionSchema = z.object({
  utm: z
    .object({
      source: cut(300),
      medium: cut(300),
      campaign: cut(300),
      term: cut(300),
      content: cut(300),
    })
    .partial()
    .nullish()
    .describe('The UTM parameters of the first visit that had any'),
  clickIds: z
    .object(
      Object.fromEntries(CLICK_IDS.map((name) => [name, cut(500)])) as Record<
        (typeof CLICK_IDS)[number],
        ReturnType<typeof cut>
      >,
    )
    .partial()
    .nullish()
    .describe('The latest ad click IDs'),
  landingUrl: address(2000).describe('The first page the visitor opened'),
  referrerDomain: cut(253).describe('The host name the visitor first came from'),
});

export const inquiryRequestSchema = z.object({
  formVersion: z.string().max(100).describe('`inquiryForm.version` of `GET /site`'),
  locale: z.string().max(100).describe('The content language of the form'),
  values: z
    .record(z.string(), z.unknown())
    .describe(
      'What the visitor filled in, as `inquiryForm.schema` describes it; leave empty fields out',
    ),
  sourceUrl: address(2000).describe('The page with the form'),
  catalogItemId: z.uuid().nullish().catch(null).describe('The catalog item the inquiry is about'),
  officeId: z.uuid().nullish().catch(null).describe('The office the visitor contacts'),
  attribution: inquiryAttributionSchema.nullish(),
  honeypot: z
    .string()
    .nullish()
    .describe('The value of a field visitors cannot see; anything in it marks the inquiry as spam'),
  turnstileToken: z
    .string()
    .max(2048)
    .nullish()
    .describe('The `cf-turnstile-response` of the form; needed when the form has a site key'),
});

export const inquiryReceiptSchema = z.object({
  id: z.uuid(),
  receivedAt: z.iso.datetime({ offset: true }).describe('ISO 8601, UTC'),
});

export type InquiryAttribution = z.input<typeof inquiryAttributionSchema>;
export type InquiryRequest = z.input<typeof inquiryRequestSchema>;
export type InquiryReceipt = z.infer<typeof inquiryReceiptSchema>;
