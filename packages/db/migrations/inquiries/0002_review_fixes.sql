ALTER TABLE "inquiries" ADD COLUMN "released_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "inquiries" ADD COLUMN "submission_key" text;--> statement-breakpoint
ALTER TABLE "inquiries" ADD CONSTRAINT "inquiries_submission_key_unique" UNIQUE("submission_key");--> statement-breakpoint
-- Inquiries of the honeypot that somebody took out of the spam before this column existed, also
-- when they were marked as spam again later, which only the audit log still knows: they are
-- released, so they are neither deleted nor announced now (docs/adr/0046).
UPDATE "inquiries" AS "i" SET "released_at" = coalesce("log"."at", "i"."updated_at")
FROM "inquiries" AS "j" LEFT JOIN (
	SELECT "target_id", min("at") AS "at" FROM "audit_log"
	WHERE "action" = 'inquiries.update' AND "details" -> 'status' ->> 'from' = 'spam'
	GROUP BY "target_id"
) AS "log" ON "log"."target_id" = "j"."id"::text
WHERE "i"."id" = "j"."id" AND "i"."honeypot_at" IS NOT NULL
	AND ("i"."status" <> 'spam' OR "log"."at" IS NOT NULL);
