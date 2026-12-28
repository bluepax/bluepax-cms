import { m } from '#lib/paraglide/messages.js';

const errors: Record<string, () => string> = {
  prompt_empty: m.insights_geo_prompt_error_empty,
  prompt_too_long: m.insights_geo_prompt_error_too_long,
  prompt_duplicate: m.insights_geo_prompt_error_duplicate,
  prompt_too_many: m.insights_geo_prompt_error_too_many,
  prompt_not_found: m.insights_geo_prompt_error_not_found,
};

/** What the question library's actions answer with when they refuse. */
export const promptErrorText = (code: string): string => errors[code]?.() ?? m.settings_invalid();
