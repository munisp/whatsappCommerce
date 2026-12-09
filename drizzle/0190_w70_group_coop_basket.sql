-- === W70 gift-mealplan-group === Feature 6: Group/Co-op Basket
-- Additive-only; all indexes are IF NOT EXISTS.
CREATE TABLE IF NOT EXISTS "group_baskets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" varchar(36) NOT NULL,
	"admin_phone" varchar(64) NOT NULL,
	"group_name" varchar(255) NOT NULL,
	"goal_basket_session_id" uuid REFERENCES "goal_basket_sessions"("id"),
	"status" varchar(20) NOT NULL DEFAULT 'collecting',
	"split_type" varchar(20) NOT NULL DEFAULT 'equal',
	"deadline_at" timestamp,
	"total_cents" bigint NOT NULL DEFAULT 0,
	"currency" varchar(3) NOT NULL DEFAULT 'NGN',
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "group_baskets_tenant_admin_idx" ON "group_baskets" USING btree ("tenant_id", "admin_phone");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "group_baskets_status_idx" ON "group_baskets" USING btree ("status");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "group_basket_members" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"group_basket_id" uuid NOT NULL REFERENCES "group_baskets"("id"),
	"member_phone" varchar(64) NOT NULL,
	"share_cents" bigint NOT NULL DEFAULT 0,
	"paid_cents" bigint NOT NULL DEFAULT 0,
	"status" varchar(20) NOT NULL DEFAULT 'invited',
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	UNIQUE ("group_basket_id", "member_phone")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "group_basket_members_basket_idx" ON "group_basket_members" USING btree ("group_basket_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "group_basket_escrow" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"group_basket_id" uuid NOT NULL REFERENCES "group_baskets"("id"),
	"escrow_transaction_id" varchar(36) NOT NULL REFERENCES "escrow_transactions"("id"),
	"member_phone" varchar(64) NOT NULL,
	"amount_cents" bigint NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "group_basket_escrow_basket_idx" ON "group_basket_escrow" USING btree ("group_basket_id");
