// Turns the forms of the inquiries pages into service inputs. Validation happens in the
// services; these helpers only read fields.
import type { InquiryFieldType } from '@bluepax/presets';
import { all, checked, integer, lines, localizedText, numberOrNull, text } from '../site/forms.ts';
import type {
  BusinessTypeInput,
  FieldInput,
  FormSettingsInput,
  TurnstileInput,
} from './definitions.ts';
import type { DefaultRuleInput, RuleInput } from './routing.ts';

/**
 * Rows of a key, a name per content language and a switch: `<name>Key`, `<name>Label.<language>`
 * and `<name>Enabled` (`1` or `0`, since an unticked checkbox sends nothing).
 */
function rows(form: FormData, name: string, languages: readonly string[]) {
  const labels = languages.map((code) => [code, all(form, `${name}Label.${code}`)] as const);
  const enabled = all(form, `${name}Enabled`);
  return all(form, `${name}Key`).map((key, index) => ({
    key,
    label: Object.fromEntries(
      labels.flatMap(([code, values]) => (values[index] ? [[code, values[index]]] : [])),
    ),
    enabled: enabled[index] === '1',
  }));
}

export function businessTypesInput(
  form: FormData,
  languages: readonly string[],
): BusinessTypeInput[] {
  return rows(form, 'type', languages).map(({ key, label, enabled }) => ({
    key,
    name: label,
    enabled,
  }));
}

export function fieldInput(form: FormData, languages: readonly string[]): FieldInput {
  return {
    key: text(form, 'key'),
    // The configuration refuses anything but its types.
    type: text(form, 'type') as InquiryFieldType,
    label: localizedText(form, 'label', languages),
    hint: localizedText(form, 'hint', languages),
    required: checked(form, 'required'),
    enabled: checked(form, 'enabled'),
    options: rows(form, 'option', languages),
    min: numberOrNull(form, 'min'),
    max: numberOrNull(form, 'max'),
    integer: checked(form, 'integer'),
    businessTypes: all(form, 'businessTypes').filter(Boolean),
  };
}

export function formSettingsInput(form: FormData): FormSettingsInput {
  const field = (name: string) => ({
    enabled: checked(form, `${name}.enabled`),
    required: checked(form, `${name}.enabled`) && checked(form, `${name}.required`),
  });
  return {
    builtIn: {
      company: field('company'),
      email: field('email'),
      phone: field('phone'),
      country: field('country'),
      city: field('city'),
      businessType: field('businessType'),
    },
    rateLimit: {
      max: integer(form, 'rateLimit.max'),
      windowMinutes: integer(form, 'rateLimit.windowMinutes'),
    },
  };
}

export function turnstileInput(form: FormData): TurnstileInput {
  return { siteKey: text(form, 'turnstileSiteKey'), secret: text(form, 'turnstileSecret') };
}

export function defaultRuleInput(form: FormData): DefaultRuleInput {
  return {
    legalEntityId: text(form, 'legalEntityId') || null,
    toAdmins: checked(form, 'toAdmins'),
    emails: lines(form, 'emails'),
    userIds: all(form, 'userIds').filter(Boolean),
  };
}

/** `looksAt` is the condition, with the field's key for the condition `field`: `field:<key>`. */
export function ruleInput(form: FormData): RuleInput {
  const [condition = '', fieldKey = ''] = text(form, 'looksAt').split(':', 2);
  return {
    condition,
    fieldKey: condition === 'field' ? fieldKey : '',
    values: all(form, 'values').filter(Boolean),
    ...defaultRuleInput(form),
  };
}
