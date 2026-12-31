// The ai module's second step (docs/spec/README.md chapter 14, "品牌事实库", "提示词模板";
// docs/adr/0075): the brand fact library — hand-written facts, the site data brought along,
// the words not to translate — and the prompt templates with their built-in texts, the checks
// on save, the reset, the preview and the function later steps fill a prompt with; and both
// in the configuration export. Nothing here calls a model. The parts with a database need
// PostgreSQL (TEST_DATABASE_URL).
import { fileURLToPath } from 'node:url';
import {
  createDatabase,
  createPool,
  migrationSets,
  runMigrations,
  schema,
  type Database,
} from '@bluepax/db';
import { freshTestDatabase } from '@bluepax/db/testing';
import {
  AI_PROMPT_KEYS,
  AI_PROMPT_LANGUAGES,
  AI_PROMPT_PLACEHOLDERS,
  configFromPreset,
  parseConfigYaml,
  promptPlaceholders,
  promptTemplateIssues,
  stringifyConfig,
} from '@bluepax/presets';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { listAudit } from '../../audit.ts';
import { exportInstanceConfig, initializeInstance, instanceSettings } from '../../instance.ts';
import { migrationSetNames, registry } from '../../modules.ts';
import { setBrandsEnabled } from '../catalog/brands.ts';
import {
  AI_FACT_LIMITS,
  AiFactsError,
  AUTO_FACTS_PER_SOURCE,
  factLibraryPage,
  moveFact,
  readBrandFacts,
  readKeepTerms,
  removeFact,
  saveFact,
  saveFactSources,
  saveKeepTerms,
} from './facts.ts';
import {
  AI_FACTS_KEY,
  AI_PROMPTS_KEY,
  readStoredFacts,
  readStoredPrompts,
  writeStoredPrompts,
} from './library-seeds.ts';
import {
  PROMPT_DEFAULTS,
  PROMPT_NONE,
  PROMPT_SAMPLES,
  PROMPT_VERSIONS,
} from './prompt-defaults.ts';
import {
  aiPrompt,
  AiPromptError,
  previewPrompt,
  readPromptSettings,
  resetPromptTemplate,
  savePromptOptions,
  savePromptTemplate,
} from './prompts.ts';

const baseUrl = process.env.TEST_DATABASE_URL;
const migrations = fileURLToPath(
  new URL('../../../../../../../packages/db/migrations', import.meta.url),
);

describe('built-in prompts', () => {
  it('pass their own check in both languages and name the same placeholders', () => {
    for (const key of AI_PROMPT_KEYS) {
      const used = AI_PROMPT_LANGUAGES.map((language) => {
        const text = PROMPT_DEFAULTS[key][language];
        expect(promptTemplateIssues(key, text), `${key} ${language}`).toBeNull();
        // Stored and compared as typed: no stray line ends or outer blanks.
        expect(text, `${key} ${language}`).toBe(text.replace(/\r/g, '').trim());
        return [...new Set(promptPlaceholders(text))].sort();
      });
      expect(used[0], key).toEqual(used[1]);
      // Each uses all its template offers, so the preview shows every kind of material.
      const { required, optional } = AI_PROMPT_PLACEHOLDERS[key];
      expect(used[0], key).toEqual([...required, ...optional].sort());
      expect(PROMPT_VERSIONS[key]).toBeGreaterThanOrEqual(1);
    }
  });

  it('have example material for everything a caller brings, in both languages', () => {
    const automatic = ['facts', 'keep_terms', 'style', 'site_name'];
    const wanted = [
      ...new Set(
        AI_PROMPT_KEYS.flatMap((key) => [
          ...AI_PROMPT_PLACEHOLDERS[key].required,
          ...AI_PROMPT_PLACEHOLDERS[key].optional,
        ]),
      ),
    ]
      .filter((name) => !automatic.includes(name))
      .sort();
    for (const language of AI_PROMPT_LANGUAGES) {
      expect(Object.keys(PROMPT_SAMPLES[language]).sort(), language).toEqual(wanted);
    }
  });

  it('keep the output format out of the templates', () => {
    // The step that calls the model adds it; a template that asked for JSON would fight it.
    for (const key of AI_PROMPT_KEYS) {
      for (const language of AI_PROMPT_LANGUAGES) {
        expect(PROMPT_DEFAULTS[key][language], `${key} ${language}`).not.toMatch(/json/i);
      }
    }
  });
});

