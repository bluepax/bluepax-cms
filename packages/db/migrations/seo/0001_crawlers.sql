CREATE TABLE "crawlers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"token" text NOT NULL,
	"operator" text DEFAULT '' NOT NULL,
	"purpose" text DEFAULT 'other' NOT NULL,
	"builtin" boolean DEFAULT false NOT NULL,
	"ua_match" text,
	"verify_method" text DEFAULT 'none' NOT NULL,
	"verify_source" text,
	"verify_domains" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"ranges" jsonb,
	"ranges_fetched_at" timestamp with time zone,
	"ranges_checked_at" timestamp with time zone,
	"ranges_error" text,
	"blocked" boolean DEFAULT false NOT NULL,
	"tracked" boolean DEFAULT true NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "crawlers_purpose_check" CHECK ("crawlers"."purpose" in ('training', 'search', 'user', 'engine', 'other')),
	CONSTRAINT "crawlers_verify_method_check" CHECK ("crawlers"."verify_method" in ('ip-ranges', 'reverse-dns', 'none'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "crawlers_token_unique" ON "crawlers" USING btree (lower("token"));--> statement-breakpoint
CREATE INDEX "crawlers_position_idx" ON "crawlers" USING btree ("position");--> statement-breakpoint
-- The crawlers robots.txt turned away were names in the `seo.robots` setting (docs/adr/0057):
-- they become rows of the list, in the order they were written, so robots.txt reads the same
-- after the upgrade. The start that follows fills in the rules of the built-in crawlers.
INSERT INTO "crawlers" ("token", "builtin", "blocked", "position")
SELECT t.name, true, true, t.ord::int
  FROM "settings" s,
       jsonb_array_elements_text(s."value"->'blockedAiCrawlers') WITH ORDINALITY AS t(name, ord)
 WHERE s."key" = 'seo.robots'
   AND jsonb_typeof(s."value"->'blockedAiCrawlers') = 'array'
   AND t.name IN ('GPTBot', 'OAI-SearchBot', 'ChatGPT-User', 'ClaudeBot', 'Claude-SearchBot',
                  'Claude-User', 'PerplexityBot', 'Perplexity-User', 'Google-Extended',
                  'Applebot-Extended', 'Meta-ExternalAgent', 'Amazonbot', 'Bytespider', 'CCBot')
ON CONFLICT DO NOTHING;
--> statement-breakpoint
UPDATE "settings" SET "value" = "value" - 'blockedAiCrawlers'
 WHERE "key" = 'seo.robots' AND "value" ? 'blockedAiCrawlers';
