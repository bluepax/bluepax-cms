// The `aiFacts` and `aiPrompts` sections of the instance configuration (docs/spec/README.md
// chapter 14, "品牌事实库", "提示词模板"; docs/adr/0075). Both live in settings rows of their
// own — not among the sections every request reads, since a fact library runs to tens of
// thousands of characters. The export reads them back in the config-file format, so a new
// instance starts with the same facts and the same changed templates.
// This file only uses the tables, so instance.ts can import it without a cycle.
import { schema, type Executor } from '@bluepax/db';
import {
  AI_PROMPT_KEYS,
  aiFactsConfigSchema,
  aiPromptsConfigSchema,
  type AiFactGroup,
  type AiFactsConfig,
  type AiPromptKey,
  type AiPromptLanguage,
  type AiPromptsConfig,
} from '@bluepax/presets';
import { eq, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { PROMPT_VERSIONS } from './prompt-defaults.ts';

export const AI_FACTS_KEY = 'ai.facts';
export const AI_PROMPTS_KEY = 'ai.prompts';

/** A hand-written fact as stored: the configuration's, with an id the pages name it by. */
export interface StoredFact {
  id: string;
  group: AiFactGroup;
  name: string;
  text: string;
}

export interface StoredFacts {
  sources: AiFactsConfig['sources'];
  entries: StoredFact[];
  keepTerms: AiFactsConfig['keepTerms'];
}

/** A template an admin changed, and the version of the built-in one it was changed from. */
export interface StoredTemplate {
  text: string;
  version: number;
}

export interface StoredPrompts {
  language: AiPromptLanguage | null;
  style: string;
  templates: Partial<Record<AiPromptKey, StoredTemplate>>;
}

async function readRow(db: Executor, key: string): Promise<unknown> {
  const [row] = await db
    .select({ value: schema.settings.value })
    .from(schema.settings)
    .where(eq(schema.settings.key, key));
  return row?.value;
}

async function writeRow(db: Executor, key: string, value: unknown): Promise<void> {
  await db
    .insert(schema.settings)
    .values({ key, value })
    .onConflictDoUpdate({ target: schema.settings.key, set: { value, updatedAt: sql`now()` } });
}

/** The stored library; the empty one (every source on) while nothing was saved. */
export async function readStoredFacts(db: Executor): Promise<StoredFacts> {
  const value = (await readRow(db, AI_FACTS_KEY)) as Partial<StoredFacts> | undefined;
  const defaults = aiFactsConfigSchema.parse(undefined);
  return {
    sources: { ...defaults.sources, ...value?.sources },
    entries: value?.entries ?? [],
    keepTerms: { ...defaults.keepTerms, ...value?.keepTerms },
  };
}

export const writeStoredFacts = (db: Executor, value: StoredFacts) =>
  writeRow(db, AI_FACTS_KEY, value);

export async function readStoredPrompts(db: Executor): Promise<StoredPrompts> {
  const value = (await readRow(db, AI_PROMPTS_KEY)) as Partial<StoredPrompts> | undefined;
  return {
    language: value?.language ?? null,
    style: value?.style ?? '',
    templates: value?.templates ?? {},
  };
}

export const writeStoredPrompts = (db: Executor, value: StoredPrompts) =>
  writeRow(db, AI_PROMPTS_KEY, value);

/** The library in the configuration format; always a valid section. */
export async function aiFactsSeeds(db: Executor): Promise<AiFactsConfig> {
  const stored = await readStoredFacts(db);
  return {
    sources: stored.sources,
    entries: stored.entries.map(({ group, name, text }) => ({ group, name, text })),
    keepTerms: stored.keepTerms,
  };
}

export async function aiPromptsSeeds(db: Executor): Promise<AiPromptsConfig> {
  const stored = await readStoredPrompts(db);
  const templates: AiPromptsConfig['templates'] = {};
  for (const key of AI_PROMPT_KEYS) {
    const changed = stored.templates[key];
    if (changed) templates[key] = changed.text;
  }
  return { language: stored.language, style: stored.style, templates };
}

/**
 * Stores the library and the prompts of a configuration (initialisation only). Nothing is
 * written for a section that says nothing, so a new instance follows the built-in prompts.
 * A template of a config file counts as changed from the current built-in one.
 */
export async function seedAiLibrary(
  tx: Executor,
  facts: AiFactsConfig,
  prompts: AiPromptsConfig,
): Promise<void> {
  const defaults = aiFactsConfigSchema.parse(undefined);
  const plain =
    facts.entries.length === 0 &&
    facts.keepTerms.terms.length === 0 &&
    facts.keepTerms.auto === defaults.keepTerms.auto &&
    Object.entries(defaults.sources).every(
      ([source, on]) => facts.sources[source as keyof typeof facts.sources] === on,
    );
  if (!plain) {
    await writeStoredFacts(tx, {
      sources: facts.sources,
      entries: facts.entries.map((entry) => ({ id: randomUUID(), ...entry })),
      keepTerms: facts.keepTerms,
    });
  }
  const changed = AI_PROMPT_KEYS.filter((key) => prompts.templates[key] !== undefined);
  const empty = aiPromptsConfigSchema.parse(undefined);
  if (changed.length > 0 || prompts.language !== empty.language || prompts.style !== empty.style) {
    await writeStoredPrompts(tx, {
      language: prompts.language,
      style: prompts.style,
      templates: Object.fromEntries(
        changed.map((key) => [
          key,
          { text: prompts.templates[key]!, version: PROMPT_VERSIONS[key] },
        ]),
      ),
    });
  }
}
