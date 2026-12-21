CREATE TABLE "brands" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"key" text NOT NULL,
	"name" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"logo" uuid,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "catalog_item_relations" (
	"item_id" uuid NOT NULL,
	"related_id" uuid NOT NULL,
	"sort_order" integer NOT NULL,
	CONSTRAINT "catalog_item_relations_item_id_related_id_pk" PRIMARY KEY("item_id","related_id")
);
--> statement-breakpoint
CREATE TABLE "catalog_item_specs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"item_id" uuid NOT NULL,
	"spec_id" uuid NOT NULL,
	"locale" text DEFAULT '' NOT NULL,
	"num_value" numeric,
	"text_value" text,
	"option_id" uuid,
	CONSTRAINT "catalog_item_specs_value_unique" UNIQUE NULLS NOT DISTINCT("item_id","spec_id","locale","option_id")
);
--> statement-breakpoint
CREATE TABLE "catalog_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"catalog_type_id" uuid NOT NULL,
	"category_id" uuid NOT NULL,
	"model" text DEFAULT '' NOT NULL,
	"brand_id" uuid,
	"gallery" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"downloads" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"default_business_type" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "catalog_items_translations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"entity_id" uuid NOT NULL,
	"locale" text NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"description" jsonb NOT NULL,
	"description_text" text DEFAULT '' NOT NULL,
	"applications" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"published_at" timestamp with time zone,
	"modified_at" timestamp with time zone,
	"unpublished_at" timestamp with time zone,
	"seo" jsonb NOT NULL,
	"search_vector" "tsvector" GENERATED ALWAYS AS (setweight(bluepax_search_vector("locale", coalesce("name", '')), 'A') || setweight(bluepax_search_vector("locale", bluepax_search_join("applications") || ' ' || coalesce("seo"->>'metaDescription', '') || ' ' || coalesce("seo"->>'summary', '') || ' ' || bluepax_search_join("seo"->'keywords')), 'B') || setweight(bluepax_search_vector("locale", coalesce("description_text", '')), 'C')) STORED,
	"created_by" uuid,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "catalog_items_translations_status_check" CHECK ("catalog_items_translations"."status" in ('draft', 'in_review', 'published', 'unpublished'))
);
--> statement-breakpoint
CREATE TABLE "catalog_types" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"key" text NOT NULL,
	"name" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"default_business_type" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "categories" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"catalog_type_id" uuid NOT NULL,
	"cover" uuid,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"show_filters" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "categories_translations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"entity_id" uuid NOT NULL,
	"locale" text NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"seo" jsonb NOT NULL,
	"search_vector" "tsvector" GENERATED ALWAYS AS (setweight(bluepax_search_vector("locale", coalesce("name", '')), 'A') || setweight(bluepax_search_vector("locale", coalesce("description", '') || ' ' || coalesce("seo"->>'metaDescription', '') || ' ' || coalesce("seo"->>'summary', '') || ' ' || bluepax_search_join("seo"->'keywords')), 'B')) STORED,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "spec_definitions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"key" text NOT NULL,
	"name" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"unit" text DEFAULT '' NOT NULL,
	"type" text NOT NULL,
	"multiple" boolean DEFAULT false NOT NULL,
	"filterable" boolean DEFAULT false NOT NULL,
	"on_card" boolean DEFAULT false NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "spec_definitions_type_check" CHECK ("spec_definitions"."type" in ('number', 'text', 'enum'))
);
--> statement-breakpoint
CREATE TABLE "spec_options" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"spec_id" uuid NOT NULL,
	"key" text NOT NULL,
	"label" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "spec_scopes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"spec_id" uuid NOT NULL,
	"catalog_type_id" uuid,
	"category_id" uuid,
	CONSTRAINT "spec_scopes_unique" UNIQUE NULLS NOT DISTINCT("spec_id","catalog_type_id","category_id"),
	CONSTRAINT "spec_scopes_target_check" CHECK (("spec_scopes"."catalog_type_id" is null) <> ("spec_scopes"."category_id" is null))
);
--> statement-breakpoint
ALTER TABLE "catalog_item_relations" ADD CONSTRAINT "catalog_item_relations_item_id_catalog_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."catalog_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "catalog_item_relations" ADD CONSTRAINT "catalog_item_relations_related_id_catalog_items_id_fk" FOREIGN KEY ("related_id") REFERENCES "public"."catalog_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "catalog_item_specs" ADD CONSTRAINT "catalog_item_specs_item_id_catalog_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."catalog_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "catalog_item_specs" ADD CONSTRAINT "catalog_item_specs_spec_id_spec_definitions_id_fk" FOREIGN KEY ("spec_id") REFERENCES "public"."spec_definitions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "catalog_item_specs" ADD CONSTRAINT "catalog_item_specs_option_id_spec_options_id_fk" FOREIGN KEY ("option_id") REFERENCES "public"."spec_options"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "catalog_items" ADD CONSTRAINT "catalog_items_catalog_type_id_catalog_types_id_fk" FOREIGN KEY ("catalog_type_id") REFERENCES "public"."catalog_types"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "catalog_items" ADD CONSTRAINT "catalog_items_category_id_categories_id_fk" FOREIGN KEY ("category_id") REFERENCES "public"."categories"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "catalog_items" ADD CONSTRAINT "catalog_items_brand_id_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "public"."brands"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "catalog_items" ADD CONSTRAINT "catalog_items_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "catalog_items_translations" ADD CONSTRAINT "catalog_items_translations_entity_id_catalog_items_id_fk" FOREIGN KEY ("entity_id") REFERENCES "public"."catalog_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "catalog_items_translations" ADD CONSTRAINT "catalog_items_translations_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "catalog_items_translations" ADD CONSTRAINT "catalog_items_translations_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "categories" ADD CONSTRAINT "categories_catalog_type_id_catalog_types_id_fk" FOREIGN KEY ("catalog_type_id") REFERENCES "public"."catalog_types"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "categories_translations" ADD CONSTRAINT "categories_translations_entity_id_categories_id_fk" FOREIGN KEY ("entity_id") REFERENCES "public"."categories"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "spec_options" ADD CONSTRAINT "spec_options_spec_id_spec_definitions_id_fk" FOREIGN KEY ("spec_id") REFERENCES "public"."spec_definitions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "spec_scopes" ADD CONSTRAINT "spec_scopes_spec_id_spec_definitions_id_fk" FOREIGN KEY ("spec_id") REFERENCES "public"."spec_definitions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "spec_scopes" ADD CONSTRAINT "spec_scopes_catalog_type_id_catalog_types_id_fk" FOREIGN KEY ("catalog_type_id") REFERENCES "public"."catalog_types"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "spec_scopes" ADD CONSTRAINT "spec_scopes_category_id_categories_id_fk" FOREIGN KEY ("category_id") REFERENCES "public"."categories"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "brands_key_unique" ON "brands" USING btree ("key");--> statement-breakpoint
CREATE INDEX "catalog_item_relations_related_idx" ON "catalog_item_relations" USING btree ("related_id");--> statement-breakpoint
CREATE INDEX "catalog_item_specs_num_idx" ON "catalog_item_specs" USING btree ("spec_id","num_value");--> statement-breakpoint
CREATE INDEX "catalog_item_specs_text_idx" ON "catalog_item_specs" USING btree ("spec_id","text_value");--> statement-breakpoint
CREATE INDEX "catalog_item_specs_option_idx" ON "catalog_item_specs" USING btree ("option_id");--> statement-breakpoint
CREATE INDEX "catalog_items_list_idx" ON "catalog_items" USING btree ("catalog_type_id","category_id","sort_order");--> statement-breakpoint
CREATE INDEX "catalog_items_category_idx" ON "catalog_items" USING btree ("category_id");--> statement-breakpoint
CREATE INDEX "catalog_items_brand_idx" ON "catalog_items" USING btree ("brand_id");--> statement-breakpoint
CREATE UNIQUE INDEX "catalog_items_translations_entity_locale_unique" ON "catalog_items_translations" USING btree ("entity_id","locale");--> statement-breakpoint
CREATE UNIQUE INDEX "catalog_items_translations_locale_slug_unique" ON "catalog_items_translations" USING btree ("locale","slug");--> statement-breakpoint
CREATE INDEX "catalog_items_translations_list_idx" ON "catalog_items_translations" USING btree ("locale","status","published_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "catalog_items_translations_search_idx" ON "catalog_items_translations" USING gin ("search_vector");--> statement-breakpoint
CREATE UNIQUE INDEX "catalog_types_key_unique" ON "catalog_types" USING btree ("key");--> statement-breakpoint
CREATE INDEX "categories_type_idx" ON "categories" USING btree ("catalog_type_id","sort_order");--> statement-breakpoint
CREATE UNIQUE INDEX "categories_translations_entity_locale_unique" ON "categories_translations" USING btree ("entity_id","locale");--> statement-breakpoint
CREATE UNIQUE INDEX "categories_translations_locale_slug_unique" ON "categories_translations" USING btree ("locale","slug");--> statement-breakpoint
CREATE INDEX "categories_translations_search_idx" ON "categories_translations" USING gin ("search_vector");--> statement-breakpoint
CREATE UNIQUE INDEX "spec_definitions_key_unique" ON "spec_definitions" USING btree ("key");--> statement-breakpoint
CREATE UNIQUE INDEX "spec_options_spec_key_unique" ON "spec_options" USING btree ("spec_id","key");--> statement-breakpoint
CREATE INDEX "spec_scopes_type_idx" ON "spec_scopes" USING btree ("catalog_type_id");--> statement-breakpoint
CREATE INDEX "spec_scopes_category_idx" ON "spec_scopes" USING btree ("category_id");