import { memoryDeliveryStore, verifyWebhook } from '@bluepax/cms-client';
import { error, json } from '@sveltejs/kit';
import { BLUEPAX_WEBHOOK_SECRET } from '$app/env/private';
import { forgetCached } from '#lib/server/cms.ts';
import type { RequestHandler } from './$types';

// The CMS's webhook (chapter 20, checklist step 1; docs/adr/0022): register
// `<this frontend>/api/bluepax-webhook` and its secret on the CMS page "接入与 API". Each request
// is verified (signature, timestamp, delivery ID seen before), then the cached responses of the
// paths it names are dropped. A repeated delivery gets a 200 without being handled again.

/** Delivery IDs handled in the last 24 hours; one process, so in memory. */
const deliveries = memoryDeliveryStore();

export const POST: RequestHandler = async ({ request }) => {
  // Without a secret there is no webhook: the address does not exist.
  if (!BLUEPAX_WEBHOOK_SECRET) error(404, 'Not found');
  const result = await verifyWebhook(request, {
    secret: BLUEPAX_WEBHOOK_SECRET,
    store: deliveries,
  });
  if (!result.ok) return json({ error: result.reason }, { status: result.status });
  if (result.duplicate) return json({ duplicate: true });
  const { payload } = result;
  try {
    const dropped = payload.event === 'webhook.test' ? 0 : forgetCached(payload);
    console.info(
      `[webhook] ${payload.event} ${result.deliveryId}: ${
        payload.allPaths ? 'all paths' : `${payload.paths.length} paths`
      }, ${dropped} cached responses dropped`,
    );
  } catch (cause) {
    // Let the CMS retry: forget the delivery ID before answering with an error.
    await result.release();
    throw cause;
  }
  return json({ ok: true });
};
