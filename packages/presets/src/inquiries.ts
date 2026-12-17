// The `inquiries` section of the instance configuration (docs/spec/README.md chapter 2, "询盘";
// chapter 8; docs/adr/0044): the business types, which built-in form fields are used, the custom
// form fields with their options and rules, the submission limit and the Turnstile site key. They
// are definitions of the instance, so a config file rebuilds them; the inquiries themselves, the
// form key and the Turnstile secret are not part of it.
import { z } from 'zod';

export const BUSINESS_TYPES_MAX = 50;
export const INQUIRY_FIELDS_MAX = 50;
export const INQUIRY_OPTIONS_MAX = 200;
/** Longest name of a business type, a field or an option. */
export const INQUIRY_LABEL_MAX_LENGTH = 200;
export const INQUIRY_HINT_MAX_LENGTH = 500;

/** Built-in fields that can be switched; name and message are always there and required. */
export const INQUIRY_BUILT_IN_FIELDS = [
  'company',
  'email',
  'phone',
  'country',
  'city',
  'businessType',
] as const;
export type InquiryBuiltInField = (typeof INQUIRY_BUILT_IN_FIELDS)[number];

/** Types of custom fields (chapter 8, "自定义字段"). */
export const INQUIRY_FIELD_TYPES = [
  'text',
  'textarea',
  'number',
  'date',
  'dateRange',
  'select',
  'multiSelect',
  'country',
] as const;
export type InquiryFieldType = (typeof INQUIRY_FIELD_TYPES)[number];

/** Longest text a custom field takes; also its limit while no smaller maximum is set. */
export const INQUIRY_TEXT_LIMITS = { text: 500, textarea: 5000 } as const;
/** Numbers beyond this lose digits on the way through JSON. */
export const INQUIRY_NUMBER_LIMIT = 1_000_000_000_000;

/** Submissions per visitor address (chapter 13). */
export const DEFAULT_INQUIRY_RATE_LIMIT = { max: 5, windowMinutes: 10 } as const;
export const INQUIRY_RATE_LIMITS = {
  max: { min: 1, max: 1000 },
  windowMinutes: { min: 1, max: 1440 },
} as const;

const INQUIRY_KEY = /^[a-z][a-z0-9-]{0,39}$/;

/**
 * A key of a business type, custom field or option: lowercase Latin letters, digits and
 * hyphens, starting with a letter, at most 40 characters.
 */
export function isInquiryKey(value: string): boolean {
  return INQUIRY_KEY.test(value);
}

/** Whether a custom field type is chosen from options. */
export function hasOptions(type: InquiryFieldType): boolean {
  return type === 'select' || type === 'multiSelect';
}

const key = z.string().regex(INQUIRY_KEY, 'must be a lowercase key such as parts');
const texts = (max: number) => z.record(z.string(), z.string().trim().max(max)).default({});

const businessType = z.strictObject({
  key,
  name: texts(INQUIRY_LABEL_MAX_LENGTH),
  /** Off: no longer offered in the form; inquiries that have it keep it. */
  enabled: z.boolean().default(true),
});

const builtIn = (enabled: boolean, required = false) =>
  z
    .strictObject({
      enabled: z.boolean().default(enabled),
      required: z.boolean().default(required),
    })
    .prefault({});

const option = z.strictObject({
  key,
  label: texts(INQUIRY_LABEL_MAX_LENGTH),
  enabled: z.boolean().default(true),
});

const customField = z.strictObject({
  key,
  type: z.enum(INQUIRY_FIELD_TYPES),
  label: texts(INQUIRY_LABEL_MAX_LENGTH),
  hint: texts(INQUIRY_HINT_MAX_LENGTH),
  required: z.boolean().default(false),
  /** Off: no longer in the form; the values of earlier inquiries stay. */
  enabled: z.boolean().default(true),
  options: z.array(option).max(INQUIRY_OPTIONS_MAX).default([]),
  /** The least characters of a text, or the smallest number. */
  min: z.number().nullable().default(null),
  /** The most characters of a text, or the largest number. */
  max: z.number().nullable().default(null),
  /** Numbers: whole ones only. */
  integer: z.boolean().default(false),
  /** Keys of the business types the field is shown for; empty for all. */
  businessTypes: z.array(key).max(BUSINESS_TYPES_MAX).default([]),
});

const limit = (name: keyof typeof INQUIRY_RATE_LIMITS) =>
  z
    .int()
    .min(INQUIRY_RATE_LIMITS[name].min)
    .max(INQUIRY_RATE_LIMITS[name].max)
    .default(DEFAULT_INQUIRY_RATE_LIMIT[name]);

