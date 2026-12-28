CREATE TABLE "data_source_syncs" (
	"key" text PRIMARY KEY NOT NULL,
	"status" text DEFAULT 'idle' NOT NULL,
	"configured_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_attempt_at" timestamp with time zone,
	"last_success_at" timestamp with time zone,
	"error" text,
	"details" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "data_source_syncs_status_check" CHECK ("data_source_syncs"."status" in ('idle', 'queued', 'running'))
);
--> statement-breakpoint
CREATE TABLE "gsc_daily" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "gsc_daily_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"day" date NOT NULL,
	"country" text NOT NULL,
	"device" text NOT NULL,
	"clicks" integer NOT NULL,
	"impressions" integer NOT NULL,
	"position_sum" double precision NOT NULL
);
--> statement-breakpoint
CREATE TABLE "gsc_inspections" (
	"url" text PRIMARY KEY NOT NULL,
	"path" text NOT NULL,
	"locale" text NOT NULL,
	"home" boolean DEFAULT false NOT NULL,
	"modified_at" timestamp with time zone,
	"verdict" text,
	"coverage_state" text,
	"robots_txt_state" text,
	"indexing_state" text,
	"page_fetch_state" text,
	"google_canonical" text,
	"last_crawl_at" timestamp with time zone,
	"inspected_at" timestamp with time zone,
	"error" text
);
--> statement-breakpoint
CREATE TABLE "gsc_pages_daily" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "gsc_pages_daily_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"day" date NOT NULL,
	"country" text NOT NULL,
	"page" text NOT NULL,
	"locale" text,
	"clicks" integer NOT NULL,
	"impressions" integer NOT NULL,
	"position_sum" double precision NOT NULL
);
--> statement-breakpoint
CREATE TABLE "gsc_queries_daily" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "gsc_queries_daily_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"day" date NOT NULL,
	"country" text NOT NULL,
	"query" text NOT NULL,
	"clicks" integer NOT NULL,
	"impressions" integer NOT NULL,
	"position_sum" double precision NOT NULL
);
--> statement-breakpoint
CREATE TABLE "gsc_query_pages" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "gsc_query_pages_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"country" text NOT NULL,
	"query" text NOT NULL,
	"page" text NOT NULL,
	"clicks" integer NOT NULL,
	"impressions" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "gsc_sitemaps" (
	"path" text PRIMARY KEY NOT NULL,
	"type" text NOT NULL,
	"is_index" boolean NOT NULL,
	"is_pending" boolean NOT NULL,
	"last_submitted_at" timestamp with time zone,
	"last_downloaded_at" timestamp with time zone,
	"warnings" integer NOT NULL,
	"errors" integer NOT NULL,
	"submitted" integer NOT NULL,
	"fetched_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "gsc_daily_unique" ON "gsc_daily" USING btree ("day","country","device");--> statement-breakpoint
CREATE INDEX "gsc_inspections_inspected_idx" ON "gsc_inspections" USING btree ("inspected_at");--> statement-breakpoint
CREATE UNIQUE INDEX "gsc_pages_daily_unique" ON "gsc_pages_daily" USING btree ("country","day","page");--> statement-breakpoint
CREATE UNIQUE INDEX "gsc_queries_daily_unique" ON "gsc_queries_daily" USING btree ("country","day","query");--> statement-breakpoint
CREATE UNIQUE INDEX "gsc_query_pages_unique" ON "gsc_query_pages" USING btree ("country","query","page");