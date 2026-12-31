import { m } from '#lib/paraglide/messages.js';
import { audit } from '#lib/server/audit.ts';
import { requirePermission } from '#lib/server/guard.ts';
import { clientIp } from '#lib/server/http.ts';
import { instanceSettings } from '#lib/server/instance.ts';
import { log } from '#lib/server/log.ts';
import { exportCsv } from '#lib/server/modules/inquiries/export.ts';
import { countInquiries, inquiryFilter } from '#lib/server/modules/inquiries/inquiries.ts';
import { INQUIRIES_EXPORT, INQUIRIES_MANAGE } from '#lib/server/modules/inquiries/manifest.ts';
import { can } from '#lib/server/modules/users/auth.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import type { RequestHandler } from './$types';

/** Headers and status names of the file; a column without a message keeps its own name. */
function label(column: string): string {
  const messages = m as unknown as Record<string, (() => string) | undefined>;
  return messages[`inquiries_csv_${column}`]?.() ?? column;
}

// The inquiries of the list's filter as CSV. Recorded in the audit log: who took how many.
export const GET: RequestHandler = async (event) => {
  const user = requirePermission(event.locals, INQUIRIES_EXPORT);
  const db = getDatabase();
  const config = await instanceSettings(db);
  const filter = inquiryFilter(event.url.searchParams);
  const timeZone = event.locals.timeZone;
  await audit(db, {
    action: 'inquiries.export',
    actorId: user.id,
    targetType: 'inquiry',
    details: { count: await countInquiries(db, filter, timeZone) },
    ip: clientIp(event),
  });
  const csv = exportCsv(db, filter, {
    config: config.inquiries,
    primary: config.languages.primary,
    timeZone,
    technical: can(user, INQUIRIES_MANAGE),
    label,
  });
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await csv.next();
        if (done) controller.close();
        else controller.enqueue(encoder.encode(value));
      } catch (error) {
        // The download breaks off, so nobody takes half a file for the whole one.
        log('error', 'inquiry export failed', {
          error: error instanceof Error ? error.name : 'unknown',
        });
        controller.error(error);
      }
    },
    async cancel() {
      await csv.return(undefined);
    },
  });
  const day = new Date().toISOString().slice(0, 10);
  return new Response(body, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="inquiries-${day}.csv"`,
      'Cache-Control': 'no-store',
    },
  });
};
