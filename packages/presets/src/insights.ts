// The `insights` section of the instance configuration (docs/spec/README.md chapter 3, "运营";
// chapter 14, "看板"; docs/adr/0055): what the dashboards of the insights module are set up with
// and a config file can rebuild. Credentials of data sources and monitoring engines are not
// configuration: they are entered in the admin and stored encrypted. The brand terms are the
// site's (`site.brandTerms`); the dashboards keep no list of their own.
import { z } from 'zod';

/**
 * ISO 3166-1 alpha-2 codes of countries and regions, in alphabetical order. Their names come
 * from `Intl.DisplayNames` in the language of whoever reads them.
 */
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

const KNOWN_COUNTRIES = new Set(COUNTRY_CODES);

/** A country code in its stored form (capitals), or null if it is not one. */
export function countryCode(value: string): string | null {
  const code = value.trim().toUpperCase();
  return KNOWN_COUNTRIES.has(code) ? code : null;
}

/** Ranges of days the dashboards can show; the first is the widest. */
export const INSIGHTS_RANGES = [7, 28, 90] as const;
export type InsightsRange = (typeof INSIGHTS_RANGES)[number];
export const DEFAULT_INSIGHTS_RANGE: InsightsRange = 28;

/** Host names an admin may add to the built-in list of AI assistants (chapter 14). */
export const AI_SOURCES_MAX = 50;

/** Competitor terms of citation monitoring (chapter 14; docs/adr/0060). */
export const COMPETITORS_MAX = 20;
export const COMPETITOR_MAX_LENGTH = 100;

/** How often citation monitoring runs, and the days between two runs. */
export const MONITORING_FREQUENCIES = ['weekly', 'biweekly', 'monthly'] as const;
export type MonitoringFrequency = (typeof MONITORING_FREQUENCIES)[number];
export const DEFAULT_MONITORING_FREQUENCY: MonitoringFrequency = 'weekly';
export const MONITORING_DAYS: Record<MonitoringFrequency, number> = {
  weekly: 7,
  biweekly: 14,
  monthly: 30,
};
/** The highest monthly cost limit one can enter, in US dollars. */
export const MONTHLY_LIMIT_MAX = 10_000;

/**
 * A host name as the AI referral panel compares it with GA4's session source: lower case,
 * without a scheme, a path or a leading `www.`; null if it is not a host name.
 */
export function aiSourceHost(value: string): string | null {
  const bare = value
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '');
  // Cut at the first separator by position: a pattern ending in `.*$` is tried again from every
  // separator when the value holds a line break, which takes quadratic time on a long value.
  const end = bare.search(/[/?#]/);
  const host = (end === -1 ? bare : bare.slice(0, end)).replace(/^www\./, '');
  return /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host)
    ? host
    : null;
}

export const insightsConfigSchema = z
  .strictObject({
    /**
     * The country or region the dashboards start with: the default filter of the search
     * performance and the place citation monitoring asks from. Empty: all countries.
     */
    defaultCountry: z
      .string()
      .transform((value, ctx) => {
        if (value.trim() === '') return '';
        const code = countryCode(value);
        if (code === null) {
          ctx.addIssue({
            code: 'custom',
            message: 'must be an ISO 3166-1 alpha-2 code such as US, or empty',
          });
          return z.NEVER;
        }
        return code;
      })
      .default(''),
    /**
     * Host names of AI assistants the AI referral panel counts on top of the built-in list
     * (docs/adr/0059): a session whose source is one of them, or a subdomain of one.
     */
    aiSources: z
      .array(z.string())
      .max(AI_SOURCES_MAX)
      .transform((values, ctx) => {
        const hosts: string[] = [];
        for (const [index, value] of values.entries()) {
          const host = aiSourceHost(value);
          if (host === null) {
            ctx.addIssue({
              code: 'custom',
              path: [index],
              message: 'must be a host name such as chat.example.com',
            });
            return z.NEVER;
          }
          if (!hosts.includes(host)) hosts.push(host);
        }
        return hosts;
      })
      .default([]),
    /**
     * Names of competitors citation monitoring looks for in the engines' answers (chapter 14;
     * docs/adr/0060), judged the way the brand terms are.
     */
    competitors: z
      .array(z.string())
      .max(COMPETITORS_MAX)
      .transform((values, ctx) => {
        const terms: string[] = [];
        for (const [index, value] of values.entries()) {
          const term = value.trim().replace(/\s+/g, ' ');
          if (term === '' || term.length > COMPETITOR_MAX_LENGTH) {
            ctx.addIssue({
              code: 'custom',
              path: [index],
              message: `must be 1 to ${COMPETITOR_MAX_LENGTH} characters`,
            });
            return z.NEVER;
          }
          if (!terms.some((known) => known.toLowerCase() === term.toLowerCase())) terms.push(term);
        }
        return terms;
      })
      .default([]),
    /**
     * How often citation monitoring asks the engines and how much it may cost a month
     * (docs/adr/0060). Without a limit it does not run.
     */
    monitoring: z
      .strictObject({
        frequency: z.enum(MONITORING_FREQUENCIES).default(DEFAULT_MONITORING_FREQUENCY),
        /** US dollars per UTC month, in whole cents; null: not set. */
        monthlyLimit: z
          .number()
          .positive()
          .max(MONTHLY_LIMIT_MAX)
          .transform((value) => Math.round(value * 100) / 100)
          .refine((value) => value > 0, 'must be at least 0.01')
          .nullable()
          .default(null),
      })
      .prefault({}),
  })
  .prefault({});

export type InsightsConfig = z.output<typeof insightsConfigSchema>;
