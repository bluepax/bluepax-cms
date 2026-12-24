CREATE TABLE "ga4_daily" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "ga4_daily_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"day" date NOT NULL,
	"channel" text NOT NULL,
	"sessions" integer NOT NULL,
	"engaged_sessions" integer NOT NULL,
	"users" integer NOT NULL,
	"views" integer NOT NULL,
	"key_events" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ga4_events_daily" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "ga4_events_daily_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"day" date NOT NULL,
	"event" text NOT NULL,
	"key_events" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ga4_landing_pages_daily" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "ga4_landing_pages_daily_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"day" date NOT NULL,
	"page" text NOT NULL,
	"sessions" integer NOT NULL,
	"engaged_sessions" integer NOT NULL,
	"key_events" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ga4_pages_daily" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "ga4_pages_daily_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"day" date NOT NULL,
	"page" text NOT NULL,
	"post_id" uuid,
	"locale" text,
	"views" integer NOT NULL,
	"users" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ga4_sources_daily" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "ga4_sources_daily_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"day" date NOT NULL,
	"source" text NOT NULL,
	"sessions" integer NOT NULL,
	"engaged_sessions" integer NOT NULL,
	"key_events" integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "ga4_daily_unique" ON "ga4_daily" USING btree ("day","channel");--> statement-breakpoint
CREATE UNIQUE INDEX "ga4_events_daily_unique" ON "ga4_events_daily" USING btree ("day","event");--> statement-breakpoint
CREATE UNIQUE INDEX "ga4_landing_pages_daily_unique" ON "ga4_landing_pages_daily" USING btree ("day","page");--> statement-breakpoint
CREATE UNIQUE INDEX "ga4_pages_daily_unique" ON "ga4_pages_daily" USING btree ("day","page");--> statement-breakpoint
CREATE INDEX "ga4_pages_daily_post_idx" ON "ga4_pages_daily" USING btree ("post_id","day");--> statement-breakpoint
CREATE UNIQUE INDEX "ga4_sources_daily_unique" ON "ga4_sources_daily" USING btree ("day","source");