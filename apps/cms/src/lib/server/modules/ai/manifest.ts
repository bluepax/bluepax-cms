import { defineModule } from '@bluepax/core';
import { aiConfigSchema } from '@bluepax/presets';
import { AI_MANAGE, AI_USE } from './settings.ts';

// ai module (chapter 4; chapter 14, "AI 供应商"; docs/adr/0073, 0074), optional, new in 1.3:
// the providers AI writing and translation call, the record of every call and the monthly
// cost. Whoever may use it (`ai.use`, editors included) writes with it (docs/adr/0076), will
// translate with it once that is there, and maintains the brand fact library (docs/adr/0075); the
// providers, keys, defaults, limit, usage and prompt templates are for admins only
// (`ai.manage`). While it is off the menu entry, the pages and its system-status check
// are gone, nothing is called and everything stored stays.
export const aiModule = defineModule({
  id: 'ai',
  version: '1.3.0',
  // Writing produces posts; the brand and the languages are the site's.
  dependsOn: ['posts', 'site'],
  migrations: 'ai',
  permissions: [
    { name: AI_USE, kind: 'content' },
    { name: AI_MANAGE, kind: 'settings' },
  ],
  // One entry: whoever may use AI lands on writing, the first tab; an account that only
  // manages it on the providers (the menu keeps the first entry of a label a user may see;
  // docs/adr/0076).
  menu: [
    { label: 'nav_ai', href: '/ai/writing', permission: AI_USE },
    { label: 'nav_ai', href: '/ai', permission: AI_MANAGE },
  ],
  settings: { ai: aiConfigSchema.parse(undefined) },
});
