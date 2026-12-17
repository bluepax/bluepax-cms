CREATE TABLE "inquiry_webhook_deliveries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text DEFAULT 'inquiry' NOT NULL,
	"webhook_id" uuid,
	"webhook_name" text NOT NULL,
	"template" text NOT NULL,
	"inquiry_id" uuid,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"response_status" integer,
	"error" text,
	"error_detail" text,
	"queued_at" timestamp with time zone,
	"last_attempt_at" timestamp with time zone,
	"delivered_at" timestamp with time zone,
	"failed_at" timestamp with time zone,
	"resend_of" uuid,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inquiry_webhook_deliveries_status_check" CHECK ("inquiry_webhook_deliveries"."status" in ('pending', 'delivered', 'failed')),
	CONSTRAINT "inquiry_webhook_deliveries_kind_check" CHECK ("inquiry_webhook_deliveries"."kind" in ('inquiry', 'test'))
);
--> statement-breakpoint
CREATE TABLE "inquiry_webhooks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"template" text NOT NULL,
	"url" text NOT NULL,
	"url_hint" text NOT NULL,
	"secret" text,
	"secret_changed_at" timestamp with time zone,
	"enabled" boolean DEFAULT true NOT NULL,
	"allow_private" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inquiry_webhooks_template_check" CHECK ("inquiry_webhooks"."template" in ('generic', 'feishu', 'dingtalk', 'wecom', 'slack'))
);
--> statement-breakpoint
ALTER TABLE "inquiry_webhook_deliveries" ADD CONSTRAINT "inquiry_webhook_deliveries_webhook_id_inquiry_webhooks_id_fk" FOREIGN KEY ("webhook_id") REFERENCES "public"."inquiry_webhooks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inquiry_webhook_deliveries" ADD CONSTRAINT "inquiry_webhook_deliveries_inquiry_id_inquiries_id_fk" FOREIGN KEY ("inquiry_id") REFERENCES "public"."inquiries"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inquiry_webhook_deliveries" ADD CONSTRAINT "inquiry_webhook_deliveries_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "inquiry_webhook_deliveries_created_idx" ON "inquiry_webhook_deliveries" USING btree ("created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "inquiry_webhook_deliveries_status_idx" ON "inquiry_webhook_deliveries" USING btree ("status","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "inquiry_webhook_deliveries_inquiry_idx" ON "inquiry_webhook_deliveries" USING btree ("inquiry_id");--> statement-breakpoint
CREATE INDEX "inquiry_webhook_deliveries_unqueued_idx" ON "inquiry_webhook_deliveries" USING btree ("created_at") WHERE "inquiry_webhook_deliveries"."status" = 'pending' and "inquiry_webhook_deliveries"."queued_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "inquiry_webhook_deliveries_once" ON "inquiry_webhook_deliveries" USING btree ("inquiry_id","webhook_id") WHERE "inquiry_webhook_deliveries"."kind" = 'inquiry' and "inquiry_webhook_deliveries"."resend_of" is null;