CREATE TABLE "geo_prompts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"text" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "geo_results" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "geo_results_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"run_id" uuid NOT NULL,
	"prompt_id" uuid,
	"prompt" text NOT NULL,
	"engine" text NOT NULL,
	"model" text NOT NULL,
	"error" text,
	"mentioned" boolean DEFAULT false NOT NULL,
	"cited" boolean DEFAULT false NOT NULL,
	"competitors" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"citations" jsonb,
	"answer" text,
	"searches" integer DEFAULT 0 NOT NULL,
	"input_tokens" integer DEFAULT 0 NOT NULL,
	"output_tokens" integer DEFAULT 0 NOT NULL,
	"cost_micros" bigint DEFAULT 0 NOT NULL,
	"asked_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "geo_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"source" text NOT NULL,
	"requested_by" uuid,
	"planned" integer DEFAULT 0 NOT NULL,
	"answered" integer DEFAULT 0 NOT NULL,
	"failed" integer DEFAULT 0 NOT NULL,
	"skipped" integer DEFAULT 0 NOT NULL,
	"cost_micros" bigint DEFAULT 0 NOT NULL,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "geo_runs_status_check" CHECK ("geo_runs"."status" in ('queued', 'running', 'done', 'stopped', 'failed')),
	CONSTRAINT "geo_runs_source_check" CHECK ("geo_runs"."source" in ('schedule', 'manual'))
);
--> statement-breakpoint
CREATE TABLE "geo_spend" (
	"month" text PRIMARY KEY NOT NULL,
	"spent_micros" bigint DEFAULT 0 NOT NULL,
	"reserved_micros" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "geo_spend_not_negative" CHECK ("geo_spend"."spent_micros" >= 0 and "geo_spend"."reserved_micros" >= 0)
);
--> statement-breakpoint
ALTER TABLE "geo_prompts" ADD CONSTRAINT "geo_prompts_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "geo_results" ADD CONSTRAINT "geo_results_run_id_geo_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."geo_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "geo_results" ADD CONSTRAINT "geo_results_prompt_id_geo_prompts_id_fk" FOREIGN KEY ("prompt_id") REFERENCES "public"."geo_prompts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "geo_runs" ADD CONSTRAINT "geo_runs_requested_by_users_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "geo_prompts_created_idx" ON "geo_prompts" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "geo_results_run_idx" ON "geo_results" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "geo_results_prompt_idx" ON "geo_results" USING btree ("prompt_id","asked_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "geo_results_asked_idx" ON "geo_results" USING btree ("asked_at");--> statement-breakpoint
CREATE INDEX "geo_runs_created_idx" ON "geo_runs" USING btree ("created_at" DESC NULLS LAST);