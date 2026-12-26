-- The dashboards read Google with the authorization of a Google account, no longer with a
-- service account (docs/adr/0064). A service account key stored by an earlier build of 1.1 is
-- of no use any more: it is removed, and with it the test and sync state that belonged to it.
-- What was brought back from Google stays.
UPDATE "settings" SET "value" = "value" || '{"testedAt": null, "testError": null}'::jsonb, "updated_at" = now()
WHERE "key" IN ('insights.gsc', 'insights.ga4')
  AND EXISTS (SELECT 1 FROM "settings" WHERE "key" = 'insights.google' AND NOT ("value" ? 'clientId'));--> statement-breakpoint
DELETE FROM "data_source_syncs"
WHERE "key" IN ('gsc', 'ga4')
  AND EXISTS (SELECT 1 FROM "settings" WHERE "key" = 'insights.google' AND NOT ("value" ? 'clientId'));--> statement-breakpoint
DELETE FROM "settings" WHERE "key" = 'insights.google' AND NOT ("value" ? 'clientId');
