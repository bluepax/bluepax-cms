ALTER TABLE "catalog_items_translations" ADD COLUMN "source" text DEFAULT 'manual' NOT NULL;--> statement-breakpoint
ALTER TABLE "catalog_items_translations" ADD COLUMN "ai_reviewed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "catalog_items_translations" ADD COLUMN "ai_reviewed_by" uuid;--> statement-breakpoint
ALTER TABLE "catalog_items_translations" ADD COLUMN "translated_from" text;--> statement-breakpoint
ALTER TABLE "catalog_items_translations" ADD COLUMN "translated_hash" text;--> statement-breakpoint
ALTER TABLE "catalog_items_translations" ADD COLUMN "source_changed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "catalog_items_translations" ADD CONSTRAINT "catalog_items_translations_ai_reviewed_by_users_id_fk" FOREIGN KEY ("ai_reviewed_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "catalog_items_translations" ADD CONSTRAINT "catalog_items_translations_source_check" CHECK ("catalog_items_translations"."source" in ('manual', 'ai'));