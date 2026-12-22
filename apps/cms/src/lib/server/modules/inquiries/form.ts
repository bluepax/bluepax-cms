// The inquiry form as `GET /site` gives it and the Inquiry API checks it (docs/spec/README.md
// chapter 11, "表单字段"; docs/adr/0044), made from the `inquiries` section of the configuration.
// The schema holds no texts, so it is the same in every language, and its hash is the version
// of the form: what changes an answer's validity changes the version, a corrected label does not.
import { createHash } from 'node:crypto';
import { NOT_BLANK, type InquiryForm, type InquirySchema } from '@bluepax/cms-client';
import {
  INQUIRY_NUMBER_LIMIT,
  INQUIRY_TEXT_LIMITS,
  type InquiriesConfig,
  type InquiryCustomField,
} from '@bluepax/presets';

const NAME_MAX = 200;
const EMAIL_MAX = 254;
const PHONE_MAX = 64;
export const MESSAGE_MAX = 10_000;

/** Digits and what people write between them, `ext` and `x` included; at least one digit. */
const PHONE = '^[+()./#,;*xXeEtT -]*[0-9][0-9+()./#,;*xXeEtT -]*$';
const ONE_LINE = '^[^\\r\\n]*$';

const line = (max: number, required: boolean, min: number | null = null): InquirySchema => ({
  type: 'string',
  ...(min !== null && min > 0 && { minLength: min }),
  maxLength: max,
  pattern: ONE_LINE,
  ...(required && { allOf: [{ pattern: NOT_BLANK }] }),
});

const lines = (max: number, required: boolean, min: number | null = null): InquirySchema => ({
  type: 'string',
  ...(min !== null && min > 0 && { minLength: min }),
  maxLength: max,
  ...(required && { pattern: NOT_BLANK }),
});

function customSchema(field: InquiryCustomField): InquirySchema {
  const keys = field.options.filter((option) => option.enabled).map((option) => option.key);
  switch (field.type) {
    case 'text':
      return line(field.max ?? INQUIRY_TEXT_LIMITS.text, field.required, field.min);
    case 'textarea':
      return lines(field.max ?? INQUIRY_TEXT_LIMITS.textarea, field.required, field.min);
    case 'number':
      return {
        type: field.integer ? 'integer' : 'number',
        minimum: field.min ?? -INQUIRY_NUMBER_LIMIT,
        maximum: field.max ?? INQUIRY_NUMBER_LIMIT,
      };
    case 'date':
      return { type: 'string', format: 'date' };
    case 'dateRange':
      return { type: 'string', format: 'date-range' };
    case 'select':
      return { type: 'string', enum: keys };
    case 'multiSelect':
      return {
        type: 'array',
        items: { type: 'string', enum: keys },
        minItems: 1,
        uniqueItems: true,
      };
    case 'country':
      return { type: 'string', format: 'country' };
  }
}

/** Business types the form offers; none when the field is switched off. */
export function offeredBusinessTypes(config: InquiriesConfig) {
  return config.builtIn.businessType.enabled
    ? config.businessTypes.filter((type) => type.enabled)
    : [];
}

/**
 * The business type a form opens with: one the form offers, else none. For whatever the content
 * names — a catalog type or item, or an inquiry block.
 */
export function preselectedBusinessType(
  config: InquiriesConfig,
  key: string | null,
): string | null {
  return offeredBusinessTypes(config).some((type) => type.key === key) ? key : null;
}

/** Custom fields that can appear: switched on, and for a business type that is offered. */
function shownFields(config: InquiriesConfig): InquiryCustomField[] {
  const offered = new Set(offeredBusinessTypes(config).map((type) => type.key));
  return config.fields.flatMap((field) => {
    const businessTypes = field.businessTypes.filter((type) => offered.has(type));
    // Limited to types that are no longer offered: for nobody, not for everybody.
    const orphaned = field.businessTypes.length > 0 && businessTypes.length === 0;
    return field.enabled && !orphaned ? [{ ...field, businessTypes }] : [];
  });
}

