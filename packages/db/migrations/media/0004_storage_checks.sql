CREATE TABLE "storage_checks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"source" text NOT NULL,
	"requested_by" uuid,
	"token_id" uuid,
	"urls" jsonb,
	"local_base_url" text NOT NULL,
	"phase" text,
	"total" integer,
	"checked" integer DEFAULT 0 NOT NULL,
	"result" jsonb,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "storage_checks_status_check" CHECK ("storage_checks"."status" in ('queued', 'running', 'done', 'failed')),
	CONSTRAINT "storage_checks_source_check" CHECK ("storage_checks"."source" in ('admin', 'api'))
);
--> statement-breakpoint
ALTER TABLE "storage_checks" ADD CONSTRAINT "storage_checks_requested_by_users_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "storage_checks_created_idx" ON "storage_checks" USING btree ("created_at" DESC NULLS LAST);