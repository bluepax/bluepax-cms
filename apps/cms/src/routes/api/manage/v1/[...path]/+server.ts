// Management API v1 (docs/spec/README.md chapter 19, docs/adr/0025): every request goes through
// handleManageRequest, which authenticates, limits and routes it.
import { clientAddress, clientIp } from '#lib/server/http.ts';
import { handleManageRequest } from '#lib/server/manage/http.ts';
import { registry } from '#lib/server/modules.ts';
import { backupsDir, getDatabase, getJobs, uploadsDir } from '#lib/server/runtime.ts';
import { systemStatus } from '#lib/server/system/status.ts';
import type { RequestHandler } from './$types';

const handle: RequestHandler = (event) =>
  handleManageRequest(event.request, {
    db: getDatabase(),
    // adapter-node takes it from ORIGIN, which production sets to the CMS's public URL.
    origin: event.url.origin,
    clientIp: clientIp(event),
    jobs: getJobs(),
    systemStatus: () =>
      systemStatus({
        db: getDatabase(),
        jobs: getJobs(),
        registry,
        uploadsDir: uploadsDir(),
        backupsDir: backupsDir(),
        build: __BLUEPAX_BUILD_INFO__,
        visitor: clientAddress(event),
      }),
  });

export const GET = handle;
export const POST = handle;
export const fallback = handle;
