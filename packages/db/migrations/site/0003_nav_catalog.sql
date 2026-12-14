ALTER TABLE "nav_items" ADD COLUMN "catalog_type_id" uuid;--> statement-breakpoint
ALTER TABLE "nav_items" ADD COLUMN "catalog_category_id" uuid;--> statement-breakpoint
ALTER TABLE "nav_items" ADD COLUMN "catalog_item_id" uuid;--> statement-breakpoint
CREATE INDEX "nav_items_catalog_type_idx" ON "nav_items" USING btree ("catalog_type_id");--> statement-breakpoint
CREATE INDEX "nav_items_catalog_category_idx" ON "nav_items" USING btree ("catalog_category_id");--> statement-breakpoint
CREATE INDEX "nav_items_catalog_item_idx" ON "nav_items" USING btree ("catalog_item_id");