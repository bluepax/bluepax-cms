// Corporate and blog presets (docs/spec/README.md chapter 3). A preset only decides the
// initial state; afterwards every optional module can be switched on or off.
import type { OptionalModuleId } from '@bluepax/core';
import { BLOCK_KEYS, type BlockKey } from './blocks.ts';
import {
  CONFIG_VERSION,
  validateConfig,
  type AdminLocale,
  type InstanceConfig,
  type SiteType,
} from './config.ts';

export interface Preset {
  type: SiteType;
  /** Seeds a default post category (chapter 3, "通用种子"). */
  defaultPostCategory: boolean;
  optionalModules: readonly OptionalModuleId[];
  blocks: readonly BlockKey[];
  publisher: 'organization' | 'person';
  /**
   * Dashboard cards in order (chapter 5, "仪表盘"): only the order; whether a card shows depends
   * on the active modules and the account. The last three come from `insights`
   * (docs/adr/0061).
   */
  dashboard: readonly string[];
}

export const PRESETS: Readonly<Record<SiteType, Preset>> = {
  corporate: {
    type: 'corporate',
    defaultPostCategory: false,
    optionalModules: ['catalog', 'inquiries', 'regions', 'tracking', 'insights', 'ai'],
    blocks: BLOCK_KEYS,
    publisher: 'organization',
    dashboard: [
      'pending-drafts',
      'new-inquiries',
      'scheduled',
      'recent-published',
      'search-summary',
      'conversion-summary',
      'popular-posts',
    ],
  },
  blog: {
    type: 'blog',
    defaultPostCategory: true,
    optionalModules: ['tracking', 'insights', 'ai'],
    // Blocks 1–6, 9 and 11–13.
    blocks: BLOCK_KEYS.filter((_, i) => [1, 2, 3, 4, 5, 6, 9, 11, 12, 13].includes(i + 1)),
    publisher: 'person',
    dashboard: [
      'pending-drafts',
      'recent-published',
      'scheduled',
      'new-inquiries',
      'popular-posts',
      'search-summary',
      'conversion-summary',
    ],
  },
};

export interface SetupAnswers {
  type: SiteType;
  name: string;
  /** Content languages as BCP 47 tags. */
  contentLanguages: string[];
  primaryLanguage: string;
  adminLocale: AdminLocale;
  frontendBaseUrl: string;
}

/** Slug of the default post category of the blog preset. */
export const DEFAULT_POST_CATEGORY_SLUG = 'general';

/**
 * Name of the default post category in a language: a neutral word, in the primary language
 * only; editors rename it and add the other languages in the admin.
 */
export function defaultPostCategoryName(locale: string): string {
  return locale.toLowerCase().startsWith('zh') ? '综合' : 'General';
}

/** The configuration a setup wizard run produces: the preset plus the answers. */
export function configFromPreset(answers: SetupAnswers): InstanceConfig {
  const preset = PRESETS[answers.type];
  return validateConfig({
    version: CONFIG_VERSION,
    site: { type: preset.type, name: answers.name, publisher: { type: preset.publisher } },
    languages: {
      content: answers.contentLanguages.map((code) => ({ code })),
      primary: answers.primaryLanguage,
      admin: answers.adminLocale,
    },
    frontend: { baseUrl: answers.frontendBaseUrl },
    modules: { enabled: [...preset.optionalModules] },
    blocks: { available: [...preset.blocks] },
    storage: { mode: 'local' },
    posts: {
      categories: preset.defaultPostCategory
        ? [
            {
              name: { [answers.primaryLanguage]: defaultPostCategoryName(answers.primaryLanguage) },
              slug: DEFAULT_POST_CATEGORY_SLUG,
            },
          ]
        : [],
    },
  });
}
