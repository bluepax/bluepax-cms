ALTER TABLE "catalog_items_translations" ADD COLUMN "ai_translation_id" uuid;--> statement-breakpoint
ALTER TABLE "catalog_items_translations" ADD COLUMN "ai_before" jsonb;