// The inquiry form on both ends (chapter 11, "表单字段"; docs/adr/0044): the JSON Schema that
// `GET /site` gives out, the SDK's own validator, and ajv as a second opinion — another
// frontend may check the form with any JSON Schema validator and has to get the same verdict.
import {
  COUNTRY_CODES,
  INQUIRY_FORMATS,
  inquiryFieldsFor,
  readInquiryValues,
  validateInquiry,
} from '@bluepax/cms-client';
import { inquiryFormSchema } from '@bluepax/cms-client/contract';
import { inquiriesConfigSchema, type InquiriesConfig } from '@bluepax/presets';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import {
  inquiriesInLanguages,
  inquiryForm,
  inquirySchema,
  preselectedBusinessType,
} from './form.ts';

const config = (input: Record<string, unknown> = {}): InquiriesConfig =>
  inquiriesConfigSchema.parse(input);

const full = config({
  businessTypes: [
    { key: 'parts', name: { en: 'Parts', zh: '配件' } },
    { key: 'service', name: { en: 'Service' } },
    { key: 'old', name: { en: 'Old' }, enabled: false },
  ],
  builtIn: { city: { enabled: true } },
  fields: [
    { key: 'po', type: 'text', label: { en: 'PO' }, min: 3, max: 10 },
    { key: 'details', type: 'textarea', label: { en: 'Details' }, required: true },
    { key: 'amount', type: 'number', label: { en: 'Amount' }, min: 1, max: 99, integer: true },
    { key: 'weight', type: 'number', label: { en: 'Weight' } },
    { key: 'due', type: 'date', label: { en: 'Due' } },
    { key: 'stay', type: 'dateRange', label: { en: 'Stay' } },
    {
      key: 'size',
      type: 'select',
      label: { en: 'Size' },
      required: true,
      businessTypes: ['parts'],
      options: [
        { key: 'small', label: { en: 'Small', zh: '小' } },
        { key: 'large', label: { en: 'Large' } },
        { key: 'gone', label: { en: 'Gone' }, enabled: false },
      ],
    },
    {
      key: 'extras',
      type: 'multiSelect',
      label: { en: 'Extras' },
      options: [
        { key: 'a', label: { en: 'A' } },
        { key: 'b', label: { en: 'B' } },
      ],
    },
    { key: 'origin', type: 'country', label: { en: 'Origin' } },
    { key: 'hidden', type: 'text', label: { en: 'Hidden' }, enabled: false, required: true },
    { key: 'orphan', type: 'text', label: { en: 'Orphan' }, businessTypes: ['old'] },
  ],
});

const schema = inquirySchema(full);
const ajv = new Ajv2020({ allErrors: true });
for (const [name, check] of Object.entries(INQUIRY_FORMATS)) {
  ajv.addFormat(name, { type: 'string', validate: check });
}
const second = ajv.compile(schema);

const valid = {
  name: 'Ada Example',
  message: 'Please send a quote.',
  email: 'ada@example.com',
  businessType: 'parts',
  fields: { details: 'two\nlines', size: 'small' },
};
const errors = (values: unknown) =>
  validateInquiry(schema, values).map((e) => `${e.field}:${e.code}`);

