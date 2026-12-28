// Settings of the insights module (docs/spec/README.md chapter 14, "看板"; docs/adr/0055): the
// `insights` section of the instance configuration, edited on the dashboards' settings tab by
// admins only. Credentials of data sources and monitoring engines are not part of it: they are
// stored encrypted by the features that use them. The brand terms are the site's.
import {
  DEFAULT_INSIGHTS_RANGE,
  INSIGHTS_RANGES,
  type InsightsConfig,
  type InsightsRange,
} from '@bluepax/presets';
import type { Database } from '@bluepax/db';
import { audit } from '../../audit.ts';
import { instanceSettings, updateInstanceConfig } from '../../instance.ts';
import type { Actor } from '../site/settings.ts';
import { configInputError, InvalidInputError } from '../site/values.ts';

/** See every panel of the dashboards: content, so the editor role gets it. */
export const INSIGHTS_VIEW = 'insights.view';
/**
 * The dashboards' settings: the default country, and from the later 1.1 features the
 * credentials of data sources, the monitoring engines and the cost limit. Admins only.
 */
export const INSIGHTS_MANAGE = 'insights.manage';

/** The range of days a dashboard page was asked for (`?days=`); the default for anything else. */
export function insightsRange(url: URL): InsightsRange {
  const days = Number(url.searchParams.get('days'));
  return (INSIGHTS_RANGES as readonly number[]).includes(days)
    ? (days as InsightsRange)
    : DEFAULT_INSIGHTS_RANGE;
}

export interface InsightsSettings extends InsightsConfig {
  /** The site's brand terms (`site.brandTerms`), which the dashboards use as they are. */
  brandTerms: string[];
}

export async function readInsights(db: Database): Promise<InsightsSettings> {
  const settings = await instanceSettings(db);
  return { ...settings.insights, brandTerms: settings.site.brandTerms };
}

export interface InsightsInput {
  /** An ISO 3166-1 alpha-2 code, or empty for all countries. */
  defaultCountry: string;
}

/**
 * Saves the dashboards' settings. Invalid input throws an InvalidInputError naming the fields.
 * A change is audited. Nothing of it reaches the frontend, so no webhook is sent.
 */
export async function saveInsights(
  db: Database,
  input: InsightsInput,
  actor: Actor,
): Promise<InsightsConfig> {
  return db.transaction(async (tx) => {
    let result: Awaited<ReturnType<typeof updateInstanceConfig>>;
    try {
      result = await updateInstanceConfig(tx, (config) => ({
        ...config,
        insights: { ...config.insights, defaultCountry: input.defaultCountry },
      }));
    } catch (error) {
      configInputError(error, 'insights');
    }
    const { before, after } = result;
    if (result.changed.includes('insights')) {
      const fields = (Object.keys(after.insights) as (keyof InsightsConfig)[]).filter(
        (key) => JSON.stringify(before.insights[key]) !== JSON.stringify(after.insights[key]),
      );
      await audit(tx, {
        action: 'insights.update',
        actorId: actor.id,
        targetType: 'settings',
        targetId: 'insights',
        details: { changed: fields, defaultCountry: after.insights.defaultCountry },
        ip: actor.ip,
      });
    }
    return after.insights;
  });
}

/**
 * Saves the host names an admin adds to the built-in AI assistants (chapter 14, "AI 引荐流量";
 * docs/adr/0059), one per line of `text`. A line that is no host name, or too many lines,
 * throws an InvalidInputError for `aiSources`. A change is audited.
 */
export async function saveAiSources(db: Database, text: string, actor: Actor): Promise<string[]> {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
  return db.transaction(async (tx) => {
    let result: Awaited<ReturnType<typeof updateInstanceConfig>>;
    try {
      result = await updateInstanceConfig(tx, (config) => ({
        ...config,
        insights: { ...config.insights, aiSources: lines },
      }));
    } catch (error) {
      try {
        configInputError(error, 'insights');
      } catch (invalid) {
        if (!(invalid instanceof InvalidInputError)) throw invalid;
        throw new InvalidInputError(['aiSources'], invalid.message);
      }
    }
    const { before, after } = result;
    if (JSON.stringify(before.insights.aiSources) !== JSON.stringify(after.insights.aiSources)) {
      await audit(tx, {
        action: 'insights.update',
        actorId: actor.id,
        targetType: 'settings',
        targetId: 'insights',
        details: { changed: ['aiSources'], aiSources: after.insights.aiSources },
        ip: actor.ip,
      });
    }
    return after.insights.aiSources;
  });
}
