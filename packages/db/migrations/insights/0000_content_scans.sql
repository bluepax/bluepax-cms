CREATE TABLE "content_issues" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"scan_id" uuid NOT NULL,
	"category" text NOT NULL,
	"entity_type" text NOT NULL,
	"entity_id" uuid NOT NULL,
	"locale" text NOT NULL,
	"title" text NOT NULL,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"position" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "content_scans" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"source" text NOT NULL,
	"requested_by" uuid,
	"scanned" integer DEFAULT 0 NOT NULL,
	"counts" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "content_scans_status_check" CHECK ("content_scans"."status" in ('queued', 'running', 'done', 'failed')),
	CONSTRAINT "content_scans_source_check" CHECK ("content_scans"."source" in ('schedule', 'manual'))
);
--> statement-breakpoint
ALTER TABLE "content_issues" ADD CONSTRAINT "content_issues_scan_id_content_scans_id_fk" FOREIGN KEY ("scan_id") REFERENCES "public"."content_scans"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "content_scans" ADD CONSTRAINT "content_scans_requested_by_users_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "content_issues_scan_idx" ON "content_issues" USING btree ("scan_id","category","position");--> statement-breakpoint
CREATE INDEX "content_scans_finished_idx" ON "content_scans" USING btree ("finished_at" DESC NULLS LAST);