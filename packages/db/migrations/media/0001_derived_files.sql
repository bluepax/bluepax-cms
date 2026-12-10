ALTER TABLE "media" ADD COLUMN "derived_status" text DEFAULT 'ready' NOT NULL;--> statement-breakpoint
ALTER TABLE "media" ADD COLUMN "derived_error" text;--> statement-breakpoint
ALTER TABLE "media" ADD COLUMN "derived_version" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "media" ADD COLUMN "derived_queued_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "media" ADD COLUMN "derived_updated_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
CREATE INDEX "media_derived_unqueued_idx" ON "media" USING btree ("derived_updated_at") WHERE "media"."derived_status" = 'pending' and "media"."derived_queued_at" is null;--> statement-breakpoint
ALTER TABLE "media" ADD CONSTRAINT "media_derived_status_check" CHECK ("media"."derived_status" in ('pending', 'ready', 'failed'));--> statement-breakpoint
-- Items stored by the synchronous pipeline of M1 got every file at upload; the worker looks
-- again at those that lack one they need (docs/adr/0028): raster images without responsive
-- variants (animated ones need none, the job finds that out) and images used as OG image or
-- site icon without that file.
UPDATE "media" AS m SET "derived_status" = 'pending'
WHERE m."kind" = 'image' AND (
  (m."mime_type" <> 'image/svg+xml' AND NOT EXISTS (
    SELECT 1 FROM "media_objects" o
    WHERE o."media_id" = m."id" AND o."driver" = 'local' AND o."variant" LIKE 'w%'))
  OR (EXISTS (SELECT 1 FROM "media_usages" u WHERE u."media_id" = m."id" AND u."purpose" = 'og')
    AND NOT EXISTS (SELECT 1 FROM "media_objects" o
      WHERE o."media_id" = m."id" AND o."driver" = 'local' AND o."variant" = 'og'))
  OR (EXISTS (SELECT 1 FROM "media_usages" u WHERE u."media_id" = m."id" AND u."purpose" = 'site_icon')
    AND NOT EXISTS (SELECT 1 FROM "media_objects" o
      WHERE o."media_id" = m."id" AND o."driver" = 'local' AND o."variant" = 'favicon'))
);
