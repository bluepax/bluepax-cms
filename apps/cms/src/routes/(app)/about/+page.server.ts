import { clientAddress } from '#lib/server/http.ts';
import { API_MANAGE } from '#lib/server/modules/api/manifest.ts';
import { can } from '#lib/server/modules/users/auth.ts';
import { registry } from '#lib/server/modules.ts';
import { backupsDir, getDatabase, getJobs, uploadsDir } from '#lib/server/runtime.ts';
import { systemStatus } from '#lib/server/system/status.ts';
import type { PageServerLoad } from './$types';

// Version, build number, build time and commit (chapter 27), the same as GET /api/health. Admins
// (`api.manage`, who also hold the Management Tokens) see the system status as well, the same as
// GET /api/manage/v1/system/status (chapter 5, docs/adr/0025); for editors it is not worked out.
export const load: PageServerLoad = async (event) => {
  const { locals } = event;
  const { version, build, builtAt, commit } = __BLUEPAX_BUILD_INFO__;
  const status =
    locals.user && can(locals.user, API_MANAGE)
      ? await systemStatus({
          db: getDatabase(),
          jobs: getJobs(),
          registry,
          uploadsDir: uploadsDir(),
          backupsDir: backupsDir(),
          build: __BLUEPAX_BUILD_INFO__,
          visitor: clientAddress(event),
        })
      : null;
  return { version, build, builtAt, commit, status };
};
