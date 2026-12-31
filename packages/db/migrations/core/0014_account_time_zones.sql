-- Each account shows times in a zone of its own (docs/spec/README.md chapter 5; docs/adr/0084):
-- the one it chose, or null for the one its browser reports.
ALTER TABLE "users" ADD COLUMN "time_zone" text;--> statement-breakpoint
-- The site's time zone goes. It also said when the daily backup runs, which is in UTC from this
-- version on: the time is converted once, so the backup keeps running at the hour it ran at (by
-- the offset of the day of the upgrade; where the clocks change, it moves by an hour then). The
-- old zone and both times are written to the audit log. A zone PostgreSQL does not know leaves
-- the time as it is. An instance set up with this version has no rows here yet. Runs once.
WITH "site" AS (
  SELECT "value" ->> 'timezone' AS "zone"
    FROM "settings"
   WHERE "key" = 'site' AND "value" ? 'timezone'
), "backup" AS (
  SELECT "site"."zone",
         COALESCE(
           (SELECT "value" ->> 'time' FROM "settings" WHERE "key" = 'backups'),
           '03:00'
         ) AS "before"
    FROM "site"
), "converted" AS (
  SELECT "backup"."zone",
         "backup"."before",
         CASE
           WHEN EXISTS (SELECT 1 FROM pg_timezone_names WHERE "name" = "backup"."zone")
           THEN to_char(
                  ((now() AT TIME ZONE "backup"."zone")::date + "backup"."before"::time)
                    AT TIME ZONE "backup"."zone" AT TIME ZONE 'UTC',
                  'HH24:MI'
                )
           ELSE "backup"."before"
         END AS "after"
    FROM "backup"
), "saved" AS (
  INSERT INTO "settings" ("key", "value")
  SELECT 'backups', jsonb_build_object('time', "after") FROM "converted" WHERE "after" <> "before"
  ON CONFLICT ("key") DO UPDATE
     SET "value" = "settings"."value" || excluded."value", "updated_at" = now()
), "removed" AS (
  UPDATE "settings"
     SET "value" = "value" - 'timezone', "updated_at" = now()
   WHERE "key" = 'site' AND "value" ? 'timezone'
)
INSERT INTO "audit_log" ("action", "target_type", "target_id", "details")
SELECT 'site.update', 'settings', 'site',
       jsonb_build_object(
         'reason', 'upgrade',
         'version', '1.4',
         'changed', jsonb_build_array('timezone'),
         'removedTimeZone', "zone",
         'backupTime', jsonb_build_object('before', "before", 'after', "after")
       )
  FROM "converted";
