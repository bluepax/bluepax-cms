// Where Google sends the browser back after an admin signed in and agreed (docs/spec/README.md
// chapter 14, "看板"; docs/adr/0064). Admins only, and only the one who started the
// authorization can finish it: the `state` in the address has to be the one stored for them a
// few minutes ago. Whatever comes of it, the browser goes back to the settings tab, which
// tells how it ended; nothing of the code or the tokens is put into an address or a log.
import { redirect } from '@sveltejs/kit';
import { requirePermission } from '#lib/server/guard.ts';
import { clientIp } from '#lib/server/http.ts';
import {
  completeGoogleAuthorization,
  resumeGoogleSources,
} from '#lib/server/modules/insights/google-auth.ts';
import { googleEndpoints } from '#lib/server/modules/insights/google.ts';
import { INSIGHTS_MANAGE } from '#lib/server/modules/insights/settings.ts';
import {
  encryptionKey,
  getDatabase,
  getJobs,
  googleEndpointOverride,
} from '#lib/server/runtime.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async (event) => {
  const user = requirePermission(event.locals, INSIGHTS_MANAGE);
  const query = event.url.searchParams;
  const db = getDatabase();
  const services = {
    encryptionKey: encryptionKey(),
    endpoints: googleEndpoints(googleEndpointOverride()),
  };
  const result = await completeGoogleAuthorization(
    db,
    { state: query.get('state'), code: query.get('code'), error: query.get('error') },
    user,
    { id: user.id, ip: clientIp(event) },
    services,
  );
  if (result === 'connected') await resumeGoogleSources(db, getJobs(), services);
  redirect(303, `/insights/settings?google=${result}#insights-google`);
};
