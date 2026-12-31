ALTER TABLE "posts_translations" ADD COLUMN "ai_translation_id" uuid;--> statement-breakpoint
ALTER TABLE "posts_translations" ADD COLUMN "ai_before" jsonb;