export const inquiriesConfigSchema = z
  .strictObject({
    /** In the order they are offered. */
    businessTypes: z.array(businessType).max(BUSINESS_TYPES_MAX).default([]),
    builtIn: z
      .strictObject({
        company: builtIn(true),
        email: builtIn(true, true),
        phone: builtIn(true),
        country: builtIn(true),
        city: builtIn(false),
        businessType: builtIn(true),
      })
      .prefault({}),
    /** Custom fields in the order of the form. */
    fields: z.array(customField).max(INQUIRY_FIELDS_MAX).default([]),
    /** Submissions allowed per visitor address and window. */
    rateLimit: z
      .strictObject({ max: limit('max'), windowMinutes: limit('windowMinutes') })
      .prefault({}),
    /** Public site key of Cloudflare Turnstile; used once its secret is set in the admin. */
    turnstileSiteKey: z
      .string()
      .trim()
      .max(100)
      .regex(/^[A-Za-z0-9_-]*$/, 'must be a Turnstile site key')
      .default(''),
  })
  .prefault({});

export type InquiriesConfig = z.output<typeof inquiriesConfigSchema>;
export type BusinessType = InquiriesConfig['businessTypes'][number];
export type InquiryCustomField = InquiriesConfig['fields'][number];
export type InquiryFieldOption = InquiryCustomField['options'][number];

/**
 * Checks the section against the content languages and against itself: texts only in content
 * languages, unique keys, at least one required contact field, options only (and at least one)
 * on fields that are chosen from, limits that fit the type, and business types that exist.
 */
export function normalizeInquiries(
  input: InquiriesConfig,
  codes: readonly string[],
  ctx: z.RefinementCtx,
  canonical: (value: string) => string | null,
): InquiriesConfig {
  const issue = (path: (string | number)[], message: string) =>
    ctx.addIssue({ code: 'custom', path: ['inquiries', ...path], message });

  const textsOf = (value: Record<string, string>, path: (string | number)[]) => {
    const given = new Map<string, string>();
    for (const [tag, text] of Object.entries(value)) {
      const code = canonical(tag);
      if (!code || !codes.includes(code))
        issue([...path, tag], 'must be one of the content languages');
      else if (text) given.set(code, text);
    }
    // Keys follow the order of the content languages so exports are stable.
    const result: Record<string, string> = {};
    for (const code of codes) {
      const text = given.get(code);
      if (text) result[code] = text;
    }
    return result;
  };
  const uniqueKey = (seen: Set<string>, value: string, path: (string | number)[]) => {
    if (seen.has(value)) issue(path, 'is used twice');
    seen.add(value);
  };

  const typeKeys = new Set<string>();
  const businessTypes = input.businessTypes.map((type, index) => {
    uniqueKey(typeKeys, type.key, ['businessTypes', index, 'key']);
    return { ...type, name: textsOf(type.name, ['businessTypes', index, 'name']) };
  });

  const contact = (['email', 'phone'] as const).some(
    (name) => input.builtIn[name].enabled && input.builtIn[name].required,
  );
  if (!contact) issue(['builtIn', 'email', 'required'], 'the e-mail or the phone must be required');

  const fieldKeys = new Set<string>();
  const fields = input.fields.map((field, index): InquiryCustomField => {
    const path = ['fields', index];
    uniqueKey(fieldKeys, field.key, [...path, 'key']);
    const optionKeys = new Set<string>();
    const options = field.options.map((entry, i) => {
      uniqueKey(optionKeys, entry.key, [...path, 'options', i, 'key']);
      return { ...entry, label: textsOf(entry.label, [...path, 'options', i, 'label']) };
    });
    if (hasOptions(field.type)) {
      if (!options.some((entry) => entry.enabled)) {
        issue([...path, 'options'], 'needs at least one option that is switched on');
      }
    } else if (options.length > 0) {
      issue([...path, 'options'], 'only select and multiSelect fields have options');
    }
    const text = field.type === 'text' || field.type === 'textarea';
    const { min, max } = field;
    if (text) {
      const most = INQUIRY_TEXT_LIMITS[field.type as 'text' | 'textarea'];
      if (min !== null && (!Number.isInteger(min) || min < 0 || min > most)) {
        issue([...path, 'min'], `must be a whole number from 0 to ${most}`);
      }
      if (max !== null && (!Number.isInteger(max) || max < 1 || max > most)) {
        issue([...path, 'max'], `must be a whole number from 1 to ${most}`);
      }
    } else if (field.type === 'number') {
      if (min !== null && Math.abs(min) > INQUIRY_NUMBER_LIMIT)
        issue([...path, 'min'], 'is too large');
      if (max !== null && Math.abs(max) > INQUIRY_NUMBER_LIMIT)
        issue([...path, 'max'], 'is too large');
    } else {
      if (min !== null) issue([...path, 'min'], 'only texts and numbers have limits');
      if (max !== null) issue([...path, 'max'], 'only texts and numbers have limits');
    }
    if (min !== null && max !== null && min > max) issue([...path, 'max'], 'is below the minimum');
    for (const [i, type] of field.businessTypes.entries()) {
      if (!typeKeys.has(type)) issue([...path, 'businessTypes', i], 'is not a business type');
    }
    if (field.businessTypes.length > 0 && field.enabled && !input.builtIn.businessType.enabled) {
      issue([...path, 'businessTypes'], 'the form has no business type field');
    }
    return {
      ...field,
      label: textsOf(field.label, [...path, 'label']),
      hint: textsOf(field.hint, [...path, 'hint']),
      options,
      integer: field.type === 'number' && field.integer,
      businessTypes: businessTypes
        .map((type) => type.key)
        .filter((type) => field.businessTypes.includes(type)),
    };
  });

  return { ...input, businessTypes, fields };
}

