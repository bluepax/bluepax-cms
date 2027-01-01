// The CSV export of the inquiries (docs/spec/README.md chapter 11; docs/adr/0044): every inquiry of
// the list's filter with its attribution and custom fields, the ones no longer in the form
// included. UTF-8 with a byte order mark, so Excel reads it as such. Visitors wrote most of it:
// a cell that a spreadsheet would take for a formula starts with an apostrophe.
import { schema, type Executor } from '@bluepax/db';
import type { InquiriesConfig } from '@bluepax/presets';
import { sql } from 'drizzle-orm';
import { CLICK_IDS } from '@bluepax/cms-client';
import { textIn } from './form.ts';
import { exportRows, type InquiryFilter, type InquiryRow } from './inquiries.ts';
import { valueText } from './values.ts';

/** One cell; texts of a visitor are never formulas, numbers of number fields stay numbers. */
export function csvCell(value: string | number): string {
  if (typeof value === 'number') return String(value);
  // Spreadsheets skip leading spaces and take full-width signs for the plain ones.
  const safe = /^\s*[=+\-@＝＋－＠]|^[\t\r\n]/.test(value) ? `'${value}` : value;
  return /[",\r\n;]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

const line = (cells: (string | number)[]) => `${cells.map(csvCell).join(',')}\r\n`;

/** `2027-01-05 14:03:22` in a time zone. */
function localTime(value: Date, timeZone: string): string {
  return value.toLocaleString('sv-SE', { timeZone });
}

export interface ExportOptions {
  config: InquiriesConfig;
  primary: string;
  /** Zone of the times and of the days of the filter: the one of whoever exports. */
  timeZone: string;
  /** Include the visitor's address and browser (admins). */
  technical: boolean;
  /** Headers and status names in the language of the admin. */
  label: (column: string) => string;
}

type Row = InquiryRow & { assignee: string | null };

function columns(options: ExportOptions): [string, (row: Row) => string | number][] {
  const { config, primary, timeZone, label } = options;
  const typeName = (key: string) => {
    const type = config.businessTypes.find((entry) => entry.key === key);
    return type ? textIn(type.name, primary, primary, key) : key;
  };
  return [
    ['id', (r) => r.id],
    ['created', (r) => localTime(r.createdAt, timeZone)],
    ['status', (r) => label(`status_${r.status}`)],
    ['assignee', (r) => r.assignee ?? ''],
    ['name', (r) => r.name],
    ['company', (r) => r.company],
    ['email', (r) => r.email],
    ['phone', (r) => r.phone],
    ['country', (r) => r.country],
    ['city', (r) => r.city],
    ['business_type', (r) => typeName(r.businessType)],
    ['message', (r) => r.message],
    ['item', (r) => [r.catalogItem?.model, r.catalogItem?.name].filter(Boolean).join(' ')],
    ['office', (r) => r.office?.name ?? ''],
    ['entity', (r) => r.legalEntity?.name ?? ''],
    ['locale', (r) => r.locale],
    ['source_url', (r) => r.sourceUrl],
    ['landing_url', (r) => r.landingUrl],
    ['referrer', (r) => r.referrerDomain],
    ['utm_source', (r) => r.utmSource],
    ['utm_medium', (r) => r.utmMedium],
    ['utm_campaign', (r) => r.utmCampaign],
    ['utm_term', (r) => r.utmTerm],
    ['utm_content', (r) => r.utmContent],
    ...CLICK_IDS.map((name): [string, (row: Row) => string] => [
      name,
      (r) => r.clickIds[name] ?? '',
    ]),
    ['turnstile', (r) => label(`turnstile_${r.turnstile}`)],
    ...(options.technical
      ? ([
          ['client_ip', (r) => r.clientIp],
          ['user_agent', (r) => r.userAgent],
        ] as [string, (row: Row) => string][])
      : []),
  ];
}

/** Keys of custom fields that inquiries have values of but the definition no longer knows. */
async function unknownFields(db: Executor, config: InquiriesConfig): Promise<string[]> {
  const { rows } = await db.execute<{ key: string }>(
    sql`select distinct jsonb_object_keys(${schema.inquiries.fields}) as key from ${schema.inquiries} order by key`,
  );
  const known = new Set(config.fields.map((field) => field.key));
  return rows.map((row) => row.key).filter((key) => !known.has(key));
}

/** The export, in pieces as it is read. */
export async function* exportCsv(
  db: Executor,
  filter: InquiryFilter,
  options: ExportOptions,
): AsyncGenerator<string> {
  const { config, primary } = options;
  const fixed = columns(options);
  const custom = [
    ...config.fields.map((field) => ({ key: field.key, field })),
    ...(await unknownFields(db, config)).map((key) => ({ key, field: undefined })),
  ];
  yield `\uFEFF${line([
    ...fixed.map(([name]) =>
      name === 'created' ? `${options.label(name)} (${options.timeZone})` : options.label(name),
    ),
    ...custom.map(({ key, field }) =>
      field ? `${textIn(field.label, primary, primary, key)} (${key})` : key,
    ),
  ])}`;
  for await (const rows of exportRows(db, filter, options.timeZone)) {
    yield rows
      .map((row) =>
        line([
          ...fixed.map(([, read]) => read(row)),
          ...custom.map(({ key, field }) => {
            const value = Object.hasOwn(row.fields, key) ? row.fields[key] : '';
            return typeof value === 'number' ? value : valueText(field, value, primary);
          }),
        ]),
      )
      .join('');
  }
}
