-- The `ai` module arrives with 1.3 and starts switched off on an instance that exists already
-- (docs/spec/README.md chapters 4 and 29; docs/adr/0073, 0074), the way `insights` did with
-- 1.1 (0012): 1.0 stored the presets' switch for `ai` before the module existed, so without
-- this it would come on by itself. The admin switches it on; that is its first time on, and
-- only then the editor role gets its permission. An instance set up with this version or a
-- later one has no rows here yet when this runs, so its preset decides. Runs once.
WITH "switched" AS (
  UPDATE "instance_modules"
     SET "enabled" = false, "updated_at" = now()
   WHERE "module_id" = 'ai' AND "enabled" AND "editor_granted_at" IS NULL
  RETURNING "module_id"
)
INSERT INTO "audit_log" ("action", "target_type", "target_id", "details")
SELECT 'site.module_disable', 'module', "module_id", '{"reason": "upgrade", "version": "1.3"}'::jsonb
  FROM "switched";
