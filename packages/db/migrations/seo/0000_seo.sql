CREATE TABLE "not_found_log" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "not_found_log_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"day" date NOT NULL,
	"path" text NOT NULL,
	"hits" integer DEFAULT 0 NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_referrer" text,
	"last_user_agent" text
);
--> statement-breakpoint
CREATE TABLE "redirects" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"from_path" text NOT NULL,
	"to_path" text,
	"status" integer NOT NULL,
	"source" text NOT NULL,
	"content_type" text,
	"content_id" uuid,
	"locale" text,
	"created_by" uuid,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "redirects_status_check" CHECK ("redirects"."status" in (301, 410)),
	CONSTRAINT "redirects_target_check" CHECK (("redirects"."status" = 301 and "redirects"."to_path" is not null) or ("redirects"."status" = 410 and "redirects"."to_path" is null)),
	CONSTRAINT "redirects_source_check" CHECK ("redirects"."source" in ('auto', 'manual', 'import'))
);
--> statement-breakpoint
ALTER TABLE "redirects" ADD CONSTRAINT "redirects_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "redirects" ADD CONSTRAINT "redirects_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "not_found_log_day_path_unique" ON "not_found_log" USING btree ("day","path");--> statement-breakpoint
CREATE INDEX "not_found_log_path_idx" ON "not_found_log" USING btree ("path");--> statement-breakpoint
CREATE UNIQUE INDEX "redirects_from_path_unique" ON "redirects" USING btree ("from_path");--> statement-breakpoint
CREATE INDEX "redirects_to_path_idx" ON "redirects" USING btree ("to_path");--> statement-breakpoint
CREATE INDEX "redirects_updated_idx" ON "redirects" USING btree ("updated_at" DESC NULLS LAST);--> statement-breakpoint
-- The default editor role of an instance set up before this module gets the module's content
-- permission once (chapter 3: seo is an editor module); new instances seed it with the roles.
INSERT INTO "role_permissions" ("role_id", "permission") SELECT "id", 'seo.edit' FROM "roles" WHERE "key" = 'editor' ON CONFLICT DO NOTHING;
