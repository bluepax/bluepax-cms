// The HTML of the inquiry form: what a screen reader gets to know about each field, and the
// parts visitors do not see (docs/adr/0046).
import type { InquiryFieldError, InquiryForm as Form, Site } from '@bluepax/cms-client';
import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import { TRAP, TURNSTILE_MARK, turnstileLanguage } from './inquiry.ts';

vi.mock('$app/state', () => ({
  page: { url: new URL('https://www.example.test/en/contact'), route: { id: '/[...path]' } },
}));
const { default: InquiryForm } = await import('./components/InquiryForm.svelte');

type Field = Form['fields'][number];
const field = (name: string, change: Partial<Field> = {}): Field => ({
  name,
  builtIn: false,
  type: 'text',
  label: name,
  hint: '',
  required: false,
  options: [],
  min: null,
  max: null,
  integer: false,
  businessTypes: [],
  ...change,
});
const option = (key: string) => ({ key, label: key.toUpperCase() });
const fields = [
  field('fields.plain', { required: true }),
  field('fields.hinted', { hint: 'On the type plate' }),
  field('fields.sizes', {
    type: 'multiSelect',
    required: true,
    hint: 'All that apply',
    options: [option('s'), option('m')],
  }),
  field('fields.stay', { type: 'dateRange', required: true }),
  field('fields.serial', { required: true, businessTypes: ['parts'] }),
  field('fields.grade', {
    type: 'select',
    required: true,
    businessTypes: ['parts'],
    options: [option('a')],
  }),
];

function html(
  locale = 'en',
  errors: InquiryFieldError[] = [],
  submissionId?: string,
  siteKey: string | null = null,
): string {
  const site = { locale, inquiryForm: { version: 'v', turnstileSiteKey: siteKey, fields } };
  const { body } = render(InquiryForm, {
    props: { site: site as unknown as Site, errors, submissionId },
  });
  // Without the comments Svelte puts between the parts.
  const [first, ...rest] = body.split('<!--');
  const parts = rest.map((piece) => piece.slice(piece.indexOf('-->') + 3));
  return [first, ...parts].join('').replace(/\s+/g, ' ');
}
/** The markup of one field, up to the next one. */
const part = (body: string, name: string) =>
  body.split(`data-field="${name}"`)[1]!.split('data-field=')[0]!;
const attribute = (markup: string, name: string) =>
  new RegExp(` ${name}="([^"]*)"`).exec(markup)?.[1];

describe('inquiry form', () => {
  it('has the Turnstile widget speak the page’s language', () => {
    expect(html()).not.toContain('cf-turnstile');
    const widget = (locale: string) =>
      html(locale, [], undefined, '1x00000000000000000000AA').split(TURNSTILE_MARK)[1]!;
    expect(attribute(widget('zh-CN'), 'data-language')).toBe('zh-cn');
    expect(attribute(widget('en'), 'data-language')).toBe('en');
    expect(attribute(widget('en'), 'data-sitekey')).toBe('1x00000000000000000000AA');
  });

  it('names a language Turnstile has, or leaves the choice to the browser', () => {
    const cases: Record<string, string> = {
      en: 'en',
      'en-US': 'en-us',
      'en-GB': 'en',
      'zh-CN': 'zh-cn',
      zh: 'zh-cn',
      'zh-Hans': 'zh-cn',
      'zh-SG': 'zh-cn',
      'zh-TW': 'zh-tw',
      'zh-HK': 'zh-tw',
      'zh-Hant': 'zh-tw',
      'zh-Hant-MO': 'zh-tw',
      'pt-BR': 'pt-br',
      'pt-PT': 'pt',
      'de-AT': 'de',
      ar: 'ar',
      'ar-SA': 'ar',
      ja: 'ja',
      no: 'nb',
      'nb-NO': 'nb-no',
      nn: 'nb',
      tlh: 'tlh',
      // Languages the widget does not speak.
      ca: 'auto',
      'bn-BD': 'auto',
      '': 'auto',
    };
    for (const [locale, language] of Object.entries(cases)) {
      expect(turnstileLanguage(locale), locale).toBe(language);
    }
  });

  it('says which fields are required, also where the browser does not check it', () => {
    const body = html();
    expect(part(body, 'fields.plain')).toMatch(/<input[^>]* required/);
    for (const name of ['fields.serial', 'fields.grade']) {
      const markup = part(body, name);
      expect(markup, name).toContain('aria-required="true"');
      expect(markup, name).not.toMatch(/<(input|select)[^>]* required/);
    }
    for (const name of ['fields.sizes', 'fields.stay']) {
      expect(/<legend>(.*?)<\/legend>/.exec(part(body, name))![1], name).toContain('(required)');
      expect(part(html('zh-CN'), name)).toContain('(必填)');
    }
    expect(part(body, 'fields.hinted')).not.toContain('required');
  });

  it('ties hints and errors to their inputs', () => {
    const errors = ['fields.plain', 'fields.hinted', 'fields.sizes', 'fields.stay'].map(
      (name): InquiryFieldError => ({ field: name, code: 'required' }),
    );
    const body = html('en', errors);
    for (const { field: name } of errors) {
      const markup = part(body, name);
      const ids = attribute(markup, 'aria-describedby')!.split(' ');
      expect(ids.length, name).toBe(['fields.hinted', 'fields.sizes'].includes(name) ? 2 : 1);
      for (const id of ids) expect(markup, name).toMatch(new RegExp(`<p[^>]* id="${id}"`));
      const inputs = markup.match(/<input[^>]*>/g)!;
      expect(
        inputs.every((input) => input.includes('aria-invalid="true"')),
        name,
      ).toBe(true);
    }
    const fine = part(html(), 'fields.hinted');
    expect(attribute(fine, 'aria-describedby')).toMatch(/-hint$/);
    expect(fine).not.toContain('aria-invalid');
    expect(attribute(part(html(), 'fields.plain'), 'aria-describedby')).toBeUndefined();
  });

  it('numbers every form, and keeps the number when it is shown again', () => {
    const number = (body: string) => /name="submissionId" value="([^"]+)"/.exec(body)?.[1];
    expect(number(html())).toMatch(/^[0-9a-f-]{36}$/);
    expect(number(html())).not.toBe(number(html()));
    expect(number(html('en', [], 'the-same'))).toBe('the-same');
  });

  it('has a trap that nothing fills in for a person', () => {
    const input = html()
      .match(/<input[^>]*>/g)!
      .find((tag) => tag.includes(`name="${TRAP}"`))!;
    expect(input).toContain('autocomplete="off"');
    expect(input).toContain('tabindex="-1"');
    expect(TRAP).not.toMatch(/name|mail|phone|tel|address|city|company|organi|url|web|site/i);
  });
});
