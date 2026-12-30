// The brand fact library (docs/spec/README.md chapter 14, "品牌事实库"; docs/adr/0075): what
// AI writing may state as fact about the brand. Two kinds of facts: those somebody wrote here
// ("name + text", in one of five groups, one text whatever the content language) and those
// the site already knows (the site itself, the legal entities and their locations, the
// regions and offices, the catalog's brands), brought along without retyping and switched
// off per kind. Beside them the words a translation leaves as they are.
// Whoever may use AI maintains it (`ai.use`). Later steps read it through `readBrandFacts`
// and `readKeepTerms`; nothing here calls a model.
import { schema, type Database, type Executor, type Localized } from '@bluepax/db';
import {
  AI_FACT_GROUPS,
  AI_FACT_LIMITS,
  AI_FACT_SOURCES,
  aiFactsConfigSchema,
  type AiFactGroup,
  type AiFactSource,
  type AiPromptLanguage,
} from '@bluepax/presets';
import { asc, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { audit } from '../../audit.ts';
import { enabledOptionalModules, instanceSettings } from '../../instance.ts';
import { brandsEnabled } from '../catalog/common.ts';
import type { Actor } from '../site/settings.ts';
import {
  AI_FACTS_KEY,
  readStoredFacts,
  writeStoredFacts,
  type StoredFact,
  type StoredFacts,
} from './library-seeds.ts';

export { AI_FACT_GROUPS, AI_FACT_LIMITS, AI_FACT_SOURCES };
export type { StoredFact, StoredFacts };

/** Facts one kind of site data may bring along; what is beyond stays out and the page says so. */
export const AUTO_FACTS_PER_SOURCE = 50;

const lock = (tx: Executor) => tx.execute(sql`select pg_advisory_xact_lock(hashtext('ai.facts'))`);

export type FactsProblem =
  | 'not_found'
  | 'invalid_group'
  | 'name_required'
  | 'name_too_long'
  | 'text_required'
  | 'text_too_long'
  | 'too_many_facts'
  | 'total_too_long'
  | 'too_many_terms'
  | 'term_too_long';

/** A request the fact library's page turns into a message. */
export class AiFactsError extends Error {
  override name = 'AiFactsError';
  readonly code: FactsProblem;
  constructor(code: FactsProblem) {
    super(code);
    this.code = code;
  }
}

const refuse = (code: FactsProblem): never => {
  throw new AiFactsError(code);
};

const isGroup = (value: string): value is AiFactGroup =>
  (AI_FACT_GROUPS as readonly string[]).includes(value);

/** One line: line breaks and runs of spaces in a name become a single space. */
const oneLine = (value: string) => value.replace(/\s+/g, ' ').trim();
/** A text keeps its lines; line ends are unified and the ends trimmed. */
const tidy = (value: string) => value.replace(/\r\n?/g, '\n').trim();

function checkLibrary(library: StoredFacts): void {
  if (library.entries.length > AI_FACT_LIMITS.entries) refuse('too_many_facts');
  const total = library.entries.reduce((sum, entry) => sum + entry.text.length, 0);
  if (total > AI_FACT_LIMITS.totalLength) refuse('total_too_long');
  // The same rules a config file is held to: what is stored can always be exported.
  aiFactsConfigSchema.parse({
    sources: library.sources,
    entries: library.entries.map(({ group, name, text }) => ({ group, name, text })),
    keepTerms: library.keepTerms,
  });
}

export interface FactInput {
  /** Empty: a new fact, added at the end of its group. */
  id: string;
  group: string;
  name: string;
  text: string;
}

/** Adds a fact or changes one. A fact that moves to another group goes to that group's end. */
export async function saveFact(db: Database, input: FactInput, actor: Actor): Promise<StoredFact> {
  if (!isGroup(input.group)) refuse('invalid_group');
  const fact = {
    group: input.group as AiFactGroup,
    name: oneLine(input.name),
    text: tidy(input.text),
  };
  if (fact.name === '') refuse('name_required');
  if (fact.name.length > AI_FACT_LIMITS.nameLength) refuse('name_too_long');
  if (fact.text === '') refuse('text_required');
  if (fact.text.length > AI_FACT_LIMITS.textLength) refuse('text_too_long');
  return db.transaction(async (tx) => {
    await lock(tx);
    const library = await readStoredFacts(tx);
    let saved: StoredFact;
    if (input.id === '') {
      saved = { id: randomUUID(), ...fact };
      library.entries.push(saved);
    } else {
      const index = library.entries.findIndex((entry) => entry.id === input.id);
      if (index < 0) refuse('not_found');
      saved = { id: input.id, ...fact };
      if (library.entries[index]!.group === fact.group) library.entries[index] = saved;
      else {
        library.entries.splice(index, 1);
        library.entries.push(saved);
      }
    }
    checkLibrary(library);
    await writeStoredFacts(tx, library);
    await audit(tx, {
      action: input.id === '' ? 'ai.fact_create' : 'ai.fact_update',
      actorId: actor.id,
      targetType: 'ai_fact',
      targetId: saved.id,
      details: { group: saved.group, name: saved.name },
      ip: actor.ip,
    });
    return saved;
  });
}

export async function removeFact(db: Database, id: string, actor: Actor): Promise<void> {
  await db.transaction(async (tx) => {
    await lock(tx);
    const library = await readStoredFacts(tx);
    const fact = library.entries.find((entry) => entry.id === id);
    if (!fact) return refuse('not_found');
    library.entries = library.entries.filter((entry) => entry.id !== id);
    await writeStoredFacts(tx, library);
    await audit(tx, {
      action: 'ai.fact_delete',
      actorId: actor.id,
      targetType: 'ai_fact',
      targetId: id,
      details: { group: fact.group, name: fact.name },
      ip: actor.ip,
    });
  });
}

/** Moves a fact one place up or down among the facts of its group; at the edge nothing moves. */
export async function moveFact(
  db: Database,
  id: string,
  direction: 'up' | 'down',
  actor: Actor,
): Promise<void> {
  await db.transaction(async (tx) => {
    await lock(tx);
    const library = await readStoredFacts(tx);
    const index = library.entries.findIndex((entry) => entry.id === id);
    if (index < 0) return refuse('not_found');
    const fact = library.entries[index]!;
    const peers = library.entries
      .map((entry, at) => ({ entry, at }))
      .filter(({ entry }) => entry.group === fact.group);
    const place = peers.findIndex(({ at }) => at === index);
    const other = peers[direction === 'up' ? place - 1 : place + 1];
    if (!other) return;
    library.entries[index] = other.entry;
    library.entries[other.at] = fact;
    await writeStoredFacts(tx, library);
    await audit(tx, {
      action: 'ai.fact_move',
      actorId: actor.id,
      targetType: 'ai_fact',
      targetId: id,
      details: { group: fact.group, name: fact.name, direction },
      ip: actor.ip,
    });
  });
}

/** Which kinds of site data the library brings along. */
export async function saveFactSources(
  db: Database,
  on: readonly string[],
  actor: Actor,
): Promise<StoredFacts['sources']> {
  return db.transaction(async (tx) => {
    await lock(tx);
    const library = await readStoredFacts(tx);
    const before = library.sources;
    const sources = Object.fromEntries(
      AI_FACT_SOURCES.map((source) => [source, on.includes(source)]),
    ) as StoredFacts['sources'];
    const changed = AI_FACT_SOURCES.filter((source) => before[source] !== sources[source]);
    if (changed.length > 0) {
      await writeStoredFacts(tx, { ...library, sources });
      await audit(tx, {
        action: 'ai.fact_sources',
        actorId: actor.id,
        targetType: 'settings',
        targetId: AI_FACTS_KEY,
        details: { ...sources },
        ip: actor.ip,
      });
    }
    return sources;
  });
}

/** The words a translation leaves alone: one per line as typed; doubles are dropped. */
export async function saveKeepTerms(
  db: Database,
  input: { auto: boolean; text: string },
  actor: Actor,
): Promise<StoredFacts['keepTerms']> {
  const typed = input.text.split(/\r?\n/).map(oneLine).filter(Boolean);
  if (typed.some((term) => term.length > AI_FACT_LIMITS.keepTermLength)) refuse('term_too_long');
  // Doubles go first (the schema drops them the same way), so a hundred different words fit.
  const seen = new Set<string>();
  const terms = typed.filter((term) => {
    const key = term.normalize('NFKC').toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (terms.length > AI_FACT_LIMITS.keepTerms) refuse('too_many_terms');
  return db.transaction(async (tx) => {
    await lock(tx);
    const library = await readStoredFacts(tx);
    const keepTerms = { auto: input.auto, terms };
    const before = library.keepTerms;
    if (before.auto !== keepTerms.auto || before.terms.join('\n') !== terms.join('\n')) {
      await writeStoredFacts(tx, { ...library, keepTerms });
      await audit(tx, {
        action: 'ai.keep_terms',
        actorId: actor.id,
        targetType: 'settings',
        targetId: AI_FACTS_KEY,
        details: { auto: keepTerms.auto, terms: terms.length },
        ip: actor.ip,
      });
    }
    return keepTerms;
  });
}

// ---------------------------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------------------------

export interface BrandFact {
  name: string;
  text: string;
}

export interface BrandFactSection {
  /** A group of hand-written facts or a kind of site data. */
  key: AiFactGroup | AiFactSource;
  kind: 'manual' | 'auto';
  /** In the language asked for (`labels`). */
  label: string;
  facts: BrandFact[];
  /** Site data had more than the library brings along. */
  truncated: boolean;
}

export interface BrandFacts {
  /** Only sections that have facts: the site's data first, then the groups in their order. */
  sections: BrandFactSection[];
  /** The same as one text, ready for a prompt's `{{facts}}`; empty when there are none. */
  text: string;
}

/** The names of the sections and of the facts made from site data, per prompt language. */
const LABELS = {
  zh: {
    site: '站点',
    legal: '法律主体与地点',
    regions: '区域与分部',
    brands: '目录中的品牌',
    brand: '品牌与公司',
    services: '服务范围',
    products: '产品与技术',
    standards: '认证与标准',
    other: '其他',
    siteName: '网站名称',
    publisher: '发布者',
    brandTerms: '品牌的各种写法',
    website: '网站地址',
    entity: '法律主体',
    role: '角色',
    registration: '登记号',
    taxId: '税号',
    email: '邮箱',
    phone: '电话',
    location: '地点',
    address: '地址',
    hours: '营业时间',
    region: '区域',
    office: '分部',
    company: '公司',
    coverage: '覆盖范围',
    brandList: '品牌',
    sep: '；',
    colon: '：',
    of: (what: string, whose: string) => `${what}（${whose}）`,
    comma: '、',
  },
  en: {
    site: 'Site',
    legal: 'Legal entities and locations',
    regions: 'Regions and offices',
    brands: 'Brands in the catalog',
    brand: 'Brand and company',
    services: 'Services',
    products: 'Products and technology',
    standards: 'Certifications and standards',
    other: 'Other',
    siteName: 'Site name',
    publisher: 'Publisher',
    brandTerms: 'Ways the brand is written',
    website: 'Website',
    entity: 'Legal entity',
    role: 'role',
    registration: 'registration number',
    taxId: 'tax ID',
    email: 'email',
    phone: 'phone',
    location: 'Location',
    address: 'address',
    hours: 'opening hours',
    region: 'Region',
    office: 'Office',
    company: 'company',
    coverage: 'coverage',
    brandList: 'Brands',
    sep: '; ',
    colon: ': ',
    of: (what: string, whose: string) => `${what} (${whose})`,
    comma: ', ',
  },
} as const;

type Labels = (typeof LABELS)[AiPromptLanguage];

/** The value in the language asked for, else in the primary language; '' when neither is filled. */
function pick<T>(value: Localized<T> | null | undefined, locale: string, primary: string): T | '' {
  return value?.[locale] || value?.[primary] || '';
}

/** `label: value` pairs joined into one line; empty values are left out. */
function parts(l: Labels, pairs: readonly (readonly [string, string])[]): string {
  return pairs
    .filter(([, value]) => value !== '')
    .map(([label, value]) => (label === '' ? value : `${label}${l.colon}${value}`))
    .join(l.sep);
}

interface AutoContext {
  locale: string;
  primary: string;
  l: Labels;
}

type AutoFacts = Pick<BrandFactSection, 'facts' | 'truncated'>;

const capped = (facts: BrandFact[]): AutoFacts => ({
  facts: facts.slice(0, AUTO_FACTS_PER_SOURCE),
  truncated: facts.length > AUTO_FACTS_PER_SOURCE,
});

async function legalFacts(db: Executor, { locale, primary, l }: AutoContext): Promise<AutoFacts> {
  const e = schema.legalEntities;
  const loc = schema.entityLocations;
  const entities = await db.select().from(e).orderBy(asc(e.sortOrder), asc(e.createdAt));
  const locations = await db.select().from(loc).orderBy(asc(loc.sortOrder), asc(loc.createdAt));
  const facts: BrandFact[] = [];
  for (const entity of entities) {
    const name = pick(entity.legalName, locale, primary);
    if (name === '') continue;
    facts.push({
      name: l.entity,
      text: parts(l, [
        ['', name],
        [l.role, pick(entity.role, locale, primary)],
        // Only what the site shows in public (chapter 7: "带公开开关").
        [l.registration, entity.registrationNumberPublic ? entity.registrationNumber : ''],
        [l.taxId, entity.taxIdPublic ? entity.taxId : ''],
        [l.email, entity.email],
        [l.phone, entity.phone],
      ]),
    });
    for (const place of locations.filter((row) => row.entityId === entity.id)) {
      const lines = pick(place.address, locale, primary);
      const address = lines
        ? [lines.street, lines.locality, lines.region, place.postalCode, place.country]
            .filter(Boolean)
            .join(', ')
        : [place.postalCode, place.country].filter(Boolean).join(', ');
      const text = parts(l, [
        ['', pick(place.name, locale, primary)],
        [l.address, address],
        [l.phone, place.phone],
        [l.email, place.email],
        [l.hours, place.openingHours],
      ]);
      if (text !== '') facts.push({ name: l.of(l.location, name), text });
    }
  }
  return capped(facts);
}

async function regionFacts(db: Executor, { locale, primary, l }: AutoContext): Promise<AutoFacts> {
  const r = schema.regions;
  const o = schema.regionalOffices;
  const regions = await db.select().from(r).orderBy(asc(r.sortOrder), asc(r.createdAt));
  const offices = await db
    .select()
    .from(o)
    .orderBy(asc(o.sortOrder), asc(o.createdAt))
    .limit(AUTO_FACTS_PER_SOURCE * 4);
  const facts: BrandFact[] = [];
  for (const region of regions) {
    const regionName = pick(region.name, locale, primary);
    if (regionName === '') continue;
    const own = offices.filter((office) => office.regionId === region.id);
    if (own.length === 0) facts.push({ name: l.region, text: regionName });
    for (const office of own) {
      const name = pick(office.name, locale, primary);
      if (name === '') continue;
      facts.push({
        name: l.of(l.office, regionName),
        text: parts(l, [
          ['', name],
          [l.company, pick(office.company, locale, primary)],
          ['', [pick(office.city, locale, primary), office.country].filter(Boolean).join(', ')],
          [l.coverage, pick(office.coverage, locale, primary)],
        ]),
      });
    }
  }
  return capped(facts);
}

async function brandNames(db: Executor, locale: string, primary: string): Promise<string[]> {
  const b = schema.brands;
  const rows = await db
    .select({ name: b.name })
    .from(b)
    .orderBy(asc(b.sortOrder), asc(b.createdAt));
  return rows.map((row) => pick(row.name, locale, primary)).filter((name) => name !== '');
}

/** Every name a brand of the catalog has in any language: none of them is to be translated. */
async function allBrandNames(db: Executor): Promise<string[]> {
  const rows = await db.select({ name: schema.brands.name }).from(schema.brands);
  return rows.flatMap((row) => Object.values(row.name)).filter((name) => name !== '');
}

export interface BrandFactsOptions {
  /** The content language of what is written; site data is read in it. Default: the primary. */
  locale?: string;
  /** The language of the section names and of the names of facts made from site data. */
  labels?: AiPromptLanguage;
}

/** Renders the sections as the text a prompt gets: a heading per section, a line per fact. */
export function factsText(sections: readonly BrandFactSection[], labels: AiPromptLanguage): string {
  const colon = LABELS[labels].colon;
  return sections
    .map(
      (section) =>
        `## ${section.label}\n` +
        section.facts
          .map((fact) => `- ${fact.name}${colon}${fact.text.replace(/\n+/g, ' ')}`)
          .join('\n'),
    )
    .join('\n\n');
}

/**
 * Everything AI writing may state as fact, for one content language: the site's own data of
 * the kinds that are switched on (and whose module is on), then the hand-written facts by
 * group. Site data comes in `locale` and falls back to the primary language; hand-written
 * facts have one text.
 */
export async function readBrandFacts(
  db: Executor,
  options: BrandFactsOptions = {},
): Promise<BrandFacts> {
  const settings = await instanceSettings(db);
  const primary = settings.languages.primary;
  const locale = options.locale ?? primary;
  const labels = options.labels ?? 'en';
  const l = LABELS[labels];
  const context: AutoContext = { locale, primary, l };
  const library = await readStoredFacts(db);
  const enabled = new Set<string>(await enabledOptionalModules(db));
  const sections: BrandFactSection[] = [];
  const auto = (key: AiFactSource, found: AutoFacts) => {
    if (found.facts.length > 0) sections.push({ key, kind: 'auto', label: l[key], ...found });
  };

  if (library.sources.site) {
    const { site, frontend } = settings;
    const facts: BrandFact[] = [{ name: l.siteName, text: site.name }];
    if (site.publisher.name !== '' && site.publisher.name !== site.name) {
      facts.push({ name: l.publisher, text: site.publisher.name });
    }
    if (site.brandTerms.length > 0) {
      facts.push({ name: l.brandTerms, text: site.brandTerms.join(l.comma) });
    }
    if (frontend.baseUrl) facts.push({ name: l.website, text: frontend.baseUrl });
    auto('site', { facts, truncated: false });
  }
  if (library.sources.legal) auto('legal', await legalFacts(db, context));
  if (library.sources.regions && enabled.has('regions')) {
    auto('regions', await regionFacts(db, context));
  }
  if (library.sources.brands && enabled.has('catalog') && (await brandsEnabled(db))) {
    const names = await brandNames(db, locale, primary);
    if (names.length > 0) {
      auto('brands', {
        facts: [
          { name: l.brandList, text: names.slice(0, AUTO_FACTS_PER_SOURCE * 2).join(l.comma) },
        ],
        truncated: names.length > AUTO_FACTS_PER_SOURCE * 2,
      });
    }
  }
  for (const group of AI_FACT_GROUPS) {
    const facts = library.entries
      .filter((entry) => entry.group === group)
      .map(({ name, text }) => ({ name, text }));
    if (facts.length > 0) {
      sections.push({ key: group, kind: 'manual', label: l[group], facts, truncated: false });
    }
  }
  return { sections, text: factsText(sections, labels) };
}

export interface KeepTerms {
  /** What somebody typed into the list. */
  own: string[];
  /** The site's brand terms and the catalog's brand names; empty while that is switched off. */
  auto: string[];
  /** Both, without doubles: what a translation leaves as it is. */
  all: string[];
}

/** The words a translation must not translate (chapter 14: "品牌不译"). */
export async function readKeepTerms(db: Executor): Promise<KeepTerms> {
  const library = await readStoredFacts(db);
  const own = library.keepTerms.terms;
  let auto: string[] = [];
  if (library.keepTerms.auto) {
    const settings = await instanceSettings(db);
    auto = [...settings.site.brandTerms];
    const enabled = await enabledOptionalModules(db);
    if (enabled.includes('catalog') && (await brandsEnabled(db))) {
      auto.push(...(await allBrandNames(db)));
    }
  }
  const seen = new Set<string>();
  const unique = (terms: readonly string[]) =>
    terms.filter((term) => {
      const key = term.normalize('NFKC').toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  const ownUnique = unique(own);
  const autoUnique = unique(auto);
  return { own: ownUnique, auto: autoUnique, all: [...ownUnique, ...autoUnique] };
}

/** What the fact library's page shows. */
export async function factLibraryPage(db: Executor, labels: AiPromptLanguage) {
  const library = await readStoredFacts(db);
  const facts = await readBrandFacts(db, { labels });
  const enabled = new Set<string>(await enabledOptionalModules(db));
  const used = library.entries.reduce((sum, entry) => sum + entry.text.length, 0);
  return {
    entries: library.entries,
    sources: library.sources,
    /** Kinds of site data whose module is off (or, for brands, whose dictionary is off). */
    unavailable: {
      regions: !enabled.has('regions'),
      brands: !enabled.has('catalog') || !(await brandsEnabled(db)),
    },
    auto: facts.sections.filter((section) => section.kind === 'auto'),
    keepTerms: { ...library.keepTerms, found: (await readKeepTerms(db)).auto },
    used,
    limits: AI_FACT_LIMITS,
  };
}