describe('inquiry form schema', () => {
  it('takes a complete submission', () => {
    const values = {
      ...valid,
      company: 'Example Ltd',
      phone: '+1 (555) 010-0100 ext 5',
      country: 'DE',
      city: 'Berlin',
      fields: {
        po: 'PO-1',
        details: 'x',
        amount: 5,
        weight: 1.25,
        due: '2028-02-29',
        stay: '2027-01-05/2027-01-05',
        size: 'large',
        extras: ['a', 'b'],
        origin: 'JP',
      },
    };
    expect(errors(values)).toEqual([]);
    expect(second(values)).toBe(true);
  });

  /** Each wrong value alone, with what the visitor's field is told. */
  const cases: [string, Record<string, unknown>, string][] = [
    ['no name', { name: undefined }, 'name:required'],
    ['a blank name', { name: '  ' }, 'name:required'],
    ['a long name', { name: 'x'.repeat(201) }, 'name:too_long'],
    ['a name on two lines', { name: 'a\nb' }, 'name:format'],
    ['no message', { message: '' }, 'message:required'],
    ['no e-mail', { email: undefined }, 'email:required'],
    ['a bad e-mail', { email: 'ada@' }, 'email:format'],
    ['a bad phone', { phone: 'call me' }, 'phone:format'],
    ['an unknown country', { country: 'ZZ' }, 'country:format'],
    ['a number for a text', { company: 5 }, 'company:type'],
    [
      'an unknown business type',
      { businessType: 'other', fields: { details: 'x' } },
      'businessType:option',
    ],
    [
      'a retired business type',
      { businessType: 'old', fields: { details: 'x' } },
      'businessType:option',
    ],
    ['a field nobody defined', { nickname: 'x' }, 'nickname:not_allowed'],
    ['no custom fields at all', { fields: undefined }, 'fields:required'],
    ['custom fields as a list', { fields: [] }, 'fields:type'],
    ['a null', { name: null }, 'name:type'],
  ];
  const custom: [string, Record<string, unknown>, string][] = [
    ['a required field missing', { details: undefined }, 'fields.details:required'],
    ['a required field of the type missing', { size: undefined }, 'fields.size:required'],
    ['a short text', { po: 'a' }, 'fields.po:too_short'],
    ['a long text', { po: 'x'.repeat(11) }, 'fields.po:too_long'],
    ['a number below', { amount: 0 }, 'fields.amount:too_small'],
    ['a number above', { amount: 100 }, 'fields.amount:too_large'],
    ['a fraction', { amount: 1.5 }, 'fields.amount:type'],
    ['a text for a number', { weight: '5' }, 'fields.weight:type'],
    ['a day that does not exist', { due: '2027-02-29' }, 'fields.due:format'],
    ['a range backwards', { stay: '2027-01-06/2027-01-05' }, 'fields.stay:format'],
    ['half a range', { stay: '2027-01-06/' }, 'fields.stay:format'],
    ['an option that is off', { size: 'gone' }, 'fields.size:option'],
    ['an unknown option among others', { extras: ['a', 'z'] }, 'fields.extras:option'],
    ['an option twice', { extras: ['a', 'a'] }, 'fields.extras:option'],
    ['a field that is off', { hidden: 'x' }, 'fields.hidden:not_allowed'],
    ['a field of a type nobody is offered', { orphan: 'x' }, 'fields.orphan:not_allowed'],
    ['a prototype key', { constructor: 'x' }, 'fields.constructor:not_allowed'],
  ];
  it.each([
    ...cases,
    ...custom.map(
      ([name, change, error]) =>
        [name, { fields: { ...valid.fields, ...change } }, error] as (typeof cases)[number],
    ),
  ])('refuses %s, like ajv', (_name, change, error) => {
    // Through JSON, as it travels: what is undefined is missing.
    const values = JSON.parse(JSON.stringify({ ...valid, ...change })) as unknown;
    expect(errors(values)).toEqual([error]);
    expect(second(values)).toBe(false);
  });

  it('asks for fields of the chosen business type only', () => {
    const service = { ...valid, businessType: 'service', fields: { details: 'x' } };
    expect(errors(service)).toEqual([]);
    expect(second(service)).toBe(true);
    const wrong = { ...service, fields: { details: 'x', size: 'small' } };
    expect(errors(wrong)).toEqual(['fields.size:not_allowed']);
    expect(second(wrong)).toBe(false);
    const none = { name: 'A', message: 'B', email: 'a@example.com', fields: { details: 'x' } };
    expect(errors(none)).toEqual([]);
    expect(second(none)).toBe(true);
  });

  it('gives limits with the error', () => {
    expect(validateInquiry(schema, { ...valid, name: 'x'.repeat(201) })).toEqual([
      { field: 'name', code: 'too_long', limit: 200 },
    ]);
  });

  it('is refused as a whole when the values are no object', () => {
    for (const values of [null, [], 'x', 5]) {
      expect(validateInquiry(schema, values)).toHaveLength(1);
      expect(second(values)).toBe(false);
    }
  });
});

