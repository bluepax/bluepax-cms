// Settings of the ai module (docs/spec/README.md chapter 14, "AI 供应商"; docs/adr/0074): its
// two permissions and the `ai` section of the instance configuration — the monthly cost
// limit. The providers and their keys are not configuration (providers.ts).
import type { Database, Executor } from '@bluepax/db';
import type { AiConfig } from '@bluepax/presets';
import { audit } from '../../audit.ts';
import { instanceSettings, updateInstanceConfig } from '../../instance.ts';
import type { Actor } from '../site/settings.ts';
import { configInputError, InvalidInputError } from '../site/values.ts';

/**
 * The providers, their keys and models, the defaults, the cost limit, the usage and the call
 * records. Admins only.
 */
export const AI_MANAGE = 'ai.manage';
/** Use AI writing and translation: content, so the editor role gets it. */
export const AI_USE = 'ai.use';

export async function readAiConfig(db: Executor): Promise<AiConfig> {
  return (await instanceSettings(db as Database)).ai;
}

/** The monthly limit in millionths of a US dollar; null while none is set (no limit). */
export const aiLimitMicros = (config: AiConfig): number | null =>
  config.monthlyLimit === null ? null : Math.round(config.monthlyLimit * 1_000_000);

/**
 * Saves what AI writing and translation may cost a month; empty: no limit. Invalid input
 * throws an InvalidInputError naming the field. A change is audited.
 */
export async function saveAiLimit(db: Database, value: string, actor: Actor): Promise<AiConfig> {
  const typed = value.trim().replace(/^\$/, '');
  let monthlyLimit: number | null = null;
  if (typed !== '') {
    monthlyLimit = /^\d+(\.\d+)?$/.test(typed) ? Number(typed) : Number.NaN;
    if (!Number.isFinite(monthlyLimit)) {
      throw new InvalidInputError(['monthlyLimit'], 'must be an amount in US dollars');
    }
  }
  return db.transaction(async (tx) => {
    let result: Awaited<ReturnType<typeof updateInstanceConfig>>;
    try {
      result = await updateInstanceConfig(tx, (config) => ({ ...config, ai: { monthlyLimit } }));
    } catch (error) {
      try {
        configInputError(error, 'ai');
      } catch (invalid) {
        if (!(invalid instanceof InvalidInputError)) throw invalid;
        throw new InvalidInputError(['monthlyLimit'], invalid.message);
      }
    }
    const { before, after } = result;
    if (before.ai.monthlyLimit !== after.ai.monthlyLimit) {
      await audit(tx, {
        action: 'ai.update',
        actorId: actor.id,
        targetType: 'settings',
        targetId: 'ai',
        details: { changed: ['monthlyLimit'], monthlyLimit: after.ai.monthlyLimit },
        ip: actor.ip,
      });
    }
    return after.ai;
  });
}
