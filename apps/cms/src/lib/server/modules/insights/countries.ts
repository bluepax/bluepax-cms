// Country codes between Google Search Console and the CMS (docs/adr/0058). Search Console
// names countries by ISO 3166-1 alpha-3 codes, the dashboards' default country and
// `Intl.DisplayNames` by alpha-2 codes. The CMS stores alpha-2 in capitals; what has no
// alpha-2 code (Google's `zzz` for an unknown region) is stored as `ZZ`.
const PAIRS =
  'AD:AND AE:ARE AF:AFG AG:ATG AI:AIA AL:ALB AM:ARM AO:AGO AQ:ATA AR:ARG AS:ASM AT:AUT AU:AUS ' +
  'AW:ABW AX:ALA AZ:AZE BA:BIH BB:BRB BD:BGD BE:BEL BF:BFA BG:BGR BH:BHR BI:BDI BJ:BEN BL:BLM ' +
  'BM:BMU BN:BRN BO:BOL BQ:BES BR:BRA BS:BHS BT:BTN BV:BVT BW:BWA BY:BLR BZ:BLZ CA:CAN CC:CCK ' +
  'CD:COD CF:CAF CG:COG CH:CHE CI:CIV CK:COK CL:CHL CM:CMR CN:CHN CO:COL CR:CRI CU:CUB CV:CPV ' +
  'CW:CUW CX:CXR CY:CYP CZ:CZE DE:DEU DJ:DJI DK:DNK DM:DMA DO:DOM DZ:DZA EC:ECU EE:EST EG:EGY ' +
  'EH:ESH ER:ERI ES:ESP ET:ETH FI:FIN FJ:FJI FK:FLK FM:FSM FO:FRO FR:FRA GA:GAB GB:GBR GD:GRD ' +
  'GE:GEO GF:GUF GG:GGY GH:GHA GI:GIB GL:GRL GM:GMB GN:GIN GP:GLP GQ:GNQ GR:GRC GS:SGS GT:GTM ' +
  'GU:GUM GW:GNB GY:GUY HK:HKG HM:HMD HN:HND HR:HRV HT:HTI HU:HUN ID:IDN IE:IRL IL:ISR IM:IMN ' +
  'IN:IND IO:IOT IQ:IRQ IR:IRN IS:ISL IT:ITA JE:JEY JM:JAM JO:JOR JP:JPN KE:KEN KG:KGZ KH:KHM ' +
  'KI:KIR KM:COM KN:KNA KP:PRK KR:KOR KW:KWT KY:CYM KZ:KAZ LA:LAO LB:LBN LC:LCA LI:LIE LK:LKA ' +
  'LR:LBR LS:LSO LT:LTU LU:LUX LV:LVA LY:LBY MA:MAR MC:MCO MD:MDA ME:MNE MF:MAF MG:MDG MH:MHL ' +
  'MK:MKD ML:MLI MM:MMR MN:MNG MO:MAC MP:MNP MQ:MTQ MR:MRT MS:MSR MT:MLT MU:MUS MV:MDV MW:MWI ' +
  'MX:MEX MY:MYS MZ:MOZ NA:NAM NC:NCL NE:NER NF:NFK NG:NGA NI:NIC NL:NLD NO:NOR NP:NPL NR:NRU ' +
  'NU:NIU NZ:NZL OM:OMN PA:PAN PE:PER PF:PYF PG:PNG PH:PHL PK:PAK PL:POL PM:SPM PN:PCN PR:PRI ' +
  'PS:PSE PT:PRT PW:PLW PY:PRY QA:QAT RE:REU RO:ROU RS:SRB RU:RUS RW:RWA SA:SAU SB:SLB SC:SYC ' +
  'SD:SDN SE:SWE SG:SGP SH:SHN SI:SVN SJ:SJM SK:SVK SL:SLE SM:SMR SN:SEN SO:SOM SR:SUR SS:SSD ' +
  'ST:STP SV:SLV SX:SXM SY:SYR SZ:SWZ TC:TCA TD:TCD TF:ATF TG:TGO TH:THA TJ:TJK TK:TKL TL:TLS ' +
  'TM:TKM TN:TUN TO:TON TR:TUR TT:TTO TV:TUV TW:TWN TZ:TZA UA:UKR UG:UGA UM:UMI US:USA UY:URY ' +
  'UZ:UZB VA:VAT VC:VCT VE:VEN VG:VGB VI:VIR VN:VNM VU:VUT WF:WLF WS:WSM YE:YEM YT:MYT ZA:ZAF ' +
  'ZM:ZMB ZW:ZWE';

const TO_ALPHA3 = new Map<string, string>();
const TO_ALPHA2 = new Map<string, string>();
for (const pair of PAIRS.split(' ')) {
  const [two, three] = pair.split(':') as [string, string];
  TO_ALPHA3.set(two, three);
  TO_ALPHA2.set(three, two);
}
// Kosovo has no ISO code; Search Console uses the user-assigned ones.
TO_ALPHA2.set('XKK', 'XK');

/** What a country Search Console could not place is stored as. */
export const UNKNOWN_COUNTRY = 'ZZ';
/**
 * Codes a row can carry that are not in the list of countries: the unknown one, and Kosovo's
 * user-assigned code. A panel can be asked for them too.
 */
export const OTHER_COUNTRIES: readonly string[] = [UNKNOWN_COUNTRY, 'XK'];

/** The alpha-3 code Search Console filters by, in lower case; null for a code it has none for. */
export function googleCountry(alpha2: string): string | null {
  return TO_ALPHA3.get(alpha2.toUpperCase())?.toLowerCase() ?? null;
}

/** The alpha-2 code of a country Search Console named; `ZZ` for anything else. */
export function storedCountry(alpha3: string): string {
  return TO_ALPHA2.get(alpha3.toUpperCase()) ?? UNKNOWN_COUNTRY;
}

/** Every alpha-2 code that has an alpha-3 counterpart, for tests. */
export function mappedCountries(): string[] {
  return [...TO_ALPHA3.keys()];
}
