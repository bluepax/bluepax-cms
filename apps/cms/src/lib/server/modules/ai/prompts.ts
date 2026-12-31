// The prompt templates as an admin maintains them and as the later steps use them
// (docs/spec/README.md chapter 14, "提示词模板"; docs/adr/0075). Three templates — outline,
// draft, translation — each with a built-in text in Chinese and in English. A template nobody
// changed follows the built-in one of the instance's prompt language, also when a new version
// improves it; a changed one stays as the admin wrote it until it is reset.
// `aiPrompt` is what writing and translation call: it fills a template's placeholders and
// brings the brand facts, the words not to translate, the style note and the site name itself.
import type { Database, Executor } from '@bluepax/db';
import {
  AI_PROMPT_KEYS,
  AI_PROMPT_LANGUAGES,
  AI_PROMPT_LIMITS,
  AI_PROMPT_PLACEHOLDERS,
  fillPromptTemplate,
  promptPlaceholders,
  promptTemplateIssues,
  type AiPromptIssues,
  type AiPromptKey,
  type AiPromptLanguage,
} from '@bluepax/presets';
import { sql } from 'drizzle-orm';
import { audit } from '../../audit.ts';
import { defaultAdminLocale, instanceSettings } from '../../instance.ts';
import type { Actor } from '../site/settings.ts';
import { readBrandFacts, readKeepTerms, type BrandFacts } from './facts.ts';
import { AI_PROMPTS_KEY, readStoredPrompts, writeStoredPrompts } from './library-seeds.ts';
import {
  PROMPT_DEFAULTS,
  PROMPT_NONE,
  PROMPT_SAMPLES,
  PROMPT_VERSIONS,
} from './prompt-defaults.ts';

export { AI_PROMPT_KEYS, AI_PROMPT_LANGUAGES, AI_PROMPT_LIMITS, AI_PROMPT_PLACEHOLDERS };

