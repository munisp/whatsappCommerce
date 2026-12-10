-- migration 0192_w71_merchant_goal_mode.sql
-- Feature: Merchant Goal Mode (W71)

CREATE TABLE IF NOT EXISTS "promo_campaigns" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "tenant_id" varchar(36) NOT NULL,
  "merchant_id" varchar(36) NOT NULL,
  "title" varchar(255) NOT NULL,
  "product_id" varchar(36) NOT NULL,
  "target_units" integer NOT NULL,
  "remaining_units" integer NOT NULL,
  "discount_bps" integer NOT NULL DEFAULT 0,
  "bundle_product_id" varchar(36),
  "bundle_discount_bps" integer DEFAULT 0,
  "deadline_at" timestamp,
  "status" varchar(20) NOT NULL DEFAULT 'draft',
  "nudge_message_template" text,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "promo_campaigns_merchant_idx" ON "promo_campaigns" USING btree ("merchant_id", "status");
CREATE INDEX IF NOT EXISTS "promo_campaigns_product_idx" ON "promo_campaigns" USING btree ("product_id", "status");

CREATE TABLE IF NOT EXISTS "promo_campaign_targets" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "campaign_id" uuid NOT NULL REFERENCES "promo_campaigns"("id"),
  "customer_phone" varchar(64) NOT NULL,
  "nudge_sent_at" timestamp,
  "order_placed_at" timestamp,
  "units_bought" integer DEFAULT 0,
  UNIQUE ("campaign_id", "customer_phone")
);
CREATE INDEX IF NOT EXISTS "promo_targets_campaign_idx" ON "promo_campaign_targets" USING btree ("campaign_id");
