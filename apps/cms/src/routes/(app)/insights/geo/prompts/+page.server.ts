import { GEO_LIMITS } from '#lib/insights.ts';
import { field, requirePermission } from '#lib/server/guard.ts';
import { addPrompt } from '#lib/server/modules/insights/geo-prompts.ts';
import { promptStandings } from '#lib/server/modules/insights/geo-report.ts';
import { testedEngines } from '#lib/server/modules/insights/geo.ts';
import { INSIGHTS_VIEW } from '#lib/server/modules/insights/settings.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import type { Actions, PageServerLoad } from './$types';
import { promptAction } from './actions.ts';

// The question library of citation monitoring (chapter 14, "引用监测"; docs/adr/0060): what is
// asked of every monitoring engine, kept by whoever may view the dashboards.
export const load: PageServerLoad = async ({ locals }) => {
  requirePermission(locals, INSIGHTS_VIEW);
  const db = getDatabase();
  return {
    prompts: await promptStandings(db),
    engines: await testedEngines(db),
    max: GEO_LIMITS.prompts,
    length: GEO_LIMITS.promptLength,
  };
};

export const actions: Actions = {
  add: (event) =>
    promptAction(event, 'prompt-added', (actor, form) =>
      addPrompt(getDatabase(), field(form, 'text'), actor),
    ),
};
