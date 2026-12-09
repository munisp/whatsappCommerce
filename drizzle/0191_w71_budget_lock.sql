-- migration 0191_w71_budget_lock.sql
-- Feature: Budget-Lock (W71)

CREATE TABLE IF NOT EXISTS "buyer_budget_locks" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "tenant_id" varchar(36) NOT NULL,
  "customer_phone" varchar(64) NOT NULL,
  "budget_cents" bigint NOT NULL,
  "currency" varchar(3) NOT NULL DEFAULT 'NGN',
  "category_scope" jsonb DEFAULT '["groceries","beverages","household"]' NOT NULL,
  "period" varchar(20) NOT NULL DEFAULT 'monthly',
  "warning_threshold" integer NOT NULL DEFAULT 80,
  "status" varchar(20) NOT NULL DEFAULT 'active',
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL,
  UNIQUE ("tenant_id", "customer_phone", "period")
);
CREATE INDEX IF NOT EXISTS "buyer_budget_locks_tenant_phone_idx" ON "buyer_budget_locks" USING btree ("tenant_id", "customer_phone");

CREATE TABLE IF NOT EXISTS "buyer_budget_spend" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "tenant_id" varchar(36) NOT NULL,
  "customer_phone" varchar(64) NOT NULL,
  "period_start" date NOT NULL,
  "period_end" date NOT NULL,
  "spent_cents" bigint NOT NULL DEFAULT 0,
  "currency" varchar(3) NOT NULL DEFAULT 'NGN',
  "updated_at" timestamp DEFAULT now() NOT NULL,
  UNIQUE ("tenant_id", "customer_phone", "period_start")
);
CREATE INDEX IF NOT EXISTS "buyer_budget_spend_tenant_phone_period_idx" ON "buyer_budget_spend" USING btree ("tenant_id", "customer_phone", "period_start");
