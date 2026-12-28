-- A module whose code arrives with a new version starts switched off on an instance that
-- exists already (docs/spec/README.md chapters 4 and 29; docs/adr/0055): 1.0 stored the
-- presets' switches for `insights` before the module existed, so without this it would come on
-- by itself with 1.1. The admin switches it on; that is its first time on, and only then the
-- editor role gets its permissions. An instance set up with this version or a later one has no
-- rows here yet when this runs, so its preset decides. Runs once, like every migration; later
-- switches are the admin's. 1.2 does the same for `ai` in a migration of its own.
WITH "switched" AS (
  UPDATE "instance_modules"
     SET "enabled" = false, "updated_at" = now()
   WHERE "module_id" = 'insights' AND "enabled" AND "editor_granted_at" IS NULL
  RETURNING "module_id"
)
INSERT INTO "audit_log" ("action", "target_type", "target_id", "details")
SELECT 'site.module_disable', 'module', "module_id", '{"reason": "upgrade", "version": "1.1"}'::jsonb
  FROM "switched";--> statement-breakpoint
-- The brand terms of the site are capped at 20 from this version on (chapter 3, "站点"); a
-- longer list keeps its first 20, or the stored configuration would no longer validate. The
-- terms taken off are written to the audit log, so the admin can see what went and choose
-- again (docs/adr/0056).
WITH "long" AS (
  SELECT "value" -> 'brandTerms' AS "terms"
    FROM "settings"
   WHERE "key" = 'site'
     AND jsonb_typeof("value" -> 'brandTerms') = 'array'
     AND jsonb_array_length("value" -> 'brandTerms') > 20
), "cut" AS (
  UPDATE "settings"
     SET "value" = jsonb_set(
           "value",
           '{brandTerms}',
           (SELECT jsonb_agg("term" ORDER BY "position")
              FROM jsonb_array_elements("long"."terms") WITH ORDINALITY AS t("term", "position")
             WHERE "position" <= 20)
         ),
         "updated_at" = now()
    FROM "long"
   WHERE "key" = 'site'
)
INSERT INTO "audit_log" ("action", "target_type", "target_id", "details")
SELECT 'site.update', 'settings', 'site',
       jsonb_build_object(
         'reason', 'upgrade',
         'version', '1.1',
         'changed', jsonb_build_array('brandTerms'),
         'removedBrandTerms',
         (SELECT jsonb_agg("term" ORDER BY "position")
            FROM jsonb_array_elements("long"."terms") WITH ORDINALITY AS t("term", "position")
           WHERE "position" > 20)
       )
  FROM "long";
