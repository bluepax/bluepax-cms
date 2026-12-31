ALTER TABLE "pages_translations" ADD COLUMN "ai_translation_id" uuid;--> statement-breakpoint
ALTER TABLE "pages_translations" ADD COLUMN "ai_before" jsonb;