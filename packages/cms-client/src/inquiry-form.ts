// The inquiry form on both ends (docs/spec/README.md chapter 11, "表单字段"; docs/adr/0044): the
// CMS describes the form in `GET /site` as a JSON Schema, and `validateInquiry` checks values
// against it — in a frontend before it submits and in the CMS when it receives them, so both
// agree. It understands the keywords the CMS uses, not all of JSON Schema; any other JSON Schema
// 2020-12 validator gives the same verdict once it knows the three formats below. No Zod and no
// server imports: it also runs in a browser.
import type { InquiryForm, InquiryFormField } from './contract.ts';

/** The JSON Schema keywords of the inquiry form. */
export interface InquirySchema {
  type?: 'object' | 'array' | 'string' | 'number' | 'integer';
  properties?: Record<string, InquirySchema | false>;
  required?: string[];
  additionalProperties?: false;
  items?: InquirySchema;
  minItems?: number;
  uniqueItems?: boolean;
  enum?: string[];
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  pattern?: string;
  format?: string;
  allOf?: InquirySchema[];
  if?: InquirySchema;
  then?: InquirySchema;
  else?: InquirySchema;
  [annotation: string]: unknown;
}

/** Why a value was refused. */
export type InquiryErrorCode =
  /** Missing, or only spaces. */
  | 'required'
  /** Not a field of the form, or not one for the chosen business type. */
  | 'not_allowed'
  /** Not the kind of value the field takes, e.g. a text for a number. */
  | 'type'
  | 'too_short'
  | 'too_long'
  | 'too_small'
  | 'too_large'
  /** Not one of the options, or an option twice. */
  | 'option'
  /** Not an e-mail address, phone number, date, date range, country or single line. */
  | 'format';

export interface InquiryFieldError {
  /** `email`, or `fields.<key>` for a custom field. */
  field: string;
  code: InquiryErrorCode;
  /** The limit of `too_short`, `too_long`, `too_small` and `too_large`. */
  limit?: number;
}

/** ISO 3166-1 alpha-2 codes, the values of country fields. */
export const COUNTRY_CODES: readonly string[] = (
  'AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR ' +
  'BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ ' +
  'EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW ' +
  'GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY ' +
  'KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV ' +
  'MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY ' +
  'QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG ' +
  'TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW'
).split(' ');
const COUNTRIES = new Set(COUNTRY_CODES);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const own = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A day of the calendar as `YYYY-MM-DD`. */
export function isDate(value: string): boolean {
  const match = DATE.exec(value);
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (year < 1 || month < 1 || month > 12 || day < 1) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= days[month - 1]!;
}

/** An address with one `@`, dot-separated parts and no spaces; not every form RFC 5322 allows. */
function isEmail(value: string): boolean {
  const at = value.indexOf('@');
  if (at < 1 || at > 64 || at !== value.lastIndexOf('@') || value.length > 254) return false;
  const local = value.slice(0, at).split('.');
  const domain = value.slice(at + 1).split('.');
  return (
    local.every((part) => /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+$/.test(part)) &&
    domain.length > 1 &&
    domain.every((part) => part.length <= 63 && /^[A-Za-z0-9-]+$/.test(part) && !/^-|-$/.test(part))
  );
}

/** The `format` values of the form; formats this version does not know are not checked. */
export const INQUIRY_FORMATS: Readonly<Record<string, (value: string) => boolean>> = {
  email: isEmail,
  date: isDate,
  /** Two days as an ISO 8601 interval, `2027-01-05/2027-01-12`; the second is not earlier. */
  'date-range': (value) => {
    const [from, to, ...rest] = value.split('/');
    return (
      rest.length === 0 &&
      from !== undefined &&
      to !== undefined &&
      isDate(from) &&
      isDate(to) &&
      from <= to
    );
  },
  country: (value) => COUNTRIES.has(value),
};

/** The pattern of required texts: one of spaces is as good as none. */
export const NOT_BLANK = '\\S';

function checkText(schema: InquirySchema, value: string): Omit<InquiryFieldError, 'field'> | null {
  if (schema.enum && !schema.enum.includes(value)) return { code: 'option' };
  // JSON Schema counts characters, not UTF-16 units.
  const length = [...value].length;
  if (schema.maxLength !== undefined && length > schema.maxLength) {
    return { code: 'too_long', limit: schema.maxLength };
  }
  if (schema.minLength !== undefined && length < schema.minLength) {
    return schema.minLength === 1
      ? { code: 'required' }
      : { code: 'too_short', limit: schema.minLength };
  }
  if (schema.pattern !== undefined && !new RegExp(schema.pattern, 'u').test(value)) {
    return { code: schema.pattern === NOT_BLANK ? 'required' : 'format' };
  }
  const format = schema.format === undefined ? undefined : INQUIRY_FORMATS[schema.format];
  if (format && !format(value)) return { code: 'format' };
  return null;
}

function checkNumber(
  schema: InquirySchema,
  value: number,
): Omit<InquiryFieldError, 'field'> | null {
  if (!Number.isFinite(value)) return { code: 'type' };
  if (schema.type === 'integer' && !Number.isInteger(value)) return { code: 'type' };
  if (schema.minimum !== undefined && value < schema.minimum) {
    return { code: 'too_small', limit: schema.minimum };
  }
  if (schema.maximum !== undefined && value > schema.maximum) {
    return { code: 'too_large', limit: schema.maximum };
  }
  return null;
}

