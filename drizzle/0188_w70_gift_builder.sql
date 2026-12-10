-- === W70 gift-mealplan-group === Feature 4: Gift Builder
-- Additive-only; all indexes are IF NOT EXISTS.
CREATE TABLE IF NOT EXISTS "gift_wrapping_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" varchar(36) NOT NULL,
	"session_id" uuid NOT NULL REFERENCES "goal_basket_sessions"("id"),
	"order_id" varchar(36),
	"wrap_style" varchar(64) NOT NULL DEFAULT 'standard',
	"wrap_fee_cents" bigint NOT NULL DEFAULT 0,
	"currency" varchar(3) NOT NULL DEFAULT 'NGN',
	"status" varchar(20) NOT NULL DEFAULT 'pending',
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "gift_wrapping_requests_session_idx" ON "gift_wrapping_requests" USING btree ("session_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "gift_wrapping_requests_tenant_idx" ON "gift_wrapping_requests" USING btree ("tenant_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "gift_builder_cards" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" varchar(36) NOT NULL,
	"session_id" uuid NOT NULL REFERENCES "goal_basket_sessions"("id"),
	"order_id" varchar(36),
	"recipient_phone" varchar(64),
	"message_text" text NOT NULL,
	"delivery_method" varchar(20) NOT NULL DEFAULT 'whatsapp',
	"status" varchar(20) NOT NULL DEFAULT 'pending',
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "gift_builder_cards_session_idx" ON "gift_builder_cards" USING btree ("session_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "gift_builder_cards_tenant_idx" ON "gift_builder_cards" USING btree ("tenant_id");
--> statement-breakpoint
-- Additive columns on existing products table
ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "gift_categories" jsonb DEFAULT '[]';