// ---------------------------------------------------------------------------------------------
// The `inquiryRouting` section (chapter 8, "归属"; docs/adr/0045): who gets the mail about an
// inquiry. Like the catalog it lives in tables, because its rules also point at accounts and
// legal entities, which an instance does not share with the next: the export writes an account as
// its address and leaves the entity out.

export const ROUTING_RULES_MAX = 50;
/** Addresses of one rule, and accounts of one rule. */
export const ROUTING_RECIPIENTS_MAX = 20;
export const ROUTING_WHEN = ['businessType', 'catalogType', 'field'] as const;
export type RoutingWhen = (typeof ROUTING_WHEN)[number];

const recipients = {
  /** Mail every admin account. */
  admins: z.boolean().default(false),
  /** Twice the limit: the export writes the accounts of a rule here too. */
  emails: z
    .array(z.email().max(254))
    .max(2 * ROUTING_RECIPIENTS_MAX)
    .default([]),
};

export const inquiryRoutingConfigSchema = z
  .strictObject({
    /** In order: the first one that matches decides. */
    rules: z
      .array(
        z.strictObject({
          when: z.enum(ROUTING_WHEN),
          /** Key of the single-choice field; only with `when: field`. */
          field: key.optional(),
          /** Any of them: keys of business types, catalog types or options of the field. */
          values: z.array(key).min(1).max(INQUIRY_OPTIONS_MAX),
          ...recipients,
        }),
      )
      .max(ROUTING_RULES_MAX)
      .default([]),
    /** When no rule matches; left out: every admin on a corporate site, nobody on a blog. */
    default: z.strictObject(recipients).optional(),
  })
  .prefault({});

export interface InquiryRecipients {
  admins: boolean;
  emails: string[];
}
export interface InquiryRoutingRule extends InquiryRecipients {
  when: RoutingWhen;
  field?: string | undefined;
  values: string[];
}
export interface InquiryRoutingConfig {
  rules: InquiryRoutingRule[];
  default: InquiryRecipients;
}

/** Checks that the rules name what the configuration has; fills in the preset's default rule. */
export function normalizeInquiryRouting(
  input: z.output<typeof inquiryRoutingConfigSchema>,
  corporate: boolean,
  inquiries: InquiriesConfig,
  catalogTypes: readonly string[],
  ctx: z.RefinementCtx,
): InquiryRoutingConfig {
  const issue = (path: (string | number)[], message: string) =>
    ctx.addIssue({ code: 'custom', path: ['inquiryRouting', 'rules', ...path], message });
  input.rules.forEach((rule, index) => {
    if (!rule.admins && rule.emails.length === 0) issue([index, 'emails'], 'needs a recipient');
    let known: readonly string[];
    if (rule.when === 'field') {
      const field = inquiries.fields.find((entry) => entry.key === rule.field);
      if (field?.type !== 'select') {
        issue([index, 'field'], 'is not a single-choice field of the inquiries section');
        return;
      }
      known = field.options.map((entry) => entry.key);
    } else {
      if (rule.field !== undefined) issue([index, 'field'], 'is only for rules about a field');
      known =
        rule.when === 'businessType'
          ? inquiries.businessTypes.map((type) => type.key)
          : catalogTypes;
    }
    rule.values.forEach((value, i) => {
      if (!known.includes(value)) issue([index, 'values', i], 'does not exist');
    });
  });
  return { rules: input.rules, default: input.default ?? { admins: corporate, emails: [] } };
}
