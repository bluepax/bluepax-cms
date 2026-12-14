-- When a module's blocks were offered to the available blocks (docs/adr/0040): once, the first
-- time the module is on with its code in place. Modules that had that first time already were
-- initialised or switched on by a version that handled their blocks then, so they count as
-- offered. Not the catalog: instances that had it on before blocks 7 and 8 could be edited get
-- them once, at the first start of this version.
ALTER TABLE "instance_modules" ADD COLUMN "blocks_offered_at" timestamp with time zone;--> statement-breakpoint
UPDATE "instance_modules" SET "blocks_offered_at" = "editor_granted_at" WHERE "module_id" <> 'catalog';
