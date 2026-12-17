CREATE TABLE "inquiry_routing_rules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"condition" text,
	"field_key" text DEFAULT '' NOT NULL,
	"values" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"legal_entity_id" uuid,
	"to_admins" boolean DEFAULT false NOT NULL,
	"emails" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inquiry_routing_condition_check" CHECK (("inquiry_routing_rules"."condition" is null) = "inquiry_routing_rules"."is_default"),
	CONSTRAINT "inquiry_routing_condition_values" CHECK ("inquiry_routing_rules"."condition" in ('business_type', 'catalog_type', 'field'))
);
--> statement-breakpoint
CREATE TABLE "inquiry_routing_users" (
	"rule_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	CONSTRAINT "inquiry_routing_users_rule_id_user_id_pk" PRIMARY KEY("rule_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "inquiries" ADD COLUMN "legal_entity_id" uuid;--> statement-breakpoint
ALTER TABLE "inquiries" ADD COLUMN "legal_entity" jsonb;--> statement-breakpoint
ALTER TABLE "inquiry_routing_rules" ADD CONSTRAINT "inquiry_routing_rules_legal_entity_id_legal_entities_id_fk" FOREIGN KEY ("legal_entity_id") REFERENCES "public"."legal_entities"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inquiry_routing_users" ADD CONSTRAINT "inquiry_routing_users_rule_id_inquiry_routing_rules_id_fk" FOREIGN KEY ("rule_id") REFERENCES "public"."inquiry_routing_rules"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inquiry_routing_users" ADD CONSTRAINT "inquiry_routing_users_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "inquiry_routing_default_unique" ON "inquiry_routing_rules" USING btree ("is_default") WHERE "inquiry_routing_rules"."is_default";--> statement-breakpoint
-- Instances that started from the corporate preset before routing existed get its default rule
-- (docs/spec/README.md chapter 2, "通用种子"): every admin is told. New ones are seeded.
INSERT INTO "inquiry_routing_rules" ("is_default", "to_admins")
SELECT true, true FROM "settings" WHERE "key" = 'instance' AND "value" ->> 'preset' = 'corporate';
