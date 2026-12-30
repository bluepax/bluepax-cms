ALTER TABLE "posts_translations" ADD COLUMN "translated_from" text;--> statement-breakpoint
ALTER TABLE "posts_translations" ADD COLUMN "translated_hash" text;--> statement-breakpoint
ALTER TABLE "posts_translations" ADD COLUMN "source_changed_at" timestamp with time zone;