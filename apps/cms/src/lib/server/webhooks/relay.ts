// Hands written webhook deliveries to the `webhook` queue (docs/adr/0022). Modules only write the
// row, in the transaction of their change; the worker picks up pending rows that were not handed
// over yet and sends one job per row, its ID the delivery ID (see outbox.ts next door).
import { schema, type Database } from '@bluepax/db';
import type { Jobs } from '@bluepax/jobs';
import { relayOutbox } from '../outbox.ts';

/** How often the worker looks for new deliveries (pg-boss polls its queues as often). */
export const RELAY_INTERVAL_MS = 2_000;

/** Hands pending deliveries to the queue; returns how many. */
export const relayDeliveries = (db: Database, jobs: Pick<Jobs, 'send'>): Promise<number> =>
  relayOutbox(db, schema.webhookDeliveries, (id) =>
    jobs.send('webhook', { deliveryId: id }, { id }),
  );
