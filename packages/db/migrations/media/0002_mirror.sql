CREATE TABLE "media_deletions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"driver" text NOT NULL,
	"key" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"queued_at" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "media_deletions_status_check" CHECK ("media_deletions"."status" in ('pending', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "media_objects" ADD COLUMN "queued_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "media_objects" ADD COLUMN "cache_control" text;--> statement-breakpoint
CREATE UNIQUE INDEX "media_deletions_driver_key_unique" ON "media_deletions" USING btree ("driver","key");--> statement-breakpoint
CREATE INDEX "media_deletions_status_idx" ON "media_deletions" USING btree ("driver","status");--> statement-breakpoint
ALTER TABLE "media_objects" ADD CONSTRAINT "media_objects_status_check" CHECK ("media_objects"."status" in ('pending', 'synced', 'failed'));--> statement-breakpoint
-- Objects on a mirror (R2) are deleted by the worker (docs/adr/0029). A mirror row can go away
-- with a replacement, a deletion or the cascade of its media item; this trigger writes the
-- deletion in that same transaction, whatever code path removed the row, so it survives R2
-- being down. Local rows are left out: their files are deleted by the request itself.
CREATE FUNCTION bluepax_media_mirror_deleted() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO media_deletions (driver, key)
  VALUES (OLD.driver, OLD.key)
  ON CONFLICT (driver, key) DO UPDATE
    SET status = 'pending', queued_at = NULL, attempts = 0, last_error = NULL, updated_at = now();
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER media_objects_mirror_deleted
AFTER DELETE ON media_objects
FOR EACH ROW WHEN (OLD.driver <> 'local')
EXECUTE FUNCTION bluepax_media_mirror_deleted();
