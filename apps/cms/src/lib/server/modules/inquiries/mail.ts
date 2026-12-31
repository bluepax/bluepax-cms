// The mails about an inquiry (docs/spec/README.md chapter 11, "处理与通知"; docs/adr/0045): to the
// recipients of its routing rule when it comes in, and to whoever it is assigned to. The mail has
// everything the visitor wrote, so it can be answered without the admin; an answer goes to the
// visitor. The visitor's address and browser are not in it: those are for admins.
import { schema, type Executor } from '@bluepax/db';
import { eq } from 'drizzle-orm';
import { m } from '#lib/paraglide/messages.js';
import { instanceSettings } from '../../instance.ts';
import type { MailBlock, MailContent } from '../../mail/content.ts';
import type { AdminLocale } from '../users/auth.ts';
import { textIn } from './form.ts';
import { fieldValues } from './values.ts';

export interface Context {
  db: Executor;
  locale: AdminLocale;
  origin: string | undefined;
  /** Zone of the time in it; UTC when it goes to addresses and services, not to an account. */
  timeZone?: string;
}

function countryName(code: string, locale: AdminLocale): string {
  if (!code) return '';
  try {
    return new Intl.DisplayNames([locale], { type: 'region' }).of(code) ?? code;
  } catch {
    return code;
  }
}

export interface InquiryFacts {
  id: string;
  /** "Name (Company)". */
  from: string;
  /** Labels and texts of what is filled in, in the order of the mail; empty ones left out. */
  rows: { label: string; value: string }[];
  /** The inquiry in the admin; null without ORIGIN. */
  adminUrl: string | null;
  /** Turnstile could not check the visitor. */
  unverified: boolean;
  /** The visitor's address, if any. */
  email: string;
}

/**
 * What the mail and the pushes (docs/adr/0048) tell of an inquiry, named for people in `locale`;
 * null once the inquiry is deleted. The visitor's address and browser are not part of it.
 */
export async function inquiryFacts(
  inquiryId: string,
  { db, locale, origin, timeZone = 'UTC' }: Context,
): Promise<InquiryFacts | null> {
  const [inquiry] = await db
    .select()
    .from(schema.inquiries)
    .where(eq(schema.inquiries.id, inquiryId));
  if (!inquiry) return null;
  const { inquiries: config, languages } = await instanceSettings(db);
  const { primary } = languages;
  const say = { locale };
  const type = config.businessTypes.find((entry) => entry.key === inquiry.businessType);
  const item = inquiry.catalogItem;
  const time = new Intl.DateTimeFormat(locale === 'zh' ? 'zh-CN' : 'en', {
    dateStyle: 'long',
    timeStyle: 'short',
    timeZone,
  }).format(inquiry.createdAt);

  const rows = [
    { label: m.inquiries_name_label({}, say), value: inquiry.name },
    { label: m.inquiries_company({}, say), value: inquiry.company },
    { label: m.inquiries_email({}, say), value: inquiry.email },
    { label: m.inquiries_phone({}, say), value: inquiry.phone },
    { label: m.inquiries_country({}, say), value: countryName(inquiry.country, locale) },
    { label: m.inquiries_city({}, say), value: inquiry.city },
    {
      label: m.inquiries_business_type({}, say),
      value: type ? textIn(type.name, primary, primary, type.key) : inquiry.businessType,
    },
    { label: m.inquiries_message({}, say), value: inquiry.message },
    ...fieldValues(config, inquiry.fields, primary).map((field) => ({
      label: field.label,
      value: field.type === 'country' ? countryName(field.text, locale) : field.text,
    })),
    {
      label: m.inquiries_item({}, say),
      value: item ? [item.model, item.name].filter(Boolean).join(' · ') : '',
    },
    { label: m.inquiries_office({}, say), value: inquiry.office?.name ?? '' },
    { label: m.inquiries_entity({}, say), value: inquiry.legalEntity?.name ?? '' },
    { label: m.inquiries_language({}, say), value: inquiry.locale },
    { label: m.inquiries_source_url({}, say), value: inquiry.sourceUrl },
    {
      label: m.inquiries_source({}, say),
      value:
        [inquiry.utmSource, inquiry.utmCampaign].filter(Boolean).join(' / ') ||
        inquiry.referrerDomain,
    },
    { label: m.inquiries_mail_time({}, say), value: `${time} (${timeZone})` },
  ].filter((row) => row.value.trim() !== '');

  return {
    id: inquiry.id,
    from: inquiry.company ? `${inquiry.name} (${inquiry.company})` : inquiry.name,
    rows,
    adminUrl: origin ? new URL(`/inquiries/${inquiry.id}`, origin).href : null,
    unverified: inquiry.turnstile === 'unverified',
    email: inquiry.email,
  };
}

/**
 * Writes the mail; null once the inquiry is deleted. `assignedBy`: the mail to the account it was
 * assigned to, with who did it (null when that account is gone); undefined for a new inquiry.
 */
export async function inquiryMail(
  inquiryId: string,
  context: Context,
  assignedBy?: string | null,
): Promise<MailContent | null> {
  const facts = await inquiryFacts(inquiryId, context);
  if (!facts) return null;
  const say = { locale: context.locale };
  const { from } = facts;
  const intro =
    assignedBy === undefined
      ? m.inquiries_mail_new_body({}, say)
      : assignedBy
        ? m.inquiries_mail_assigned_body({ name: assignedBy }, say)
        : m.inquiries_mail_assigned_body_unknown({}, say);
  const blocks: MailBlock[] = [
    { type: 'paragraph', text: intro },
    { type: 'fields', rows: facts.rows },
  ];
  if (facts.adminUrl) {
    blocks.push({ type: 'button', label: m.inquiries_mail_open({}, say), url: facts.adminUrl });
  }
  if (facts.unverified) {
    blocks.push({ type: 'note', text: m.inquiries_mail_unverified({}, say) });
  }
  blocks.push({
    type: 'note',
    text: facts.email ? m.inquiries_mail_reply({}, say) : m.inquiries_mail_no_reply({}, say),
  });
  return {
    subject:
      assignedBy === undefined
        ? m.inquiries_mail_new_subject({ from }, say)
        : m.inquiries_mail_assigned_subject({ from }, say),
    blocks,
    ...(facts.email && { replyTo: facts.email }),
  };
}
