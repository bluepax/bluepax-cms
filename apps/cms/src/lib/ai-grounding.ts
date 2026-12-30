// Which figures and standard numbers of an AI draft have nothing behind them
// (docs/spec/README.md chapter 14, "核实提示"; docs/adr/0077). Fixed rules, no model: the
// figures and standard numbers of a text are read out of it, and each is looked up among
// those of the draft's grounding — the brand facts, the specifications of the catalog items
// and the brief, as they were when the draft was written. What is not there is shown to the
// reviewer. The same code runs in the browser (the editor marks the places while someone
// types) and on the server (the count the review records), so it has no dependency.
//
// A figure is any number written in digits, except what is plainly not a claim: years and
// dates, times, ordinals and numbering, whole numbers from 0 to 10 without a unit of
// measurement, and digits that are part of a designation such as a model number. A figure
// has grounds when the same value stands in the grounding with the same unit; spellings are
// folded (thousands separators, full-width forms, trailing zeros, 万 / 亿 and thousand /
// million / billion, the names and symbols of units in Chinese and English), units are
// never converted, and when either side names no unit the value alone decides.

export type ClaimKind = 'number' | 'standard';

export interface Claim {
  kind: ClaimKind;
  /** What the claim is, however it is written: the name a verification is kept under. */
  key: string;
  /** As written in the text. */
  text: string;
  start: number;
  end: number;
}

/** The figures and standard numbers of a grounding, in the form claims are looked up in. */
export interface GroundingIndex {
  /** Value → the units it stands with; `''` for none. */
  numbers: Record<string, string[]>;
  /** Standard → the years it is cited with. */
  standards: Record<string, string[]>;
}

/** Most verifications kept for one draft, and how long a key may be. */
export const AI_CHECK_LIMITS = { verified: 500, keyLength: 120 } as const;

// ---------------------------------------------------------------------------------------------
// Folding: one character for one, so that positions in the folded text are positions in the
// text as written.

const FOLD: Record<string, string> = {
  '．': '.',
  '％': '%',
  '：': ':',
  '／': '/',
  '－': '-',
  '＋': '+',
  '（': '(',
  '）': ')',
  '＄': '$',
  '￥': '¥',
  '　': ' ',
  '\u00a0': ' ',
  '\u2009': ' ',
  '\u202f': ' ',
  '\t': ' ',
  µ: 'μ',
  '㎡': '²',
  '×': 'x',
};

