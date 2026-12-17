// Takes one submission (docs/spec/README.md chapter 8; docs/adr/0044): the values must match the
// current form exactly, then the limit per visitor, the honeypot and Turnstile have their say,
// and the inquiry is stored together with the mails its routing rule asks for (docs/adr/0045).
// The HTTP layer (lib/server/inquiry/http.ts) has checked the form
// key, so the visitor's address and browser it passes on can be trusted.
import {
  CLICK_IDS,
  validateInquiry,
  type InquiryFieldError,
  type InquiryReceipt,
  type InquiryValues,
} from '@bluepax/cms-client';
import type { inquiryRequestSchema } from '@bluepax/cms-client/contract';
import type { ModuleId } from '@bluepax/core';
import {
  schema,
  type Database,
  type Executor,
  type InquiryCatalogItem,
  type InquiryOffice,
  type TurnstileState,
} from '@bluepax/db';
import { canonicalLocale } from '@bluepax/presets';
import { eq } from 'drizzle-orm';
import type { z } from 'zod';
import type { InstanceSettings } from '../../instance.ts';
import { queueMail } from '../../mail/outbox.ts';
import { formVersion, inquirySchema } from './form.ts';
import { routeInquiry } from './routing.ts';
import { activeSiteKey, verifyTurnstile, type TurnstileOptions } from './turnstile.ts';

export type Submission = z.output<typeof inquiryRequestSchema>;

export interface Visitor {
  /** Canonical, see `canonicalIp`. */
  ip: string;
  userAgent: string;
}

export type SubmissionOutcome =
  | { status: 'received'; inquiry: InquiryReceipt }
  | { status: 'invalid'; errors: InquiryFieldError[] }
  | { status: 'invalid_locale'; languages: string[] }
  | { status: 'outdated' }
  | { status: 'turnstile' }
  | { status: 'limited'; retryAfterMs: number };

export interface ReceiveOptions {
  db: Database;
  config: InstanceSettings;
  active: ReadonlySet<ModuleId>;
  now: Date;
  turnstile: TurnstileOptions;
  /** Counts a submission that would be stored; null when it may go on. */
  limit: () => { retryAfterMs: number } | null;
}

const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');

/** The catalog item an inquiry is about, as it is called now; null when there is none. */
async function itemSnapshot(
  db: Executor,
  id: string,
  locale: string,
): Promise<{ snapshot: InquiryCatalogItem; typeId: string } | null> {
  const [item] = await db
    .select({
      model: schema.catalogItems.model,
      type: schema.catalogTypes.key,
      typeId: schema.catalogTypes.id,
    })
    .from(schema.catalogItems)
    .innerJoin(schema.catalogTypes, eq(schema.catalogTypes.id, schema.catalogItems.catalogTypeId))
    .where(eq(schema.catalogItems.id, id));
  if (!item) return null;
  const names = await db
    .select({
      locale: schema.catalogItemsTranslations.locale,
      name: schema.catalogItemsTranslations.name,
    })
    .from(schema.catalogItemsTranslations)
    .where(eq(schema.catalogItemsTranslations.entityId, id));
  const name = (names.find((row) => row.locale === locale) ?? names[0])?.name ?? '';
  return { snapshot: { name, model: item.model, type: item.type }, typeId: item.typeId };
}

async function officeSnapshot(
  db: Executor,
  id: string,
  locale: string,
): Promise<InquiryOffice | null> {
  const [office] = await db
    .select({ name: schema.regionalOffices.name })
    .from(schema.regionalOffices)
    .where(eq(schema.regionalOffices.id, id));
  return office ? { name: office.name[locale] ?? Object.values(office.name)[0] ?? '' } : null;
}