describe('inquiry form in GET /site', () => {
  it('lists the fields in order, in the language asked for', () => {
    const form = inquiryForm(full, 'zh', 'en', null);
    expect(inquiryFormSchema.parse(form)).toEqual(form);
    expect(form.fields.map((f) => f.name)).toEqual([
      'name',
      'company',
      'email',
      'phone',
      'country',
      'city',
      'businessType',
      'fields.po',
      'fields.details',
      'fields.amount',
      'fields.weight',
      'fields.due',
      'fields.stay',
      'fields.size',
      'fields.extras',
      'fields.origin',
      'message',
    ]);
    const field = (name: string) => form.fields.find((f) => f.name === name)!;
    // A language without a text shows the primary one.
    expect(field('businessType').options).toEqual([
      { key: 'parts', label: '配件' },
      { key: 'service', label: 'Service' },
    ]);
    expect(field('fields.size')).toMatchObject({
      label: 'Size',
      required: true,
      businessTypes: ['parts'],
      options: [
        { key: 'small', label: '小' },
        { key: 'large', label: 'Large' },
      ],
    });
    expect(field('fields.po')).toMatchObject({ min: 3, max: 10, builtIn: false });
  });

  it('changes its version with the rules, not with the texts', () => {
    const version = (input: InquiriesConfig) => inquiryForm(input, 'en', 'en', null).version;
    const before = version(full);
    expect(version(structuredClone(full))).toBe(before);
    expect(inquiryForm(full, 'zh', 'en', 'site-key').version).toBe(before);
    const relabelled = structuredClone(full);
    relabelled.fields[0]!.label.en = 'Order number';
    expect(version(relabelled)).toBe(before);
    const stricter = structuredClone(full);
    stricter.fields[0]!.required = true;
    expect(version(stricter)).not.toBe(before);
  });

  it('keeps its version when business types, fields or options only change places', () => {
    const version = (input: InquiriesConfig) => inquiryForm(input, 'en', 'en', null).version;
    const before = version(full);
    for (const list of [
      (c: InquiriesConfig) => c.businessTypes,
      (c: InquiriesConfig) => c.fields,
      (c: InquiriesConfig) => c.fields.find((field) => field.key === 'size')!.options,
      (c: InquiriesConfig) => c.fields.find((field) => field.key === 'extras')!.options,
    ]) {
      const moved = structuredClone(full);
      (list(moved) as unknown[]).reverse();
      expect(version(moved)).toBe(before);
    }
    // The form shows them in the new order all the same.
    const moved = structuredClone(full);
    moved.businessTypes.reverse();
    const types = inquiryForm(moved, 'en', 'en', null).fields.find(
      (f) => f.name === 'businessType',
    );
    expect(types!.options.map((option) => option.key)).toEqual(['service', 'parts']);
    const fewer = structuredClone(full);
    fewer.businessTypes[1]!.enabled = false;
    expect(version(fewer)).not.toBe(before);
  });

  it('opens with a business type it offers, or none', () => {
    expect(preselectedBusinessType(full, 'parts')).toBe('parts');
    for (const key of ['old', 'unknown', '', null]) {
      expect(preselectedBusinessType(full, key)).toBeNull();
    }
    const without = structuredClone(full);
    without.builtIn.businessType.enabled = false;
    expect(preselectedBusinessType(without, 'parts')).toBeNull();
  });

  it('has no business type field without business types', () => {
    const form = inquiryForm(config(), 'en', 'en', null);
    expect(form.fields.map((f) => f.name)).toEqual([
      'name',
      'company',
      'email',
      'phone',
      'country',
      'message',
    ]);
    expect(
      validateInquiry(form.schema, { name: 'A', message: 'B', email: 'a@example.com' }),
    ).toEqual([]);
  });

  it('drops the texts of removed languages', () => {
    const left = inquiriesInLanguages(full, (values) =>
      Object.fromEntries(Object.entries(values).filter(([code]) => code === 'zh')),
    );
    expect(left.businessTypes.map((t) => t.name)).toEqual([{ zh: '配件' }, {}, {}]);
    expect(left.fields.find((f) => f.key === 'size')!.options[0]!.label).toEqual({ zh: '小' });
  });
});

describe('reading an HTML form', () => {
  const form = inquiryForm(full, 'en', 'en', null);
  const read = (entries: [string, string][]) => {
    const data = new FormData();
    for (const [name, value] of entries) data.append(name, value);
    return readInquiryValues(form, data);
  };
  const base: [string, string][] = [
    ['name', ' Ada '],
    ['message', 'Hello'],
    ['email', 'ada@example.com'],
    ['fields.details', 'x'],
  ];

  it('makes values the schema takes', () => {
    const values = read([
      ...base.filter(([name]) => name !== 'message'),
      ['company', ''],
      // As browsers post a line break in a text area.
      ['message', 'Hello\r\nthere'],
      ['businessType', 'parts'],
      ['fields.size', 'small'],
      ['fields.amount', '7'],
      ['fields.extras', 'a'],
      ['fields.extras', 'b'],
      ['fields.stay.from', '2027-01-05'],
      ['fields.stay.to', '2027-01-09'],
      ['_gotcha', 'ignored'],
    ]);
    expect(values).toEqual({
      name: 'Ada',
      message: 'Hello\nthere',
      email: 'ada@example.com',
      businessType: 'parts',
      fields: {
        details: 'x',
        size: 'small',
        amount: 7,
        extras: ['a', 'b'],
        stay: '2027-01-05/2027-01-09',
      },
    });
    expect(validateInquiry(form.schema, values)).toEqual([]);
  });

  it('leaves out fields of another business type, and names what is missing', () => {
    const values = read([...base, ['businessType', 'service'], ['fields.size', 'small']]);
    expect(values.fields).toEqual({ details: 'x' });
    expect(inquiryFieldsFor(form, 'service').some((f) => f.name === 'fields.size')).toBe(false);
    expect(validateInquiry(form.schema, read([['name', 'Ada']]))).toEqual([
      { field: 'message', code: 'required' },
      { field: 'email', code: 'required' },
      { field: 'fields.details', code: 'required' },
    ]);
    expect(validateInquiry(form.schema, read([...base, ['fields.weight', 'heavy']]))).toEqual([
      { field: 'fields.weight', code: 'type' },
    ]);
  });
});

it('knows 249 countries', () => {
  expect(new Set(COUNTRY_CODES).size).toBe(249);
  expect(COUNTRY_CODES).toHaveLength(249);
});