function fold(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    const code = ch.charCodeAt(0);
    // Full-width digits and Latin letters.
    if ((code >= 0xff10 && code <= 0xff19) || (code >= 0xff21 && code <= 0xff3a)) {
      out += String.fromCharCode(code - 0xfee0);
    } else if (code >= 0xff41 && code <= 0xff5a) {
      out += String.fromCharCode(code - 0xfee0);
    } else out += FOLD[ch] ?? ch;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Units

/** Canonical unit → its other spellings. ASCII spellings are matched as written (`m` ≠ `M`). */
const UNITS: Record<string, string[]> = {
  '%': ['percent', 'pct'],
  '‰': [],
  pp: ['个百分点', '百分点'],
  x: ['倍', 'X', 'times'],
  mm: ['毫米', 'millimeter', 'millimeters', 'millimetre', 'millimetres'],
  cm: ['厘米', '公分', 'centimeter', 'centimeters', 'centimetre', 'centimetres'],
  m: ['米', 'meter', 'meters', 'metre', 'metres'],
  km: ['千米', '公里', 'kilometer', 'kilometers', 'kilometre', 'kilometres'],
  μm: ['um', '微米', 'micron', 'microns'],
  nm: ['纳米'],
  inch: ['inches', '英寸', '″'],
  ft: ['英尺', 'foot', 'feet'],
  mg: ['毫克'],
  g: ['克', 'gram', 'grams'],
  kg: ['千克', '公斤', 'kilogram', 'kilograms', 'kilo', 'kilos'],
  t: ['吨', 'ton', 'tons', 'tonne', 'tonnes'],
  lb: ['lbs', '磅', 'pound', 'pounds'],
  oz: ['盎司'],
  ml: ['mL', '毫升'],
  l: ['L', '升', 'liter', 'liters', 'litre', 'litres'],
  'm³': ['m3', '立方米', '立方'],
  gal: ['加仑', 'gallon', 'gallons'],
  'mm²': ['mm2', '平方毫米'],
  'cm²': ['cm2', '平方厘米'],
  'm²': ['m2', '²', '平方米', '平米', 'sqm'],
  'km²': ['km2', '平方公里', '平方千米'],
  ha: ['公顷', 'hectare', 'hectares'],
  mu: ['亩'],
  ms: ['毫秒'],
  s: ['秒', 'sec', 'secs', 'second', 'seconds'],
  min: ['分钟', 'mins', 'minute', 'minutes'],
  h: ['小时', 'hr', 'hrs', 'hour', 'hours'],
  day: ['天', 'days'],
  week: ['周', '星期', 'weeks'],
  month: ['个月', 'months'],
  year: ['年', 'years', 'yr', 'yrs'],
  '°C': ['℃', '摄氏度'],
  '°F': ['℉', '华氏度'],
  Pa: [],
  kPa: ['千帕'],
  MPa: ['兆帕'],
  bar: [],
  mbar: [],
  psi: ['PSI'],
  V: ['伏', '伏特'],
  kV: ['千伏'],
  mV: ['毫伏'],
  A: ['安培'],
  mA: ['毫安'],
  W: ['瓦', '瓦特'],
  kW: ['KW', '千瓦'],
  MW: ['兆瓦'],
  kWh: ['KWh', 'kW·h', '千瓦时'],
  Wh: ['瓦时'],
  mAh: ['毫安时'],
  Ah: ['安时'],
  Hz: ['赫兹'],
  kHz: ['千赫'],
  MHz: ['兆赫'],
  GHz: [],
  Ω: ['ohm', 'ohms', '欧姆'],
  N: ['牛顿'],
  kN: ['千牛'],
  'N·m': ['Nm', 'N.m', '牛米', '牛·米'],
  rpm: ['RPM', 'r/min', '转/分', '转/分钟', '转每分钟'],
  dB: ['分贝'],
  ppm: ['PPM'],
  lm: ['流明'],
  lx: ['lux', '勒克斯'],
  px: ['像素'],
  dpi: ['DPI'],
  KB: ['kB'],
  MB: [],
  GB: [],
  TB: [],
  kbps: ['Kbps'],
  Mbps: [],
  Gbps: [],
  kcal: ['千卡', '大卡'],
  J: ['焦耳'],
  kJ: ['千焦'],
  usd: ['$', 'US$', 'USD', '美元', '美金', 'dollar', 'dollars'],
  cny: ['¥', 'CNY', 'RMB', '元', '人民币', 'yuan'],
  eur: ['€', 'EUR', '欧元', 'euro', 'euros'],
  gbp: ['£', 'GBP', '英镑'],
};

const UNIT_OF = new Map<string, string>();
for (const [unit, spellings] of Object.entries(UNITS)) {
  UNIT_OF.set(unit, unit);
  for (const spelling of spellings) UNIT_OF.set(spelling, unit);
}
/** Spellings that are not ASCII words, longest first: looked for right at a position. */
const SYMBOL_UNITS = [...UNIT_OF.keys()]
  .filter((spelling) => /[^A-Za-z0-9]/.test(spelling[0]!))
  .sort((a, b) => b.length - a.length);
/** Written-out units read the same in any case (`Hours`, `MINUTES`). */
const WORD_UNIT_OF = new Map([...UNIT_OF].filter(([spelling]) => /^[a-z]{3,}$/.test(spelling)));

const ASCII_UNIT = /^[A-Za-zμΩ][A-Za-zμΩ]*(?:[·.][A-Za-z]+)?[23²³]?/;

interface UnitHit {
  unit: string;
  /** Characters taken, from the position asked about. */
  length: number;
  /** An ASCII word followed the position that is no unit. */
  word?: boolean;
}

function singleUnit(text: string, at: number): UnitHit | null {
  const rest = text.slice(at, at + 24);
  for (const spelling of SYMBOL_UNITS) {
    if (rest.startsWith(spelling)) return { unit: UNIT_OF.get(spelling)!, length: spelling.length };
  }
  if (/^r\/min(?![A-Za-z])/.test(rest)) return { unit: 'rpm', length: 5 };
  const points = /^percentage points?(?![A-Za-z])/i.exec(rest)?.[0];
  if (points) return { unit: 'pp', length: points.length };
  const word = ASCII_UNIT.exec(rest)?.[0];
  if (!word) return null;
  // Longest spelling first: `N.m` before `N`, `m2` before `m`.
  for (let length = word.length; length > 0; length--) {
    const part = word.slice(0, length);
    // A unit ends where its word ends: `min` is no unit inside `minimum`.
    if (/[A-Za-z]/.test(word[length] ?? '') && /[A-Za-z]$/.test(part)) continue;
    const unit = UNIT_OF.get(part) ?? WORD_UNIT_OF.get(part.toLowerCase());
    if (unit) return { unit, length };
  }
  return { unit: '', length: 0, word: true };
}

/** The unit written at a position, compound ones included (`l/min`, `立方米每小时`). */
function unitAt(text: string, at: number): UnitHit | null {
  const first = singleUnit(text, at);
  if (!first || first.unit === '') return first;
  let { unit, length } = first;
  for (;;) {
    const joint = text[at + length];
    if (joint !== '/' && joint !== '每') break;
    const next = singleUnit(text, at + length + 1);
    if (!next || next.unit === '') break;
    unit += `/${next.unit}`;
    length += 1 + next.length;
  }
  return { unit: UNIT_OF.get(unit) ?? unit, length };
}

// ---------------------------------------------------------------------------------------------
// Standards

const STANDARD_BODIES = [
  'ISO/IEC',
  'ISO/TS',
  'ISO/TR',
  'ISO',
  'IEC',
  'EN',
  'GB/T',
  'GB/Z',
  'GBT',
  'GB',
  'ASTM',
  'DIN',
  'JIS',
  'ANSI',
  'UL',
  'BS',
  'IEEE',
  'ASME',
  'API',
  'NFPA',
  'SAE',
  'AS/NZS',
  'CSA',
  'NSF',
  'ETSI',
  'RFC',
  'MIL-STD',
  'JB/T',
  'HG/T',
  'YY/T',
  'QB/T',
  'SJ/T',
  'DL/T',
  'NB/T',
  'SH/T',
  'CJ/T',
  'JG/T',
  'SN/T',
  'YY',
];

const STANDARD = new RegExp(
  `(?<![A-Za-z0-9])(${STANDARD_BODIES.map((body) => body.replace('/', '\\/')).join('|')})` +
    // The number: digits, with a letter before or after and parts joined by `.`, `-` or `/`.
    `[ -]?((?:[A-Z]{1,2} ?)?\\d+[A-Z]?(?:[.\\-/][A-Z]?\\d+[A-Z]?)*)` +
    // The year of the edition.
    `(?::((?:19|20)\\d{2}))?(?![A-Za-z0-9])`,
  'g',
);
/** Ingress protection: `IP67`, `IP 69K`, `IPX7`. */
const IP_RATING = /(?<![A-Za-z0-9])IP ?([0-9X]{2}K?)(?![A-Za-z0-9])/g;

interface Found extends Claim {
  value?: string;
  unit?: string;
  base?: string;
  year?: string;
}

function standardsOf(text: string, folded: string): Found[] {
  const found: Found[] = [];
  for (const match of folded.matchAll(STANDARD)) {
    const body = match[1] === 'GBT' ? 'GB/T' : match[1]!;
    let code = match[2]!.replaceAll(' ', '');
    let year = match[3] ?? '';
    // `GB/T 19001-2016`: the edition's year after a hyphen.
    const tail = year === '' ? /^(.*\d[A-Z]?)-((?:19|20)\d{2})$/.exec(code) : null;
    if (tail) [, code, year] = tail as unknown as [string, string, string];
    const base = `${body} ${code}`;
    const start = match.index;
    const end = start + match[0].length;
    found.push({
      kind: 'standard',
      key: `s:${base}${year ? `:${year}` : ''}`,
      text: text.slice(start, end),
      start,
      end,
      base,
      year,
    });
  }
  for (const match of folded.matchAll(IP_RATING)) {
    const base = `IP${match[1]}`;
    const start = match.index;
    const end = start + match[0].length;
    found.push({
      kind: 'standard',
      key: `s:${base}`,
      text: text.slice(start, end),
      start,
      end,
      base,
      year: '',
    });
  }
  return found;
}

// ---------------------------------------------------------------------------------------------
// What is no claim: dates and periods

const MONTH =
  '(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\\.?';
const YEAR = '(?:19|20)\\d{2}';
const DATES = [
  new RegExp(`${YEAR}[-/.](?:0?[1-9]|1[0-2])(?:[-/.](?:0?[1-9]|[12]\\d|3[01]))?(?!\\d)`, 'g'),
  new RegExp(`(?<!\\d)\\d{1,2}[/.]\\d{1,2}[/.]${YEAR}(?!\\d)`, 'g'),
  new RegExp(`(?<!\\d)${YEAR} ?年(?: ?\\d{1,2} ?月)?(?: ?\\d{1,2} ?[日号])?`, 'g'),
  /(?<!\d)\d{1,2} ?月(?: ?\d{1,2} ?[日号])?/g,
  /(?<!\d)\d{2,4} ?(?:世纪|年代)/g,
  new RegExp(`\\b${MONTH} \\d{1,2}(?:st|nd|rd|th)?(?:,? ${YEAR})?(?!\\d)`, 'g'),
  new RegExp(
    `(?<!\\d)\\d{1,2}(?:st|nd|rd|th)? (?:of )?${MONTH}(?:,? ${YEAR})?(?![A-Za-z0-9])`,
    'g',
  ),
];

/** Words a number right after them only counts or names: `Step 2`, `图 3`. */
const NUMBERING =
  /(?:第|步骤|附录|版本|(?<![\u4e00-\u9fff])(?:见|如|附)?[图表]|Step|Figure|Fig\.|Table|Chapter|Section|Part|Phase|Stage|Item|Option|Appendix|Annex|Version|Top|No\.|#|№) ?$/i;

// ---------------------------------------------------------------------------------------------
// Numbers

const NUMBER = /\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?/g;

const ZH_DIGITS: Record<string, number> = {
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};
const ZH_NUMBER = /^[零〇一二两三四五六七八九十百千点]+/;

/** A number written in Chinese numerals below ten thousand (`三十`, `九十九点五`); null if none. */
function chineseNumber(text: string): number | null {
  const [whole, fraction] = text.split('点') as [string, string | undefined];
  let total = 0;
  let digit = 0;
  let any = false;
  for (const ch of whole) {
    if (ch in ZH_DIGITS) {
      digit = ZH_DIGITS[ch]!;
      any = true;
    } else {
      const scale = ch === '十' ? 10 : ch === '百' ? 100 : ch === '千' ? 1000 : 0;
      if (scale === 0) return null;
      total += (digit === 0 && (scale === 10 || !any) ? 1 : digit) * scale;
      digit = 0;
      any = true;
    }
  }
  total += digit;
  if (!any) return null;
  if (fraction !== undefined) {
    if (fraction === '' || ![...fraction].every((ch) => ch in ZH_DIGITS)) return null;
    total += Number(`0.${[...fraction].map((ch) => ZH_DIGITS[ch]).join('')}`);
  }
  return total;
}

const MULTIPLIERS: [string, number][] = [
  ['万亿', 1e12],
  ['千万', 1e7],
  ['百万', 1e6],
  ['亿', 1e8],
  ['万', 1e4],
  ['千', 1e3],
];
const WORD_MULTIPLIER = /^ ?(thousand|million|billion|trillion)(?![A-Za-z])/i;
const WORD_SCALE: Record<string, number> = {
  thousand: 1e3,
  million: 1e6,
  billion: 1e9,
  trillion: 1e12,
};

/** A currency written before the amount: `$50`, `USD 50`. */
const CURRENCY_BEFORE = /(?:US\$|[$¥€£]|(?:USD|CNY|RMB|EUR|GBP) ?)$/;

const valueText = (value: number) => String(Number(value.toPrecision(12)));

const isLetter = (ch: string | undefined) => ch !== undefined && /[A-Za-z]/.test(ch);
const isDigit = (ch: string | undefined) => ch !== undefined && ch >= '0' && ch <= '9';

function numbersOf(text: string, folded: string, taken: boolean[]): Found[] {
  const found: (Found & { whole: boolean })[] = [];

  // `百分之三十`, `百分之 30`.
  for (const match of folded.matchAll(/百分之 ?/g)) {
    const from = match.index + match[0].length;
    const rest = folded.slice(from, from + 16);
    const zh = ZH_NUMBER.exec(rest)?.[0];
    const digits = zh ? null : /^\d+(?:\.\d+)?/.exec(rest)?.[0];
    const value = zh ? chineseNumber(zh) : digits ? Number(digits) : null;
    if (value === null) continue;
    const end = from + (zh ?? digits!).length;
    for (let i = match.index; i < end; i++) taken[i] = true;
    found.push({
      kind: 'number',
      key: '',
      text: text.slice(match.index, end),
      start: match.index,
      end,
      value: valueText(value),
      unit: '%',
      whole: false,
    });
  }

  for (const match of folded.matchAll(NUMBER)) {
    let start = match.index;
    const numberEnd = start + match[0].length;
    if (taken[start] || taken[numberEnd - 1]) continue;
    const before = folded[start - 1];
    const after = folded[numberEnd];
    // A currency written before the amount: `$50`, `USD 50`.
    const currency = CURRENCY_BEFORE.exec(folded.slice(Math.max(0, start - 4), start))?.[0];
    // Part of a designation: `XR200`, `XR-200`, `COVID-19`.
    if (isLetter(before) && !currency) continue;
    if (/[A-Za-z][A-Za-z0-9]*[-_]$/.test(folded.slice(Math.max(0, start - 16), start))) continue;
    // Versions, addresses and times: `1.2.3`, `10:30`, `3:1`.
    if (after === '.' && isDigit(folded[numberEnd + 1])) continue;
    if (before === '.' && isDigit(folded[start - 2])) continue;
    if (after === ':' && isDigit(folded[numberEnd + 1])) continue;
    if (before === ':' && isDigit(folded[start - 2])) continue;
    // Ordinals and numbering.
    if (/^(?:st|nd|rd|th)(?![A-Za-z])/.test(folded.slice(numberEnd, numberEnd + 3))) continue;
    if (NUMBERING.test(folded.slice(Math.max(0, start - 10), start))) continue;
    if (before === '(' && after === ')') continue;
    const lineStart = /(?:^|\n) *$/.test(folded.slice(Math.max(0, start - 8), start));
    if (lineStart && /^(?:[.)] |、)/.test(folded.slice(numberEnd, numberEnd + 2))) continue;

    const grouped = match[0].includes(',');
    let value = Number(match[0].replaceAll(',', ''));
    let end = numberEnd;
    // `500+`, `500 多家`, `20 余年`.
    if (folded[end] === '+') end++;
    let at = folded[end] === ' ' ? end + 1 : end;
    if (/[多余来]/.test(folded[at] ?? '') && !/^多少/.test(folded.slice(at, at + 2))) at++;

    let unit = '';
    let hit = unitAt(folded, at);
    if (!hit || hit.unit === '') {
      // `3 万吨`, `5 million tons`: a multiplier, and perhaps a unit after it.
      const zh = MULTIPLIERS.find(([word]) => folded.startsWith(word, at));
      const word = zh ? null : WORD_MULTIPLIER.exec(folded.slice(end, end + 12));
      if (zh) {
        value *= zh[1];
        end = at + zh[0].length;
      } else if (word) {
        value *= WORD_SCALE[word[1]!.toLowerCase()]!;
        end += word[0].length;
      }
      if (zh || word) {
        at = folded[end] === ' ' ? end + 1 : end;
        if (/[多余]/.test(folded[at] ?? '')) at++;
        hit = unitAt(folded, at);
      }
    }
    if (hit && hit.unit !== '') {
      unit = hit.unit;
      end = at + hit.length;
    } else if (hit?.word && at === numberEnd) {
      // A letter right behind the digits that is no unit: `5G`, `3D`, `4K`.
      continue;
    }
    if (currency && unit === '') {
      unit = UNIT_OF.get(currency.trim()) ?? '';
      start -= currency.length;
    }
    const whole = Number.isInteger(value);
    // A year on its own, with 年 behind it, or a decade (`1990s`).
    const yearLike = whole && !grouped && value >= 1900 && value <= 2099;
    if (yearLike && (unit === '' || (folded[at] === '年' && unit === 'year'))) continue;
    if (yearLike && at === numberEnd && /^s(?![A-Za-z])/.test(folded.slice(at, at + 2))) continue;
    found.push({
      kind: 'number',
      key: '',
      text: text.slice(start, end),
      start,
      end,
      value: valueText(value),
      unit,
      whole,
    });
  }

  found.sort((a, b) => a.start - b.start);
  // `10–20 mm`, `10 to 20%`: the first number has the unit of the second.
  for (let i = 0; i + 1 < found.length; i++) {
    const [one, next] = [found[i]!, found[i + 1]!];
    if (one.unit !== '' || next.unit === '') continue;
    if (/^ ?(?:[-–—~～]|至|到|to) ?$/.test(folded.slice(one.end, next.start))) one.unit = next.unit;
  }
  return found
    .filter((claim) => !(claim.unit === '' && claim.whole && Number(claim.value) <= 10))
    .map(({ kind, text, start, end, value, unit }) => ({
      kind,
      key: `n:${value}:${unit}`,
      text,
      start,
      end,
      value,
      unit,
    }));
}

/** Every figure and standard number of a text, in the order written. */
function read(text: string): Found[] {
  const folded = fold(text);
  const taken: boolean[] = [];
  const standards = standardsOf(text, folded);
  for (const { start, end } of standards) for (let i = start; i < end; i++) taken[i] = true;
  for (const pattern of DATES) {
    for (const match of folded.matchAll(pattern)) {
      for (let i = match.index; i < match.index + match[0].length; i++) taken[i] = true;
    }
  }
  return [...standards, ...numbersOf(text, folded, taken)].sort((a, b) => a.start - b.start);
}

const claimOf = ({ kind, key, text, start, end }: Found): Claim => ({
  kind,
  key,
  text,
  start,
  end,
});

/** The figures and standard numbers a text states. */
export function claimsOf(text: string): Claim[] {
  return read(text).map(claimOf);
}

/** What the texts of a grounding give grounds for. */
export function groundingIndex(texts: readonly string[]): GroundingIndex {
  const numbers: Record<string, string[]> = {};
  const standards: Record<string, string[]> = {};
  const add = (map: Record<string, string[]>, key: string, entry: string) => {
    const list = (map[key] ??= []);
    if (!list.includes(entry)) list.push(entry);
  };
  for (const text of texts) {
    for (const found of read(text)) {
      if (found.kind === 'number') add(numbers, found.value!, found.unit!);
      else {
        const years = (standards[found.base!] ??= []);
        if (found.year && !years.includes(found.year)) years.push(found.year);
      }
    }
  }
  return { numbers, standards };
}

function grounded(found: Found, index: GroundingIndex): boolean {
  if (found.kind === 'standard') {
    const years = Object.hasOwn(index.standards, found.base!)
      ? index.standards[found.base!]!
      : null;
    return years !== null && (found.year === '' || years.includes(found.year!));
  }
  const units = Object.hasOwn(index.numbers, found.value!) ? index.numbers[found.value!]! : null;
  if (units === null) return false;
  return found.unit === '' || units.includes('') || units.includes(found.unit!);
}

/** The claims of a text that the grounding gives no grounds for. */
export function ungroundedClaims(text: string, index: GroundingIndex): Claim[] {
  return read(text)
    .filter((found) => !grounded(found, index))
    .map(claimOf);
}

// ---------------------------------------------------------------------------------------------
// A post

interface RichNode {
  type?: string;
  text?: string;
  content?: RichNode[];
}

/**
 * The text of every paragraph and heading of a rich text, one entry each. Whatever stands in
 * a line without being text (a line break) is one character, as in the editor's positions.
 */
export function richTextBlocks(doc: unknown): string[] {
  const blocks: string[] = [];
  const walk = (node: RichNode) => {
    if (node.type === 'paragraph' || node.type === 'heading') {
      blocks.push((node.content ?? []).map((child) => child.text ?? '\ufffc').join(''));
      return;
    }
    for (const child of node.content ?? []) walk(child);
  };
  if (doc && typeof doc === 'object') walk(doc as RichNode);
  return blocks;
}

export const AI_CHECK_FIELDS = ['title', 'excerpt', 'keyTakeaways', 'description', 'body'] as const;
export type AiCheckField = (typeof AI_CHECK_FIELDS)[number];

/** What of a post's language is checked. */
export interface CheckedContent {
  title: string;
  excerpt: string;
  keyTakeaways: readonly string[];
  /** The meta description. */
  description: string;
  body: unknown;
}

export type PostClaim = FieldClaim<AiCheckField>;

function contextOf(text: string, claim: Claim): string {
  const from = Math.max(0, claim.start - 30);
  const to = Math.min(text.length, claim.end + 30);
  return `${from > 0 ? '…' : ''}${text.slice(from, to).replaceAll('\ufffc', ' ').trim()}${to < text.length ? '…' : ''}`;
}

/** A claim without grounds, with the fields of the content it stands in. */
export interface FieldClaim<F extends string> {
  kind: ClaimKind;
  key: string;
  /** As written where it first stands. */
  text: string;
  /** The words around its first place. */
  context: string;
  fields: F[];
  /** In how many places it stands. */
  count: number;
}

/**
 * The claims of some texts that a grounding gives no grounds for, one entry per claim however
 * often it is written, in the order of their first places.
 */
export function fieldClaims<F extends string>(
  texts: readonly (readonly [F, string])[],
  index: GroundingIndex,
): FieldClaim<F>[] {
  const claims = new Map<string, FieldClaim<F>>();
  for (const [field, text] of texts) {
    for (const claim of ungroundedClaims(text, index)) {
      const known = claims.get(claim.key);
      if (known) {
        known.count++;
        if (!known.fields.includes(field)) known.fields.push(field);
      } else {
        claims.set(claim.key, {
          kind: claim.kind,
          key: claim.key,
          text: claim.text,
          context: contextOf(text, claim),
          fields: [field],
          count: 1,
        });
      }
    }
  }
  return [...claims.values()];
}

/**
 * The claims of a post's language that its draft's grounding gives no grounds for, one entry
 * per claim however often it is written, in the order of their first places.
 */
export function postClaims(content: CheckedContent, index: GroundingIndex): PostClaim[] {
  return fieldClaims<AiCheckField>(
    [
      ['title', content.title],
      ['excerpt', content.excerpt],
      ...content.keyTakeaways.map((entry) => ['keyTakeaways', entry] as const),
      ['description', content.description],
      ...richTextBlocks(content.body).map((block) => ['body', block] as const),
    ],
    index,
  );
}

/** Whether a string can be the key of a claim, as a verification names it. */
export function isClaimKey(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= AI_CHECK_LIMITS.keyLength &&
    /^(?:n:-?\d+(?:\.\d+)?(?:e[+-]?\d+)?:[^\s:]{0,24}|s:[A-Z][A-Z/-]* ?[A-Z0-9][A-Z0-9./-]*(?::\d{4})?)$/.test(
      value,
    )
  );
}
