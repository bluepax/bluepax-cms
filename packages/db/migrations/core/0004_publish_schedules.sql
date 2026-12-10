CREATE TABLE "publish_schedules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"entity_type" text NOT NULL,
	"entity_id" uuid NOT NULL,
	"locale" text NOT NULL,
	"publish_at" timestamp with time zone NOT NULL,
	"status" text DEFAULT 'scheduled' NOT NULL,
	"job_id" uuid NOT NULL,
	"confirm_shared" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"scheduled_by" uuid,
	"error" text,
	"error_details" jsonb,
	"failed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "publish_schedules_status_check" CHECK ("publish_schedules"."status" in ('scheduled', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "publish_schedules" ADD CONSTRAINT "publish_schedules_scheduled_by_users_id_fk" FOREIGN KEY ("scheduled_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "publish_schedules_entity_locale_unique" ON "publish_schedules" USING btree ("entity_type","entity_id","locale");--> statement-breakpoint
CREATE INDEX "publish_schedules_publish_at_idx" ON "publish_schedules" USING btree ("publish_at");