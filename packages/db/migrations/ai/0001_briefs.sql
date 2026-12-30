CREATE TABLE "ai_briefs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"topic" text NOT NULL,
	"locale" text NOT NULL,
	"keywords" text DEFAULT '' NOT NULL,
	"intent" text DEFAULT '' NOT NULL,
	"audience" text DEFAULT '' NOT NULL,
	"outline" text DEFAULT '' NOT NULL,
	"catalog_items" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"link_posts" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"link_lines" text DEFAULT '' NOT NULL,
	"origin" jsonb DEFAULT '{"kind":"manual"}'::jsonb NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"error" text,
	"job_id" uuid,
	"requested_by" uuid,
	"queued_at" timestamp with time zone,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"post_id" uuid,
	"alt_suggestions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"grounding" jsonb,
	"created_by" uuid,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_briefs_status" CHECK ("ai_briefs"."status" in ('draft', 'queued', 'running', 'failed', 'done'))
);
--> statement-breakpoint
ALTER TABLE "ai_briefs" ADD CONSTRAINT "ai_briefs_requested_by_users_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_briefs" ADD CONSTRAINT "ai_briefs_post_id_posts_id_fk" FOREIGN KEY ("post_id") REFERENCES "public"."posts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_briefs" ADD CONSTRAINT "ai_briefs_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_briefs" ADD CONSTRAINT "ai_briefs_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ai_briefs_updated_at_idx" ON "ai_briefs" USING btree ("updated_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "ai_briefs_post_idx" ON "ai_briefs" USING btree ("post_id");