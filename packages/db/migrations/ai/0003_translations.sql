CREATE TABLE "ai_translations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"entity_type" text NOT NULL,
	"entity_id" uuid NOT NULL,
	"title" text DEFAULT '' NOT NULL,
	"source_locale" text NOT NULL,
	"target_locale" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"error" text,
	"job_id" uuid,
	"requested_by" uuid,
	"queued_at" timestamp with time zone,
	"started_at" timestamp with time zone,
	"progress_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"calls_total" integer DEFAULT 0 NOT NULL,
	"calls_done" integer DEFAULT 0 NOT NULL,
	"created" boolean DEFAULT false NOT NULL,
	"grounding" text,
	"verified_claims" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"alt_suggestions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_translations_status" CHECK ("ai_translations"."status" in ('queued', 'running', 'failed', 'done')),
	CONSTRAINT "ai_translations_type" CHECK ("ai_translations"."entity_type" in ('post', 'page', 'catalog_item'))
);
--> statement-breakpoint
ALTER TABLE "ai_translations" ADD CONSTRAINT "ai_translations_requested_by_users_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ai_translations_updated_at_idx" ON "ai_translations" USING btree ("updated_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "ai_translations_entity_idx" ON "ai_translations" USING btree ("entity_type","entity_id","target_locale");--> statement-breakpoint
CREATE UNIQUE INDEX "ai_translations_running_unique" ON "ai_translations" USING btree ("entity_type","entity_id","target_locale") WHERE "ai_translations"."status" in ('queued', 'running');