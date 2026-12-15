CREATE TABLE "offline_addresses" (
	"entity_type" text NOT NULL,
	"entity_id" uuid NOT NULL,
	"locale" text NOT NULL,
	"path" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "offline_addresses_entity_type_entity_id_locale_pk" PRIMARY KEY("entity_type","entity_id","locale")
);