export async function receiveInquiry(
  submission: Submission,
  visitor: Visitor,
  options: ReceiveOptions,
): Promise<SubmissionOutcome> {
  const { db, config, active, now } = options;
  const codes = config.languages.content.map((language) => language.code);
  const locale = canonicalLocale(submission.locale);
  if (!locale || !codes.includes(locale)) return { status: 'invalid_locale', languages: codes };

  const form = inquirySchema(config.inquiries);
  if (submission.formVersion !== formVersion(form)) return { status: 'outdated' };
  const values = submission.values as InquiryValues;
  const errors = validateInquiry(form, values);
  if (errors.length > 0) return { status: 'invalid', errors };

  // Mistakes a visitor corrects do not count, so five attempts at a form are not five inquiries.
  const limited = options.limit();
  if (limited) return { status: 'limited', retryAfterMs: limited.retryAfterMs };

  const honeypot = text(submission.honeypot) !== '';
  let turnstile: TurnstileState = 'off';
  // A robot in the honeypot gets its success without asking Cloudflare.
  if (!honeypot && (await activeSiteKey(db, config.inquiries))) {
    const token = text(submission.turnstileToken);
    if (!token) return { status: 'turnstile' };
    const verdict = await verifyTurnstile(db, token, visitor.ip, options.turnstile);
    if (verdict === 'failed') return { status: 'turnstile' };
    turnstile = verdict;
  }

  const { attribution } = submission;
  const utm = attribution?.utm ?? {};
  const clickIds = Object.fromEntries(
    CLICK_IDS.flatMap((name) => {
      const value = attribution?.clickIds?.[name];
      return value ? [[name, value]] : [];
    }),
  );
  const itemId = submission.catalogItemId ?? null;
  const officeId = submission.officeId ?? null;

  const fields = Object.fromEntries(
    Object.entries(values.fields ?? {})
      .map(([key, value]) => [key, typeof value === 'string' ? value.trim() : value] as const)
      .filter(([, value]) => value !== ''),
  );
  const businessType = text(values.businessType);

  return db.transaction(async (tx) => {
    const item = itemId && active.has('catalog') ? await itemSnapshot(tx, itemId, locale) : null;
    // What a robot left belongs to nobody and nobody is told.
    const route = honeypot
      ? null
      : await routeInquiry(
          tx,
          { businessType, catalogTypeId: item?.typeId ?? null, fields },
          config.languages.primary,
        );
    const [row] = await tx
      .insert(schema.inquiries)
      .values({
        status: honeypot ? 'spam' : 'new',
        honeypotAt: honeypot ? now : null,
        locale,
        name: text(values.name),
        message: text(values.message),
        email: text(values.email),
        phone: text(values.phone),
        company: text(values.company),
        country: text(values.country),
        city: text(values.city),
        businessType,
        fields,
        catalogItemId: itemId,
        catalogItem: item?.snapshot ?? null,
        officeId,
        office:
          officeId && active.has('regions') ? await officeSnapshot(tx, officeId, locale) : null,
        legalEntityId: route?.entity?.id ?? null,
        legalEntity: route?.entity ? { name: route.entity.name } : null,
        sourceUrl: submission.sourceUrl,
        utmSource: utm.source ?? '',
        utmMedium: utm.medium ?? '',
        utmCampaign: utm.campaign ?? '',
        utmTerm: utm.term ?? '',
        utmContent: utm.content ?? '',
        clickIds,
        landingUrl: attribution?.landingUrl ?? '',
        referrerDomain: attribution?.referrerDomain ?? '',
        clientIp: visitor.ip,
        userAgent: visitor.userAgent,
        turnstile,
        createdAt: now,
        updatedAt: now,
      })
      .returning({ id: schema.inquiries.id });
    for (const { to, locale: language } of route?.recipients ?? []) {
      await queueMail(tx, {
        kind: 'inquiry_received',
        to,
        locale: language,
        params: { inquiryId: row!.id },
      });
    }
    return {
      status: 'received',
      inquiry: { id: row!.id, receivedAt: now.toISOString() },
    };
  });
}
