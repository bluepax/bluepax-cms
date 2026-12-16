ALTER TABLE "frontends" ADD COLUMN "form_key_hash" text;--> statement-breakpoint
ALTER TABLE "frontends" ADD COLUMN "form_key_changed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "frontends" ADD COLUMN "form_key_last_used_at" timestamp with time zone;