-- Rules name addresses only (docs/adr/0047). Whoever a rule mails now is written into it: its own
-- addresses, its accounts in use and, where it named every admin, the admins of this moment. A rule
-- whose accounts are all disabled went to the admins, and a rule left empty on purpose stays so.
WITH "account" AS (
	SELECT "u"."id", "u"."email", "u"."created_at", "o"."key" = 'admin' AS "admin"
	FROM "users" AS "u" JOIN "roles" AS "o" ON "o"."id" = "u"."role_id"
	WHERE "u"."disabled_at" IS NULL
), "own" AS (
	SELECT "r"."id", "e"."email", 0 AS "part", "e"."n" AS "n"
	FROM "inquiry_routing_rules" AS "r",
		jsonb_array_elements_text("r"."emails") WITH ORDINALITY AS "e"("email", "n")
	UNION ALL
	SELECT "ru"."rule_id", "a"."email", 1, row_number() OVER (ORDER BY "a"."created_at", "a"."id")
	FROM "inquiry_routing_users" AS "ru" JOIN "account" AS "a" ON "a"."id" = "ru"."user_id"
), "everyone" AS (
	SELECT * FROM "own"
	UNION ALL
	SELECT "r"."id", "a"."email", 2, row_number() OVER (ORDER BY "a"."created_at", "a"."id")
	FROM "inquiry_routing_rules" AS "r" JOIN "account" AS "a" ON "a"."admin"
	WHERE "r"."to_admins" OR (
		NOT EXISTS (SELECT 1 FROM "own" WHERE "own"."id" = "r"."id")
		AND (NOT "r"."is_default"
			OR EXISTS (SELECT 1 FROM "inquiry_routing_users" AS "ru" WHERE "ru"."rule_id" = "r"."id"))
	)
), "once" AS (
	SELECT DISTINCT ON ("id", lower("email")) * FROM "everyone"
	ORDER BY "id", lower("email"), "part", "n"
), "written" AS (
	SELECT "id", jsonb_agg("email" ORDER BY "part", "n") AS "emails" FROM "once" GROUP BY "id"
)
UPDATE "inquiry_routing_rules" AS "r" SET "emails" = "w"."emails"
FROM "written" AS "w" WHERE "w"."id" = "r"."id";--> statement-breakpoint
DROP TABLE "inquiry_routing_users" CASCADE;--> statement-breakpoint
ALTER TABLE "inquiry_routing_rules" DROP COLUMN "to_admins";
