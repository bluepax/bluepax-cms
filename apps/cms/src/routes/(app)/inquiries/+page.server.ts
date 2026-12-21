import { requirePermission } from '#lib/server/guard.ts';
import { instanceSettings } from '#lib/server/instance.ts';
import {
  assignees,
  inquiryFilter,
  listInquiries,
} from '#lib/server/modules/inquiries/inquiries.ts';
import {
  INQUIRIES_EXPORT,
  INQUIRIES_MANAGE,
  INQUIRIES_VIEW,
} from '#lib/server/modules/inquiries/manifest.ts';
import { defaultRuleEmpty } from '#lib/server/modules/inquiries/routing.ts';
import { failedInquiryDeliveries } from '#lib/server/modules/inquiries/webhooks/addresses.ts';
import { can } from '#lib/server/modules/users/auth.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import type { PageServerLoad } from './$types';

// The inquiries, newest first, with the filters the export uses too.
export const load: PageServerLoad = async ({ locals, url }) => {
  const user = requirePermission(locals, INQUIRIES_VIEW);
  const db = getDatabase();
  const { site } = await instanceSettings(db);
  const filter = inquiryFilter(url.searchParams);
  return {
    filter,
    list: await listInquiries(db, filter, site.timezone, Number(url.searchParams.get('page')) || 1),
    assignees: await assignees(db),
    // Most inquiries are handled by mail: say so as long as nobody would get one.
    nobodyTold: await defaultRuleEmpty(db),
    canExport: can(user, INQUIRIES_EXPORT),
    // Pushes that failed lately, for those who can send them again (docs/adr/0048).
    failedPushes: can(user, INQUIRIES_MANAGE) ? await failedInquiryDeliveries(db) : 0,
  };
};
