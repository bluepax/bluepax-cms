import { fail } from '@sveltejs/kit';
import { MONTHLY_LIMIT_MAX } from '@bluepax/presets';
import { AI_LIMITS } from '#lib/ai.ts';
import { field, requirePermission } from '#lib/server/guard.ts';
import { clientIp } from '#lib/server/http.ts';
import { readAiConfig, AI_MANAGE, saveAiLimit } from '#lib/server/modules/ai/settings.ts';
import { aiUsageReport } from '#lib/server/modules/ai/usage.ts';
import { InvalidInputError } from '#lib/server/modules/site/values.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import type { Actions, PageServerLoad } from './$types';

// What AI writing and translation used this month, the monthly limit and the call records
// (chapter 14, "AI 供应商": 调用与费用; docs/adr/0074): admins only, while the module is on.
export const load: PageServerLoad = async ({ locals }) => {
  requirePermission(locals, AI_MANAGE);
  const db = getDatabase();
  return {
    usage: await aiUsageReport(db),
    monthlyLimit: (await readAiConfig(db)).monthlyLimit,
    limitMax: MONTHLY_LIMIT_MAX,
    keepDays: AI_LIMITS.callKeepDays,
  };
};

export const actions: Actions = {
  limit: async (event) => {
    const user = requirePermission(event.locals, AI_MANAGE);
    const form = await event.request.formData();
    try {
      await saveAiLimit(getDatabase(), field(form, 'monthlyLimit'), {
        id: user.id,
        ip: clientIp(event),
      });
    } catch (error) {
      if (!(error instanceof InvalidInputError)) throw error;
      return fail(400, { failed: 'ai-limit', invalid: error.fields });
    }
    return { saved: 'ai-limit' };
  },
};
