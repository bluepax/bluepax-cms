// Inquiry API v1 (docs/spec/README.md chapter 15, docs/adr/0044): every request goes through
// handleInquiryRequest, which checks the module, the form key and the limits.
import { clientIp } from '#lib/server/http.ts';
import { handleInquiryRequest } from '#lib/server/inquiry/http.ts';
import { registry } from '#lib/server/modules.ts';
import { encryptionKey, getDatabase, turnstileEndpointOverride } from '#lib/server/runtime.ts';
import type { RequestHandler } from './$types';

const handle: RequestHandler = (event) =>
  handleInquiryRequest(event.request, {
    db: getDatabase(),
    registry,
    // adapter-node takes it from ORIGIN, which production sets to the CMS's public URL.
    origin: event.url.origin,
    clientIp: clientIp(event),
    turnstile: { key: encryptionKey(), endpoint: turnstileEndpointOverride() },
  });

export const GET = handle;
export const POST = handle;
export const fallback = handle;