const lock = (tx: Executor) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtext('ai.prompts'))`);

export const isPromptKey = (value: string): value is AiPromptKey =>
  (AI_PROMPT_KEYS as readonly string[]).includes(value);

const isPromptLanguage = (value: string): value is AiPromptLanguage =>
  (AI_PROMPT_LANGUAGES as readonly string[]).includes(value);

/** Text areas send CRLF; a template is stored with plain line ends and no outer blank lines. */
const tidy = (text: string) => text.replace(/\r\n?/g, '\n').trim();

export type PromptProblem = 'invalid_template' | 'invalid_language' | 'style_too_long';

/** A request the prompts page turns into a message. `issues` says what a template lacks. */
export class AiPromptError extends Error {
  override name = 'AiPromptError';
  readonly code: PromptProblem;
  readonly issues: AiPromptIssues | null;
  constructor(code: PromptProblem, issues: AiPromptIssues | null = null) {
    super(code);
    this.code = code;
    this.issues = issues;
  }
}

export interface PromptTemplate {
  key: AiPromptKey;
  /** What is sent: the admin's text, or the built-in one of the prompt language. */
  text: string;
  modified: boolean;
  /** The built-in text of the prompt language (what a reset brings back). */
  builtIn: string;
  /** Changed from an older built-in text than the current one: worth another look. */
  outdated: boolean;
  required: readonly string[];
  optional: readonly string[];
}

export interface PromptSettings {
  /** The prompt language in effect. */
  language: AiPromptLanguage;
  /** False while the instance follows the default language of the admin interface. */
  languageChosen: boolean;
  style: string;
  templates: PromptTemplate[];
}

export async function readPromptSettings(db: Executor): Promise<PromptSettings> {
  const stored = await readStoredPrompts(db);
  const language = stored.language ?? (await defaultAdminLocale(db));
  return {
    language,
    languageChosen: stored.language !== null,
    style: stored.style,
    templates: AI_PROMPT_KEYS.map((key) => {
      const changed = stored.templates[key];
      const builtIn = PROMPT_DEFAULTS[key][language];
      return {
        key,
        text: changed?.text ?? builtIn,
        modified: changed !== undefined,
        builtIn,
        outdated: changed !== undefined && changed.version < PROMPT_VERSIONS[key],
        ...AI_PROMPT_PLACEHOLDERS[key],
      };
    }),
  };
}

/** Checks a template's text as it would be saved; throws what is wrong with it. */
export function checkedTemplate(key: AiPromptKey, input: string): string {
  const text = tidy(input);
  const issues = promptTemplateIssues(key, text);
  if (issues) throw new AiPromptError('invalid_template', issues);
  return text;
}

/**
 * Saves an admin's text for a template. A text equal to the built-in one of the prompt language
 * is not a change: the template then follows the built-in ones again. The audit entry says that
 * the template changed, not what it says.
 */
export async function savePromptTemplate(
  db: Database,
  key: AiPromptKey,
  input: string,
  actor: Actor,
): Promise<{ modified: boolean }> {
  const text = checkedTemplate(key, input);
  return db.transaction(async (tx) => {
    await lock(tx);
    const stored = await readStoredPrompts(tx);
    const language = stored.language ?? (await defaultAdminLocale(tx));
    const before = stored.templates[key];
    const modified = text !== PROMPT_DEFAULTS[key][language];
    if (!modified && !before) return { modified };
    if (modified && before?.text === text) return { modified };
    const templates = { ...stored.templates };
    if (modified) templates[key] = { text, version: PROMPT_VERSIONS[key] };
    else delete templates[key];
    await writeStoredPrompts(tx, { ...stored, templates });
    await audit(tx, {
      action: modified ? 'ai.prompt_update' : 'ai.prompt_reset',
      actorId: actor.id,
      targetType: 'ai_prompt',
      targetId: key,
      details: modified ? { length: text.length } : {},
      ip: actor.ip,
    });
    return { modified };
  });
}

/** Back to the built-in text; nothing happens to a template nobody changed. */
export async function resetPromptTemplate(
  db: Database,
  key: AiPromptKey,
  actor: Actor,
): Promise<void> {
  await db.transaction(async (tx) => {
    await lock(tx);
    const stored = await readStoredPrompts(tx);
    if (!stored.templates[key]) return;
    const templates = { ...stored.templates };
    delete templates[key];
    await writeStoredPrompts(tx, { ...stored, templates });
    await audit(tx, {
      action: 'ai.prompt_reset',
      actorId: actor.id,
      targetType: 'ai_prompt',
      targetId: key,
      ip: actor.ip,
    });
  });
}

/** The language of the built-in prompts and the optional style note. */
export async function savePromptOptions(
  db: Database,
  input: { language: string; style: string },
  actor: Actor,
): Promise<void> {
  if (!isPromptLanguage(input.language)) throw new AiPromptError('invalid_language');
  const language: AiPromptLanguage = input.language;
  const style = tidy(input.style);
  if (style.length > AI_PROMPT_LIMITS.styleLength) throw new AiPromptError('style_too_long');
  await db.transaction(async (tx) => {
    await lock(tx);
    const stored = await readStoredPrompts(tx);
    const inEffect = stored.language ?? (await defaultAdminLocale(tx));
    const changed = [
      ...(language !== inEffect ? ['language'] : []),
      ...(style !== stored.style ? ['style'] : []),
    ];
    if (changed.length === 0) return;
    await writeStoredPrompts(tx, {
      ...stored,
      // Stays "follow the admin interface" until somebody picks the other language.
      language: language === inEffect ? stored.language : language,
      style,
    });
    await audit(tx, {
      action: 'ai.prompt_options',
      actorId: actor.id,
      targetType: 'settings',
      targetId: AI_PROMPTS_KEY,
      details: { changed, language, styleLength: style.length },
      ip: actor.ip,
    });
  });
}

// ---------------------------------------------------------------------------------------------
// Use
// ---------------------------------------------------------------------------------------------

/** What a caller has to bring for a template: its required material that is not automatic. */
type Automatic = 'facts' | 'keep_terms' | 'style' | 'site_name';
type Names<
  K extends AiPromptKey,
  P extends 'required' | 'optional',
> = (typeof AI_PROMPT_PLACEHOLDERS)[K][P][number];

export type AiPromptValues<K extends AiPromptKey> = {
  [N in Exclude<Names<K, 'required'>, Automatic>]: string;
} & {
  [N in Exclude<Names<K, 'optional'>, Automatic>]?: string;
};

export interface AiPromptOptions<K extends AiPromptKey> {
  /** The content language being written (or translated into): site data is read in it. */
  locale?: string;
  values: AiPromptValues<K>;
  /** Preview only: a text that is not saved, instead of the template in effect. */
  text?: string;
}

export interface FilledPrompt {
  /** The template with every placeholder filled: the prompt, without the output format. */
  text: string;
  /** The language the prompt is written in — not the language of what is asked for. */
  language: AiPromptLanguage;
  modified: boolean;
  /** The facts that went in, for the check of numbers and standard codes; null when the template names none. */
  facts: BrandFacts | null;
  /** The words not to translate that went in (translation only, else empty). */
  keepTerms: string[];
}

/**
 * The prompt of a step: its template in effect with the caller's values in place and, where
 * the template names them, the brand facts (`{{facts}}`), the words not to translate
 * (`{{keep_terms}}`, one per line), the style note (`{{style}}`) and the site name
 * (`{{site_name}}`). Empty material reads "(none)" in the prompt's language. Values are put in
 * once: placeholders inside them are not filled.
 */
export async function aiPrompt<K extends AiPromptKey>(
  db: Executor,
  key: K,
  options: AiPromptOptions<K>,
): Promise<FilledPrompt> {
  const settings = await readPromptSettings(db);
  const template = settings.templates.find((entry) => entry.key === key)!;
  const text = options.text ?? template.text;
  const names = new Set<string>([...template.required, ...template.optional]);
  const values: Record<string, string> = { ...(options.values as Record<string, string>) };

  let facts: BrandFacts | null = null;
  if (names.has('facts') && promptPlaceholders(text).includes('facts')) {
    facts = await readBrandFacts(db, { locale: options.locale, labels: settings.language });
    values.facts = facts.text;
  }
  let keepTerms: string[] = [];
  if (names.has('keep_terms')) {
    keepTerms = (await readKeepTerms(db)).all;
    values.keep_terms = keepTerms.join('\n');
  }
  if (names.has('style')) values.style = settings.style;
  if (names.has('site_name')) values.site_name = (await instanceSettings(db)).site.name;

  const none = PROMPT_NONE[settings.language];
  for (const name of names) if (!values[name]?.trim()) values[name] = none;
  return {
    text: fillPromptTemplate(text, values),
    language: settings.language,
    modified: options.text === undefined ? template.modified : true,
    facts,
    keepTerms,
  };
}

/**
 * A template filled with example material and the instance's real facts, words not to
 * translate, style note and site name: what would be sent, without sending anything. With
 * `text`, the preview of an edit that is not saved (checked like a save).
 */
export async function previewPrompt(
  db: Executor,
  key: AiPromptKey,
  text?: string,
): Promise<string> {
  const settings = await readPromptSettings(db);
  const sample = PROMPT_SAMPLES[settings.language];
  const filled = await aiPrompt(db, key, {
    values: sample as AiPromptValues<AiPromptKey>,
    ...(text !== undefined && { text: checkedTemplate(key, text) }),
  });
  return filled.text;
}