describe.skipIf(!baseUrl)('ai library (PostgreSQL)', () => {
  const pools: ReturnType<typeof createPool>[] = [];
  const answers = {
    type: 'corporate' as const,
    name: 'Example Corp',
    contentLanguages: ['en', 'zh-Hans'],
    primaryLanguage: 'en',
    adminLocale: 'en' as const,
    frontendBaseUrl: 'https://www.example.com',
  };
  type Answers = Omit<typeof answers, 'type' | 'adminLocale'> & {
    type: 'corporate' | 'blog';
    adminLocale: 'en' | 'zh';
  };
  async function instance(
    name: string,
    more: Partial<Answers> = {},
    change: (config: ReturnType<typeof configFromPreset>) => ReturnType<typeof configFromPreset> = (
      config,
    ) => config,
  ) {
    const pool = createPool(await freshTestDatabase(baseUrl!, name), 4);
    pools.push(pool);
    await runMigrations(pool, migrationSets(migrations, migrationSetNames()));
    const db = createDatabase(pool);
    const { adminId } = await initializeInstance(
      db,
      change(configFromPreset({ ...answers, ...more })),
      {
        registry,
        source: 'wizard',
        admin: {
          email: 'owner@example.com',
          displayName: 'Owner',
          password: 'a long enough password',
          locale: 'en',
        },
      },
    );
    return { db, actor: { id: adminId!, ip: '203.0.113.7' } };
  }
  afterAll(async () => {
    await Promise.all(pools.map((pool) => pool.end()));
  });

  const refusal = async (run: Promise<unknown>) => {
    try {
      await run;
      return null;
    } catch (error) {
      if (error instanceof AiFactsError) return error.code;
      if (error instanceof AiPromptError) return error.code;
      throw error;
    }
  };
  const fact = (more: object = {}) => ({
    id: '',
    group: 'brand',
    name: 'Founded',
    text: 'Founded in 2009.',
    ...more,
  });
  const names = async (db: Database) => (await readStoredFacts(db)).entries.map((e) => e.name);
  const actions = async (db: Database) => (await listAudit(db)).map((entry) => entry.action);

  describe('hand-written facts', () => {
    let db: Database;
    let actor: { id: string; ip: string };
    beforeAll(async () => {
      ({ db, actor } = await instance('ailib_facts'));
    }, 60_000);

    it('starts empty: nothing is stored until somebody writes something', async () => {
      expect(await readStoredFacts(db)).toEqual({
        sources: { site: true, legal: true, regions: true, brands: true },
        entries: [],
        keepTerms: { auto: true, terms: [] },
      });
      const rows = await db
        .select()
        .from(schema.settings)
        .where(eq(schema.settings.key, AI_FACTS_KEY));
      expect(rows).toEqual([]);
      // The site itself is always there to bring along.
      const facts = await readBrandFacts(db);
      expect(facts.sections.map((section) => section.key)).toEqual(['site']);
    });

    it('adds, changes, orders and deletes facts, each written to the audit log', async () => {
      const founded = await saveFact(
        db,
        fact({ name: '  Founded \n in ', text: ' Founded in 2009.\r\nIn Example City. ' }),
        actor,
      );
      // A name is one line; a text keeps its lines.
      expect(founded).toMatchObject({
        group: 'brand',
        name: 'Founded in',
        text: 'Founded in 2009.\nIn Example City.',
      });
      await saveFact(db, fact({ name: 'Staff', text: 'About 120 people.' }), actor);
      await saveFact(
        db,
        fact({ group: 'standards', name: 'Quality', text: 'ISO 9001:2015.' }),
        actor,
      );
      await saveFact(db, fact({ name: 'Motto', text: 'Quietly reliable.' }), actor);
      expect(await names(db)).toEqual(['Founded in', 'Staff', 'Quality', 'Motto']);

      // Up and down move among the facts of the same group only.
      const motto = (await readStoredFacts(db)).entries.find((e) => e.name === 'Motto')!;
      await moveFact(db, motto.id, 'up', actor);
      expect(await names(db)).toEqual(['Founded in', 'Motto', 'Quality', 'Staff']);
      await moveFact(db, motto.id, 'up', actor);
      await moveFact(db, motto.id, 'up', actor);
      expect(await names(db)).toEqual(['Motto', 'Founded in', 'Quality', 'Staff']);
      await moveFact(db, motto.id, 'down', actor);
      expect(await names(db)).toEqual(['Founded in', 'Motto', 'Quality', 'Staff']);

      // Changing keeps the place; another group puts the fact at that group's end.
      await saveFact(db, { ...motto, text: 'Quietly reliable since 2009.' }, actor);
      expect(await names(db)).toEqual(['Founded in', 'Motto', 'Quality', 'Staff']);
      await saveFact(db, { ...motto, group: 'other', text: 'Quietly reliable since 2009.' }, actor);
      expect(await names(db)).toEqual(['Founded in', 'Quality', 'Staff', 'Motto']);

      await removeFact(db, motto.id, actor);
      expect(await names(db)).toEqual(['Founded in', 'Quality', 'Staff']);
      expect(await refusal(removeFact(db, motto.id, actor))).toBe('not_found');
      expect(await refusal(moveFact(db, motto.id, 'up', actor))).toBe('not_found');
      expect(await refusal(saveFact(db, { ...motto }, actor))).toBe('not_found');

      const log = await listAudit(db);
      expect(log.map((entry) => entry.action).filter((a) => a.startsWith('ai.fact'))).toEqual([
        'ai.fact_delete',
        'ai.fact_update',
        'ai.fact_update',
        'ai.fact_move',
        'ai.fact_move',
        'ai.fact_move',
        'ai.fact_create',
        'ai.fact_create',
        'ai.fact_create',
        'ai.fact_create',
      ]);
      // The log names the fact, not what it says.
      expect(JSON.stringify(log)).not.toContain('Quietly reliable');
    });

    it('groups them for a draft, in the order of the groups, after the site’s own data', async () => {
      const facts = await readBrandFacts(db, { labels: 'en' });
      expect(facts.sections.map(({ key, kind }) => [key, kind])).toEqual([
        ['site', 'auto'],
        ['brand', 'manual'],
        ['standards', 'manual'],
      ]);
      expect(facts.text).toBe(
        [
          '## Site',
          '- Site name: Example Corp',
          '- Website: https://www.example.com',
          '',
          '## Brand and company',
          '- Founded in: Founded in 2009. In Example City.',
          '- Staff: About 120 people.',
          '',
          '## Certifications and standards',
          '- Quality: ISO 9001:2015.',
        ].join('\n'),
      );
      const zh = await readBrandFacts(db, { labels: 'zh' });
      expect(zh.text).toContain('## 品牌与公司\n- Founded in：Founded in 2009. In Example City.');
      expect(zh.text).toContain('- 网站名称：Example Corp');
    });

    it('refuses what the page could not have sent', async () => {
      expect(await refusal(saveFact(db, fact({ group: 'prices' }), actor))).toBe('invalid_group');
      expect(await refusal(saveFact(db, fact({ name: ' \n ' }), actor))).toBe('name_required');
      expect(await refusal(saveFact(db, fact({ text: '' }), actor))).toBe('text_required');
      expect(
        await refusal(
          saveFact(db, fact({ name: 'n'.repeat(AI_FACT_LIMITS.nameLength + 1) }), actor),
        ),
      ).toBe('name_too_long');
      expect(
        await refusal(
          saveFact(db, fact({ text: 't'.repeat(AI_FACT_LIMITS.textLength + 1) }), actor),
        ),
      ).toBe('text_too_long');
      expect(await names(db)).toEqual(['Founded in', 'Quality', 'Staff']);
    });

    it('stops at 100 facts and at 20,000 characters together', async () => {
      const { db, actor } = await instance('ailib_limits');
      const long = 't'.repeat(AI_FACT_LIMITS.textLength);
      for (let i = 0; i < 40; i++)
        await saveFact(db, fact({ name: `Long ${i}`, text: long }), actor);
      expect(await refusal(saveFact(db, fact({ name: 'One more', text: 'x' }), actor))).toBe(
        'total_too_long',
      );
      // Shortening one makes room again.
      const [first] = (await readStoredFacts(db)).entries;
      await saveFact(db, { ...first!, text: 'short' }, actor);
      for (let i = 40; i < AI_FACT_LIMITS.entries; i++) {
        await saveFact(db, fact({ name: `Short ${i}`, text: 'x' }), actor);
      }
      expect((await readStoredFacts(db)).entries).toHaveLength(AI_FACT_LIMITS.entries);
      expect(await refusal(saveFact(db, fact({ name: 'Too many', text: 'x' }), actor))).toBe(
        'too_many_facts',
      );
      const page = await factLibraryPage(db, 'en');
      expect(page.used).toBe(39 * 500 + 5 + 60);
      expect(page.entries).toHaveLength(100);
    }, 60_000);

    it('keeps every fact when two people add at the same time', async () => {
      const { db, actor } = await instance('ailib_race');
      await Promise.all(
        Array.from({ length: 8 }, (_, i) => saveFact(db, fact({ name: `Fact ${i}` }), actor)),
      );
      expect((await names(db)).sort()).toEqual(Array.from({ length: 8 }, (_, i) => `Fact ${i}`));
    });
  });

  describe('facts brought along from the site', () => {
    let db: Database;
    let actor: { id: string; ip: string };
    beforeAll(async () => {
      ({ db, actor } = await instance('ailib_auto', {}, (config) => ({
        ...config,
        site: {
          ...config.site,
          publisher: { ...config.site.publisher, name: 'Example Holdings' },
          brandTerms: ['Examplo', '易示'],
        },
      })));
      const [entity] = await db
        .insert(schema.legalEntities)
        .values({
          legalName: { en: 'Example Corp Ltd.', 'zh-Hans': '示例有限公司' },
          role: { en: 'Headquarters' },
          registrationNumber: 'REG-12345',
          registrationNumberPublic: true,
          taxId: 'TAX-SECRET-9',
          taxIdPublic: false,
          email: 'office@example.com',
        })
        .returning();
      await db.insert(schema.entityLocations).values({
        entityId: entity!.id,
        name: { en: 'Head office' },
        address: { en: { street: '1 Example Road', locality: 'Example City' } },
        postalCode: '10001',
        country: 'DE',
        phone: '+49 30 0000000',
        openingHours: 'Mo-Fr 09:00-18:00',
      });
      const [region] = await db
        .insert(schema.regions)
        .values({ name: { en: 'Europe', 'zh-Hans': '欧洲' } })
        .returning();
      await db.insert(schema.regionalOffices).values({
        regionId: region!.id,
        name: { en: 'Example Nordic' },
        company: { en: 'Example Nordic AB' },
        city: { en: 'Stockholm' },
        country: 'SE',
        coverage: { en: 'Sweden, Norway, Finland' },
      });
      await db
        .insert(schema.regions)
        .values({ name: { en: 'Asia', 'zh-Hans': '亚洲' }, sortOrder: 5 });
      await db.insert(schema.brands).values([
        { key: 'examplo', name: { en: 'Examplo', 'zh-Hans': '易示' }, sortOrder: 0 },
        { key: 'x-line', name: { en: 'X-Line' }, sortOrder: 1 },
      ]);
    }, 60_000);

    it('brings the site, the legal entities, the regions and the brands in the language asked for', async () => {
      const facts = await readBrandFacts(db, { locale: 'en', labels: 'en' });
      expect(facts.sections.map((section) => section.key)).toEqual([
        'site',
        'legal',
        'regions',
        'brands',
      ]);
      expect(facts.text).toBe(
        [
          '## Site',
          '- Site name: Example Corp',
          '- Publisher: Example Holdings',
          '- Ways the brand is written: Examplo, 易示',
          '- Website: https://www.example.com',
          '',
          '## Legal entities and locations',
          '- Legal entity: Example Corp Ltd.; role: Headquarters; registration number: REG-12345; email: office@example.com',
          '- Location (Example Corp Ltd.): Head office; address: 1 Example Road, Example City, 10001, DE; phone: +49 30 0000000; opening hours: Mo-Fr 09:00-18:00',
          '',
          '## Regions and offices',
          '- Office (Europe): Example Nordic; company: Example Nordic AB; Stockholm, SE; coverage: Sweden, Norway, Finland',
          '- Region: Asia',
          '',
          '## Brands in the catalog',
          '- Brands: Examplo, X-Line',
        ].join('\n'),
      );
      // What is not public stays out, whatever the language.
      expect(facts.text).not.toContain('TAX-SECRET-9');
    });

    it('falls back to the primary language where the other one is not filled in', async () => {
      const facts = await readBrandFacts(db, { locale: 'zh-Hans', labels: 'zh' });
      expect(facts.text).toContain(
        '- 法律主体：示例有限公司；角色：Headquarters；登记号：REG-12345',
      );
      expect(facts.text).toContain('- 地点（示例有限公司）：Head office；地址：1 Example Road');
      expect(facts.text).toContain('- 分部（欧洲）：Example Nordic；公司：Example Nordic AB');
      expect(facts.text).toContain('- 区域：亚洲');
      expect(facts.text).toContain('- 品牌：易示、X-Line');
      expect(facts.text).not.toContain('TAX-SECRET-9');
      // Without a language: the primary one.
      expect((await readBrandFacts(db)).text).toContain('Legal entity: Example Corp Ltd.');
    });

    it('leaves a kind out when it is switched off, and says so in the audit log', async () => {
      expect(await saveFactSources(db, ['site', 'regions'], actor)).toEqual({
        site: true,
        legal: false,
        regions: true,
        brands: false,
      });
      const keys = async () => (await readBrandFacts(db)).sections.map((section) => section.key);
      expect(await keys()).toEqual(['site', 'regions']);
      expect((await actions(db))[0]).toBe('ai.fact_sources');
      // Saving the same again writes nothing.
      const before = (await listAudit(db)).length;
      await saveFactSources(db, ['regions', 'site', 'nonsense'], actor);
      expect((await listAudit(db)).length).toBe(before);
      await saveFactSources(db, [], actor);
      expect(await keys()).toEqual([]);
      expect((await readBrandFacts(db)).text).toBe('');
      await saveFactSources(db, ['site', 'legal', 'regions', 'brands'], actor);
      expect(await keys()).toEqual(['site', 'legal', 'regions', 'brands']);
    });

    it('brings no brands while the brand dictionary is off', async () => {
      await setBrandsEnabled(db, false, actor);
      const page = await factLibraryPage(db, 'en');
      expect(page.auto.map((section) => section.key)).toEqual(['site', 'legal', 'regions']);
      expect(page.unavailable).toEqual({ regions: false, brands: true });
      expect((await readKeepTerms(db)).auto).toEqual(['Examplo', '易示']);
      await setBrandsEnabled(db, true, actor);
      expect((await factLibraryPage(db, 'en')).unavailable).toEqual({
        regions: false,
        brands: false,
      });
    });

    it('brings neither regions nor brands while their modules are off', async () => {
      // The blog preset has neither `regions` nor `catalog`; rows may be left from before.
      const blog = await instance('ailib_auto_blog', { type: 'blog' });
      await blog.db.insert(schema.regions).values({ name: { en: 'Europe' } });
      await blog.db.insert(schema.brands).values({ key: 'examplo', name: { en: 'Examplo' } });
      const page = await factLibraryPage(blog.db, 'en');
      expect(page.auto.map((section) => section.key)).toEqual(['site']);
      expect(page.unavailable).toEqual({ regions: true, brands: true });
      expect((await readKeepTerms(blog.db)).auto).toEqual([]);
    });

    it('brings along the first 50 of a kind and says that there are more', async () => {
      const [region] = await db.select().from(schema.regions).limit(1);
      await db.insert(schema.regionalOffices).values(
        Array.from({ length: AUTO_FACTS_PER_SOURCE + 5 }, (_, i) => ({
          regionId: region!.id,
          name: { en: `Office ${i}` },
          sortOrder: 10 + i,
        })),
      );
      const regions = (await readBrandFacts(db)).sections.find((s) => s.key === 'regions')!;
      expect(regions.facts).toHaveLength(AUTO_FACTS_PER_SOURCE);
      expect(regions.truncated).toBe(true);
    });

    describe('words not to translate', () => {
      it('are the list somebody typed plus the brand terms and every name of the catalog’s brands', async () => {
        expect(await readKeepTerms(db)).toEqual({
          own: [],
          auto: ['Examplo', '易示', 'X-Line'],
          all: ['Examplo', '易示', 'X-Line'],
        });
        expect(
          await saveKeepTerms(
            db,
            { auto: true, text: ' FlowMaster 3000 \r\n\r\nexamplo\nFlowMaster   3000\nAquaSeal' },
            actor,
          ),
        ).toEqual({ auto: true, terms: ['FlowMaster 3000', 'examplo', 'AquaSeal'] });
        // What is typed comes first; a word of both lists appears once, as typed.
        expect(await readKeepTerms(db)).toEqual({
          own: ['FlowMaster 3000', 'examplo', 'AquaSeal'],
          auto: ['易示', 'X-Line'],
          all: ['FlowMaster 3000', 'examplo', 'AquaSeal', '易示', 'X-Line'],
        });
        const [entry] = await listAudit(db);
        expect(entry).toMatchObject({ action: 'ai.keep_terms', details: { auto: true, terms: 3 } });
      });

      it('can leave the automatic ones out', async () => {
        await saveKeepTerms(db, { auto: false, text: 'AquaSeal' }, actor);
        expect(await readKeepTerms(db)).toEqual({ own: ['AquaSeal'], auto: [], all: ['AquaSeal'] });
        const page = await factLibraryPage(db, 'en');
        expect(page.keepTerms).toEqual({ auto: false, terms: ['AquaSeal'], found: [] });
      });

      it('takes 100 words of 80 characters and no more', async () => {
        const words = (n: number) => Array.from({ length: n }, (_, i) => `word-${i}`).join('\n');
        expect(await refusal(saveKeepTerms(db, { auto: true, text: words(101) }, actor))).toBe(
          'too_many_terms',
        );
        expect(await refusal(saveKeepTerms(db, { auto: true, text: 'w'.repeat(81) }, actor))).toBe(
          'term_too_long',
        );
        expect(
          (await saveKeepTerms(db, { auto: true, text: words(100) }, actor)).terms,
        ).toHaveLength(100);
        // Repeats do not count against the limit.
        await saveKeepTerms(db, { auto: true, text: `${words(100)}\n${words(100)}` }, actor);
        expect((await readStoredFacts(db)).keepTerms.terms).toHaveLength(100);
      });
    });
  });

  describe('prompt templates', () => {
    let db: Database;
    let actor: { id: string; ip: string };
    beforeAll(async () => {
      ({ db, actor } = await instance('ailib_prompts'));
    }, 60_000);
    const template = async (key: string, on: Database = db) =>
      (await readPromptSettings(on)).templates.find((entry) => entry.key === key)!;
    const changed = `Outline for {{topic}} in {{language}}.\n\nFacts:\n{{facts}}`;

    it('follow the built-in prompts of the admin interface’s default language', async () => {
      const settings = await readPromptSettings(db);
      expect(settings).toMatchObject({ language: 'en', languageChosen: false, style: '' });
      expect(settings.templates.map((entry) => entry.key)).toEqual([
        'outline',
        'draft',
        'translation',
      ]);
      for (const entry of settings.templates) {
        expect(entry).toMatchObject({
          text: PROMPT_DEFAULTS[entry.key].en,
          builtIn: PROMPT_DEFAULTS[entry.key].en,
          modified: false,
          outdated: false,
          ...AI_PROMPT_PLACEHOLDERS[entry.key],
        });
      }
      const chinese = await instance('ailib_prompts_zh', { adminLocale: 'zh' });
      const zh = await readPromptSettings(chinese.db);
      expect(zh).toMatchObject({ language: 'zh', languageChosen: false });
      expect(zh.templates[1]!.text).toBe(PROMPT_DEFAULTS.draft.zh);
      // Nothing is stored for an instance that changed nothing.
      const rows = await db
        .select()
        .from(schema.settings)
        .where(eq(schema.settings.key, AI_PROMPTS_KEY));
      expect(rows).toEqual([]);
    });

    it('switch the language of every unchanged template at once, and keep a style note', async () => {
      await savePromptOptions(
        db,
        { language: 'zh', style: ' 称读者为“您”。\r\n不用感叹号。 ' },
        actor,
      );
      const settings = await readPromptSettings(db);
      expect(settings).toMatchObject({
        language: 'zh',
        languageChosen: true,
        style: '称读者为“您”。\n不用感叹号。',
      });
      expect(
        settings.templates.every((entry) => entry.text === PROMPT_DEFAULTS[entry.key].zh),
      ).toBe(true);
      const [entry] = await listAudit(db);
      expect(entry).toMatchObject({
        action: 'ai.prompt_options',
        details: { changed: ['language', 'style'], language: 'zh' },
      });
      // The log does not hold what the note says.
      expect(JSON.stringify(entry)).not.toContain('感叹号');
      const before = (await listAudit(db)).length;
      await savePromptOptions(db, { language: 'zh', style: '称读者为“您”。\n不用感叹号。' }, actor);
      expect((await listAudit(db)).length).toBe(before);

      expect(await refusal(savePromptOptions(db, { language: 'fr', style: '' }, actor))).toBe(
        'invalid_language',
      );
      expect(
        await refusal(savePromptOptions(db, { language: 'en', style: 's'.repeat(2001) }, actor)),
      ).toBe('style_too_long');
      await savePromptOptions(db, { language: 'en', style: '' }, actor);
      expect(await readPromptSettings(db)).toMatchObject({ language: 'en', languageChosen: true });
    });

    it('refuse a template that lacks a required placeholder or names an unknown one', async () => {
      const issues = async (key: 'outline' | 'draft' | 'translation', text: string) => {
        try {
          await savePromptTemplate(db, key, text, actor);
          return null;
        } catch (error) {
          if (!(error instanceof AiPromptError)) throw error;
          return error.issues;
        }
      };
      expect(await issues('outline', 'Write about {{topic}}.')).toMatchObject({
        missing: ['language'],
        unknown: [],
      });
      expect(await issues('outline', `${changed} {{outline}} {{nope}}`)).toMatchObject({
        missing: [],
        unknown: ['outline', 'nope'],
      });
      expect(await issues('draft', ' \r\n ')).toMatchObject({ empty: true });
      expect(await issues('translation', `{{fields}} ${'x'.repeat(20_000)}`)).toMatchObject({
        tooLong: true,
      });
      expect((await template('outline')).modified).toBe(false);
      expect((await actions(db)).filter((action) => action === 'ai.prompt_update')).toEqual([]);
    });

    it('keep an admin’s text, show the built-in one beside it, and go back on reset', async () => {
      expect(
        await savePromptTemplate(db, 'outline', `\r\n${changed.replace(/\n/g, '\r\n')}\r\n`, actor),
      ).toEqual({
        modified: true,
      });
      expect(await template('outline')).toMatchObject({
        text: changed,
        modified: true,
        outdated: false,
        builtIn: PROMPT_DEFAULTS.outline.en,
      });
      expect((await template('draft')).modified).toBe(false);
      const [entry] = await listAudit(db);
      expect(entry).toMatchObject({
        action: 'ai.prompt_update',
        targetId: 'outline',
        details: { length: changed.length },
      });
      expect(JSON.stringify(entry)).not.toContain('Facts:');
      // The same text again is no change.
      const before = (await listAudit(db)).length;
      await savePromptTemplate(db, 'outline', changed, actor);
      expect((await listAudit(db)).length).toBe(before);

      // A changed template does not follow the prompt language.
      await savePromptOptions(db, { language: 'zh', style: '' }, actor);
      expect(await template('outline')).toMatchObject({
        text: changed,
        builtIn: PROMPT_DEFAULTS.outline.zh,
      });
      expect((await template('draft')).text).toBe(PROMPT_DEFAULTS.draft.zh);
      await savePromptOptions(db, { language: 'en', style: '' }, actor);

      await resetPromptTemplate(db, 'outline', actor);
      expect(await template('outline')).toMatchObject({
        text: PROMPT_DEFAULTS.outline.en,
        modified: false,
      });
      expect((await actions(db))[0]).toBe('ai.prompt_reset');
      // Resetting what nobody changed does nothing.
      const after = (await listAudit(db)).length;
      await resetPromptTemplate(db, 'outline', actor);
      expect((await listAudit(db)).length).toBe(after);
    });

    it('treat a text equal to the built-in one as no change', async () => {
      expect(await savePromptTemplate(db, 'draft', PROMPT_DEFAULTS.draft.en, actor)).toEqual({
        modified: false,
      });
      expect((await readStoredPrompts(db)).templates).toEqual({});
      await savePromptTemplate(db, 'draft', `${PROMPT_DEFAULTS.draft.en}\n\nBe brief.`, actor);
      expect((await template('draft')).modified).toBe(true);
      // Typing the built-in text back is a reset.
      expect(
        await savePromptTemplate(db, 'draft', `${PROMPT_DEFAULTS.draft.en}\r\n`, actor),
      ).toEqual({
        modified: false,
      });
      expect((await template('draft')).modified).toBe(false);
      expect((await actions(db))[0]).toBe('ai.prompt_reset');
    });

    it('tell an admin when the built-in prompt was improved after their change', async () => {
      await savePromptTemplate(
        db,
        'translation',
        `${PROMPT_DEFAULTS.translation.en}\n\nMine.`,
        actor,
      );
      expect((await template('translation')).outdated).toBe(false);
      // As if the change had been made on an older version of the built-in prompt.
      const stored = await readStoredPrompts(db);
      await writeStoredPrompts(db, {
        ...stored,
        templates: {
          translation: {
            ...stored.templates.translation!,
            version: PROMPT_VERSIONS.translation - 1,
          },
        },
      });
      expect(await template('translation')).toMatchObject({
        modified: true,
        outdated: true,
        text: `${PROMPT_DEFAULTS.translation.en}\n\nMine.`,
        builtIn: PROMPT_DEFAULTS.translation.en,
      });
      // Unchanged templates simply are the new built-in ones.
      expect(await template('outline')).toMatchObject({ modified: false, outdated: false });
      // Saving it again means the admin has seen the new one.
      await savePromptTemplate(
        db,
        'translation',
        `${PROMPT_DEFAULTS.translation.en}\n\nMine too.`,
        actor,
      );
      expect((await template('translation')).outdated).toBe(false);
      await resetPromptTemplate(db, 'translation', actor);
    });
  });

  describe('filling a prompt', () => {
    let db: Database;
    let actor: { id: string; ip: string };
    beforeAll(async () => {
      ({ db, actor } = await instance('ailib_fill', {}, (config) => ({
        ...config,
        site: { ...config.site, brandTerms: ['Examplo'] },
      })));
      await saveFact(db, fact({ text: 'Founded in 2009. See {{topic}} and {{style}}.' }), actor);
      await saveKeepTerms(db, { auto: true, text: 'FlowMaster 3000' }, actor);
    }, 60_000);

    it('puts in the caller’s material and brings the facts, the style and the site name itself', async () => {
      await savePromptTemplate(
        db,
        'outline',
        '[{{site_name}}] {{topic}} / {{keywords}} / {{language}} / {{style}}\n<facts>\n{{facts}}\n</facts>',
        actor,
      );
      const filled = await aiPrompt(db, 'outline', {
        locale: 'en',
        values: { topic: 'Pumps and {{facts}}', language: 'English' },
      });
      expect(filled).toMatchObject({ language: 'en', modified: true, keepTerms: [] });
      expect(filled.text).toBe(
        [
          '[Example Corp] Pumps and {{facts}} / (none) / English / (none)',
          '<facts>',
          '## Site',
          '- Site name: Example Corp',
          '- Ways the brand is written: Examplo',
          '- Website: https://www.example.com',
          '',
          '## Brand and company',
          // Placeholders inside a fact or a value are text, never filled.
          '- Founded: Founded in 2009. See {{topic}} and {{style}}.',
          '</facts>',
        ].join('\n'),
      );
      // The facts that went in come back for the check of numbers and standard codes.
      expect(filled.facts!.text).toContain('Founded in 2009.');
      expect(filled.facts!.sections.map((section) => section.key)).toEqual(['site', 'brand']);

      await savePromptOptions(db, { language: 'en', style: 'Plain words.' }, actor);
      const styled = await aiPrompt(db, 'outline', {
        values: { topic: 'Pumps', language: 'English', keywords: 'pump, valve' },
      });
      expect(styled.text.split('\n')[0]).toBe(
        '[Example Corp] Pumps / pump, valve / English / Plain words.',
      );
    });

    it('does not read the facts for a template that does not name them', async () => {
      await savePromptTemplate(db, 'outline', 'Outline {{topic}} in {{language}}.', actor);
      const filled = await aiPrompt(db, 'outline', {
        values: { topic: 'Pumps', language: 'English' },
      });
      expect(filled).toMatchObject({ text: 'Outline Pumps in English.', facts: null });
      await resetPromptTemplate(db, 'outline', actor);
    });

    it('gives a translation the words not to translate, one per line', async () => {
      const filled = await aiPrompt(db, 'translation', {
        locale: 'zh-Hans',
        values: {
          source_language: 'English',
          target_language: '简体中文',
          fields: 'title: FlowMaster 3000 pumps',
        },
      });
      expect(filled.keepTerms).toEqual(['FlowMaster 3000', 'Examplo']);
      expect(filled.text).toContain('<keep_terms>\nFlowMaster 3000\nExamplo\n</keep_terms>');
      expect(filled.text).toContain('<fields>\ntitle: FlowMaster 3000 pumps\n</fields>');
      expect(filled.text).toContain('from English into 简体中文');
      // The kind of content was not given.
      expect(filled.text).toContain(`The content is: ${PROMPT_NONE.en}.`);
      expect(filled).toMatchObject({ language: 'en', modified: false, facts: null });
      expect(promptPlaceholders(filled.text)).toEqual([]);
    });

    it('fills the built-in draft prompt completely, in the prompt’s own language', async () => {
      await savePromptOptions(db, { language: 'zh', style: '' }, actor);
      const filled = await aiPrompt(db, 'draft', {
        locale: 'zh-Hans',
        values: {
          topic: '如何选泵',
          outline: '1. 先看流量',
          language: '简体中文',
          catalog_items: 'A-100：流量 30 m³/h',
        },
      });
      expect(filled.language).toBe('zh');
      expect(filled.text).toContain('选题：如何选泵');
      expect(filled.text).toContain('目标关键词：（无）');
      expect(filled.text).toContain('<internal_links>\n（无）\n</internal_links>');
      expect(filled.text).toContain('## 品牌与公司\n- Founded：Founded in 2009.');
      expect(filled.text).toContain('<catalog_items>\nA-100：流量 30 m³/h\n</catalog_items>');
      expect(filled.text).toContain('请用简体中文写这篇文章');
      // Only the fact's own braces are left.
      expect(promptPlaceholders(filled.text)).toEqual(['topic', 'style']);
      await savePromptOptions(db, { language: 'en', style: '' }, actor);
    });

    it('previews a template with example material and the real facts, saved or not', async () => {
      const saved = await previewPrompt(db, 'draft');
      expect(saved).toContain(`Topic: ${PROMPT_SAMPLES.en.topic}`);
      expect(saved).toContain('- Founded: Founded in 2009.');
      expect(saved).toContain('website of Example Corp');
      const typed = await previewPrompt(
        db,
        'outline',
        'Try {{topic}} in {{language}} for {{site_name}}.',
      );
      expect(typed).toBe(`Try ${PROMPT_SAMPLES.en.topic} in English for Example Corp.`);
      // Nothing was saved by looking.
      expect((await readStoredPrompts(db)).templates).toEqual({});
      expect(await refusal(previewPrompt(db, 'outline', 'Try {{topic}}.'))).toBe(
        'invalid_template',
      );
    });
  });

  describe('configuration export', () => {
    it('carries the library and the changed prompts to a new instance', async () => {
      const { db, actor } = await instance('ailib_export');
      await saveFact(db, fact(), actor);
      await saveFact(
        db,
        fact({ group: 'standards', name: '质量体系', text: '通过 ISO 9001:2015 认证。' }),
        actor,
      );
      await saveFactSources(db, ['site', 'regions'], actor);
      await saveKeepTerms(db, { auto: false, text: 'Examplo\nX-Line' }, actor);
      await savePromptOptions(db, { language: 'zh', style: '不用感叹号。' }, actor);
      const mine = `${PROMPT_DEFAULTS.translation.zh}\n\n译文用简体中文。`;
      await savePromptTemplate(db, 'translation', mine, actor);
      const { saveAiLimit } = await import('./settings.ts');
      await saveAiLimit(db, '12.5', actor);

      const exported = await exportInstanceConfig(db);
      expect(exported.ai).toEqual({ monthlyLimit: 12.5 });
      expect(exported.aiFacts).toEqual({
        sources: { site: true, legal: false, regions: true, brands: false },
        entries: [
          { group: 'brand', name: 'Founded', text: 'Founded in 2009.' },
          { group: 'standards', name: '质量体系', text: '通过 ISO 9001:2015 认证。' },
        ],
        keepTerms: { auto: false, terms: ['Examplo', 'X-Line'] },
      });
      // Only the changed template; the others follow whatever version reads the file.
      expect(exported.aiPrompts).toEqual({
        language: 'zh',
        style: '不用感叹号。',
        templates: { translation: mine },
      });
      // Requests never read them.
      expect(await instanceSettings(db)).not.toHaveProperty('aiFacts');
      expect(await instanceSettings(db)).not.toHaveProperty('aiPrompts');

      const yaml = stringifyConfig(exported);
      const pool = createPool(await freshTestDatabase(baseUrl!, 'ailib_import'), 4);
      pools.push(pool);
      await runMigrations(pool, migrationSets(migrations, migrationSetNames()));
      const fresh = createDatabase(pool);
      await initializeInstance(fresh, parseConfigYaml(yaml), { registry, source: 'config-file' });
      const again = await exportInstanceConfig(fresh);
      // The cost limit comes along too; providers and keys are no part of the file.
      expect(again.ai).toEqual({ monthlyLimit: 12.5 });
      expect(Object.keys(parseConfigYaml(yaml).ai)).toEqual(['monthlyLimit']);
      expect(again.aiFacts).toEqual(exported.aiFacts);
      expect(again.aiPrompts).toEqual(exported.aiPrompts);
      expect(stringifyConfig(again)).toBe(yaml);
      const settings = await readPromptSettings(fresh);
      expect(settings.templates.find((entry) => entry.key === 'translation')).toMatchObject({
        text: mine,
        modified: true,
        outdated: false,
      });
      expect((await readStoredFacts(fresh)).entries.every((entry) => entry.id.length === 36)).toBe(
        true,
      );
      // Two instances are built here: more than the default five seconds under a full run.
    }, 30_000);

    it('is not touched by other changes of the configuration', async () => {
      const { db, actor } = await instance('ailib_export_keep');
      await saveFact(db, fact(), actor);
      await savePromptOptions(db, { language: 'zh', style: 'Short.' }, actor);
      const { saveAiLimit } = await import('./settings.ts');
      await saveAiLimit(db, '25', actor);
      const exported = await exportInstanceConfig(db);
      expect(exported.ai).toEqual({ monthlyLimit: 25 });
      expect(exported.aiFacts.entries).toHaveLength(1);
      expect(exported.aiPrompts).toMatchObject({ language: 'zh', style: 'Short.' });
    });
  });
});
