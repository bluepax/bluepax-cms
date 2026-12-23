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
  })
  .prefault({});

export type InsightsConfig = z.output<typeof insightsConfigSchema>;
