CREATE TABLE "ai_calls" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"month" text NOT NULL,
	"purpose" text NOT NULL,
	"actor_id" uuid,
	"provider_id" uuid,
	"provider_name" text NOT NULL,
	"provider_kind" text NOT NULL,
	"model" text NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"error" text,
	"input_tokens" integer DEFAULT 0 NOT NULL,
	"output_tokens" integer DEFAULT 0 NOT NULL,
	"cost_micros" bigint DEFAULT 0 NOT NULL,
	"reserved_micros" bigint DEFAULT 0 NOT NULL,
	"priced" boolean NOT NULL,
	"duration_ms" integer,
	CONSTRAINT "ai_calls_purpose" CHECK ("ai_calls"."purpose" in ('writing', 'translation', 'test')),
	CONSTRAINT "ai_calls_status" CHECK ("ai_calls"."status" in ('running', 'ok', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "ai_providers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"base_url" text NOT NULL,
	"secret" text NOT NULL,
	"key_tail" text NOT NULL,
	"models" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"source" jsonb,
	"tested_at" timestamp with time zone,
	"test_error" text,
	"test_unlisted" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_providers_kind" CHECK ("ai_providers"."kind" in ('openai', 'anthropic'))
);
--> statement-breakpoint
CREATE TABLE "ai_spend" (
	"month" text PRIMARY KEY NOT NULL,
	"spent_micros" bigint DEFAULT 0 NOT NULL,
	"reserved_micros" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_spend_not_negative" CHECK ("ai_spend"."spent_micros" >= 0 and "ai_spend"."reserved_micros" >= 0)
);
--> statement-breakpoint
ALTER TABLE "ai_calls" ADD CONSTRAINT "ai_calls_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_calls" ADD CONSTRAINT "ai_calls_provider_id_ai_providers_id_fk" FOREIGN KEY ("provider_id") REFERENCES "public"."ai_providers"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ai_calls_started_at_idx" ON "ai_calls" USING btree ("started_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "ai_calls_month_idx" ON "ai_calls" USING btree ("month");--> statement-breakpoint
CREATE INDEX "ai_calls_provider_idx" ON "ai_calls" USING btree ("provider_id","started_at" DESC NULLS LAST);