function typeMatches(type: InquirySchema['type'], value: unknown): boolean {
  switch (type) {
    case undefined:
      return true;
    case 'object':
      return isRecord(value);
    case 'array':
      return Array.isArray(value);
    case 'string':
      return typeof value === 'string';
    default:
      return typeof value === 'number';
  }
}

function check(schema: InquirySchema, value: unknown, at: string, errors: InquiryFieldError[]) {
  const fail = (error: Omit<InquiryFieldError, 'field'> | null, field = at) => {
    if (error) errors.push({ field, ...error });
  };
  if (!typeMatches(schema.type, value)) return fail({ code: 'type' });
  if (typeof value === 'string') fail(checkText(schema, value));
  else if (typeof value === 'number') fail(checkNumber(schema, value));
  else if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) fail({ code: 'required' });
    else if (schema.uniqueItems && new Set(value).size !== value.length) fail({ code: 'option' });
    else if (schema.items) {
      for (const item of value) {
        const inner: InquiryFieldError[] = [];
        check(schema.items, item, at, inner);
        if (inner.length > 0) {
          errors.push(inner[0]!);
          break;
        }
      }
    }
  } else if (isRecord(value)) {
    const name = (key: string) => (at === '' ? key : `${at}.${key}`);
    for (const key of schema.required ?? []) {
      if (!own(value, key)) fail({ code: 'required' }, name(key));
    }
    const properties = schema.properties ?? {};
    for (const [key, inner] of Object.entries(value)) {
      const property = own(properties, key) ? properties[key] : undefined;
      if (property === undefined) {
        if (schema.additionalProperties === false) fail({ code: 'not_allowed' }, name(key));
      } else if (property === false) fail({ code: 'not_allowed' }, name(key));
      else check(property, inner, name(key), errors);
    }
  }
  if (schema.if) {
    const outcome: InquiryFieldError[] = [];
    check(schema.if, value, at, outcome);
    const branch = outcome.length === 0 ? schema.then : schema.else;
    if (branch) check(branch, value, at, errors);
  }
  for (const part of schema.allOf ?? []) check(part, value, at, errors);
}

/**
 * Checks the values of an inquiry form against the schema of `GET /site` (`inquiryForm.schema`);
 * the CMS runs the same function on what it receives. One error per field, the first one found;
 * an empty list means the values are fine. Fields the visitor left empty must be left out of
 * the values (`readInquiryValues` does that).
 */
export function validateInquiry(
  schema: Readonly<Record<string, unknown>>,
  values: unknown,
): InquiryFieldError[] {
  const errors: InquiryFieldError[] = [];
  check(schema as InquirySchema, values, '', errors);
  const seen = new Set<string>();
  return errors.filter((error) => !seen.has(error.field) && seen.add(error.field));
}

/** The values of a form: built-in fields by name, custom fields under `fields` by key. */
export interface InquiryValues {
  [name: string]: unknown;
  fields?: Record<string, unknown>;
}

/**
 * The fields to show for a business type (null while none is chosen): custom fields can be
 * limited to some business types.
 */
export function inquiryFieldsFor(
  form: Pick<InquiryForm, 'fields'>,
  businessType: string | null,
): InquiryFormField[] {
  return form.fields.filter(
    (field) =>
      field.businessTypes.length === 0 ||
      (businessType !== null && field.businessTypes.includes(businessType)),
  );
}

/**
 * The values of a submitted HTML form whose inputs are named like the form's fields (`email`,
 * `fields.<key>`), ready for `validateInquiry` and `InquiryClient.submit`. Texts are trimmed,
 * empty inputs left out, numbers turned into numbers; a date range has two inputs, `<name>.from`
 * and `<name>.to`. Inputs of fields that are not for the chosen business type are ignored.
 */
export function readInquiryValues(
  form: Pick<InquiryForm, 'fields'>,
  data: Pick<FormData, 'get' | 'getAll'>,
): InquiryValues {
  const text = (name: string) => {
    const value = data.get(name);
    // Browsers post a line break as two characters, but `maxlength` counts it as one.
    return typeof value === 'string' ? value.replace(/\r\n?/g, '\n').trim() : '';
  };
  const values: InquiryValues = {};
  const custom: Record<string, unknown> = {};
  for (const field of inquiryFieldsFor(form, text('businessType') || null)) {
    let value: unknown;
    if (field.type === 'multiSelect') {
      const chosen = data.getAll(field.name).filter((v) => typeof v === 'string' && v !== '');
      value = chosen.length > 0 ? chosen : undefined;
    } else if (field.type === 'dateRange') {
      const [from, to] = [text(`${field.name}.from`), text(`${field.name}.to`)];
      value = from || to ? `${from}/${to}` : undefined;
    } else {
      const raw = text(field.name);
      const number = field.type === 'number' ? Number(raw) : NaN;
      // What is not a number stays as it was typed and is refused as the wrong type.
      value = raw === '' ? undefined : Number.isFinite(number) ? number : raw;
    }
    if (value === undefined) continue;
    if (field.builtIn) values[field.name] = value;
    else custom[field.name.slice('fields.'.length)] = value;
  }
  // Always there: a form with a required custom field then names that field, not `fields`.
  values.fields = custom;
  return values;
}
