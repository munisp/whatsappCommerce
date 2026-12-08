-- === W68 goal-basket ===
-- Goal-to-Basket sessions: JSONB snapshot of parsed goal, decomposed needs,
-- matched products, recommended addons, service toggles, and confirm token.
-- Additive-only; all indexes are IF NOT EXISTS.
CREATE TABLE IF NOT EXISTS "goal_basket_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" varchar(36) NOT NULL,
	"wa_phone_number" varchar(64) NOT NULL,
	"state" varchar(32) DEFAULT 'draft' NOT NULL,
	"goal_text" text NOT NULL,
	"parsed_goal" jsonb DEFAULT '{}' NOT NULL,
	"needs" jsonb DEFAULT '[]' NOT NULL,
	"matched_items" jsonb DEFAULT '[]' NOT NULL,
	"unmatched_items" jsonb DEFAULT '[]' NOT NULL,
	"addons" jsonb DEFAULT '[]' NOT NULL,
	"services" jsonb DEFAULT '{"chef":false,"shopper":false,"delivery":false}' NOT NULL,
	"confirm_token" varchar(64),
	"token_expires_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "goal_basket_sessions_tenant_phone_idx" ON "goal_basket_sessions" USING btree ("tenant_id","wa_phone_number");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "goal_basket_sessions_state_idx" ON "goal_basket_sessions" USING btree ("state");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "goal_basket_sessions_token_idx" ON "goal_basket_sessions" USING btree ("confirm_token");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "goal_basket_sessions_token_uq" ON "goal_basket_sessions" USING btree ("confirm_token");
