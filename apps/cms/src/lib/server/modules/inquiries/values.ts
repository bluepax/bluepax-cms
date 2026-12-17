// The values of custom fields as texts, for the admin and the export (docs/adr/0044). Labels
// come from the current definition, which keeps every field and option that inquiries use; what
// it does not know (after a rebuild from a configuration file) is shown by its key.
import type { InquiriesConfig } from '@bluepax/presets';
import { textIn } from './form.ts';

export interface FieldValue {
  key: string;
  label: string;
  /** Country codes are left to the reader's side, which names them. */
  type: string;
  text: string;
  /** The field is no longer in the form. */
  retired: boolean;
}

export function valueText(
  field: InquiriesConfig['fields'][number] | undefined,
  value: unknown,
  primary: string,
): string {
  const one = (item: unknown): string => {
    const option = field?.options.find((entry) => entry.key === item);
    if (option) return textIn(option.label, primary, primary, option.key);
    if (item === null || item === undefined) return '';
    return typeof item === 'object' ? JSON.stringify(item) : String(item);
  };
  if (Array.isArray(value)) return value.map(one).join(', ');
  if (field?.type === 'dateRange' && typeof value === 'string') return value.replace('/', ' – ');
  return one(value);
}

/** The custom fields an inquiry has values of: in the order of the form, unknown ones last. */
export function fieldValues(
  config: InquiriesConfig,
  values: Record<string, unknown>,
  primary: string,
): FieldValue[] {
  const known = config.fields
    .filter((field) => Object.hasOwn(values, field.key))
    .map((field) => ({
      key: field.key,
      label: textIn(field.label, primary, primary, field.key),
      type: field.type as string,
      text: valueText(field, values[field.key], primary),
      retired: !field.enabled,
    }));
  const unknown = Object.entries(values)
    .filter(([key]) => !config.fields.some((field) => field.key === key))
    .map(([key, value]) => ({
      key,
      label: key,
      type: 'text',
      text: valueText(undefined, value, primary),
      retired: true,
    }));
  return [...known, ...unknown];
}