export function inquirySchema(config: InquiriesConfig): InquirySchema {
  const { builtIn } = config;
  const types = offeredBusinessTypes(config).map((type) => type.key);
  const fields = shownFields(config);
  const properties: Record<string, InquirySchema> = {
    name: line(NAME_MAX, true),
    message: lines(MESSAGE_MAX, true),
  };
  const required = ['name', 'message'];
  const add = (name: keyof typeof builtIn, schema: InquirySchema) => {
    if (!builtIn[name].enabled) return;
    properties[name] = schema;
    if (builtIn[name].required) required.push(name);
  };
  add('company', line(NAME_MAX, builtIn.company.required));
  add('email', { type: 'string', maxLength: EMAIL_MAX, format: 'email' });
  add('phone', { type: 'string', minLength: 3, maxLength: PHONE_MAX, pattern: PHONE });
  add('country', { type: 'string', format: 'country' });
  add('city', line(NAME_MAX, builtIn.city.required));
  if (types.length > 0) add('businessType', { type: 'string', enum: types });

  properties.fields = {
    type: 'object',
    properties: Object.fromEntries(fields.map((field) => [field.key, customSchema(field)])),
    required: fields
      .filter((field) => field.required && field.businessTypes.length === 0)
      .map((field) => field.key),
    additionalProperties: false,
  };
  // With custom fields the object is always sent, so that a missing one is named itself.
  if (fields.length > 0) required.push('fields');

  const conditions = fields
    .filter((field) => field.businessTypes.length > 0)
    .map((field): InquirySchema => ({
      if: {
        properties: { businessType: { type: 'string', enum: field.businessTypes } },
        required: ['businessType'],
      },
      ...(field.required && {
        then: { properties: { fields: { type: 'object', required: [field.key] } } },
      }),
      else: {
        properties: { fields: { type: 'object', properties: { [field.key]: false } } },
      },
    }));
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    properties,
    required,
    additionalProperties: false,
    ...(conditions.length > 0 && { allOf: conditions }),
  };
}

/**
 * JSON that is the same for the same content in any order. Only for values whose lists are sets:
 * in the form's schema (`enum`, `required`, `allOf`) and in the answers of an inquiry.
 */
export function unorderedJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(unorderedJson).sort().join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value).filter(([, inner]) => inner !== undefined);
    return `{${entries
      .map(([key, inner]) => `${JSON.stringify(key)}:${unorderedJson(inner)}`)
      .sort()
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

/** Changes with the rules only: moving fields, business types or options around keeps it. */
export function formVersion(schema: InquirySchema): string {
  return createHash('sha256').update(unorderedJson(schema)).digest('hex').slice(0, 16);
}

/** A text in a language, else in the primary one, else `fallback`. */
export function textIn(
  texts: Record<string, string>,
  locale: string,
  primary: string,
  fallback = '',
): string {
  return texts[locale] ?? texts[primary] ?? fallback;
}

/** The form in one language, for `GET /site`. */
export function inquiryForm(
  config: InquiriesConfig,
  locale: string,
  primary: string,
  turnstileSiteKey: string | null,
): InquiryForm {
  type Field = InquiryForm['fields'][number];
  const { builtIn } = config;
  const types = offeredBusinessTypes(config);
  const base = (name: string, type: string, required: boolean, max: number | null): Field => ({
    name,
    builtIn: true,
    type,
    label: '',
    hint: '',
    required,
    options: [],
    min: null,
    max,
    integer: false,
    businessTypes: [],
  });
  const fields: Field[] = [base('name', 'text', true, NAME_MAX)];
  const add = (name: keyof typeof builtIn, type: string, max: number | null) => {
    if (builtIn[name].enabled) fields.push(base(name, type, builtIn[name].required, max));
  };
  add('company', 'text', NAME_MAX);
  add('email', 'email', EMAIL_MAX);
  add('phone', 'phone', PHONE_MAX);
  add('country', 'country', null);
  add('city', 'text', NAME_MAX);
  if (types.length > 0) {
    fields.push({
      ...base('businessType', 'select', builtIn.businessType.required, null),
      options: types.map((type) => ({
        key: type.key,
        label: textIn(type.name, locale, primary, type.key),
      })),
    });
  }
  for (const field of shownFields(config)) {
    const text = field.type === 'text' || field.type === 'textarea';
    fields.push({
      name: `fields.${field.key}`,
      builtIn: false,
      type: field.type,
      label: textIn(field.label, locale, primary, field.key),
      hint: textIn(field.hint, locale, primary),
      required: field.required,
      options: field.options
        .filter((option) => option.enabled)
        .map((option) => ({
          key: option.key,
          label: textIn(option.label, locale, primary, option.key),
        })),
      min: field.min,
      max: text ? (field.max ?? INQUIRY_TEXT_LIMITS[field.type as 'text' | 'textarea']) : field.max,
      integer: field.integer,
      businessTypes: field.businessTypes,
    });
  }
  fields.push(base('message', 'textarea', true, MESSAGE_MAX));
  const schema = inquirySchema(config);
  return { version: formVersion(schema), schema, fields, turnstileSiteKey };
}

/** The section without the texts of languages that are no longer content languages. */
export function inquiriesInLanguages(
  section: InquiriesConfig,
  keep: (values: Record<string, string>) => Record<string, string>,
): InquiriesConfig {
  return {
    ...section,
    businessTypes: section.businessTypes.map((type) => ({ ...type, name: keep(type.name) })),
    fields: section.fields.map((field) => ({
      ...field,
      label: keep(field.label),
      hint: keep(field.hint),
      options: field.options.map((option) => ({ ...option, label: keep(option.label) })),
    })),
  };
}
