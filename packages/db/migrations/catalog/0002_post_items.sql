CREATE TABLE "post_catalog_items" (
	"post_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"sort_order" integer NOT NULL,
	CONSTRAINT "post_catalog_items_post_id_item_id_pk" PRIMARY KEY("post_id","item_id")
);
--> statement-breakpoint
ALTER TABLE "post_catalog_items" ADD CONSTRAINT "post_catalog_items_post_id_posts_id_fk" FOREIGN KEY ("post_id") REFERENCES "public"."posts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "post_catalog_items" ADD CONSTRAINT "post_catalog_items_item_id_catalog_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."catalog_items"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "post_catalog_items_item_idx" ON "post_catalog_items" USING btree ("item_id");