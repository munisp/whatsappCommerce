-- === W70 gift-mealplan-group === Feature 5: Meal-Plan Subscription
-- Additive-only; all indexes are IF NOT EXISTS.
CREATE TABLE IF NOT EXISTS "meal_plan_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" varchar(36) NOT NULL,
	"customer_phone" varchar(64) NOT NULL,
	"goal_basket_session_id" uuid REFERENCES "goal_basket_sessions"("id"),
	"state" varchar(32) NOT NULL DEFAULT 'draft',
	"plan_name" varchar(255) NOT NULL,
	"frequency" varchar(20) NOT NULL DEFAULT 'weekly',
	"budget_cents" bigint NOT NULL DEFAULT 0,
	"currency" varchar(3) NOT NULL DEFAULT 'NGN',
	"day_of_week" integer NOT NULL DEFAULT 1,
	"time_of_day" varchar(10) NOT NULL DEFAULT '09:00',
	"next_run_at" timestamp,
	"last_run_at" timestamp,
	"matched_items" jsonb NOT NULL DEFAULT '[]',
	"mandate_id" uuid REFERENCES "payment_mandates"("id"),
	"total_runs" integer NOT NULL DEFAULT 0,
	"cancelled_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "meal_plan_sessions_tenant_phone_idx" ON "meal_plan_sessions" USING btree ("tenant_id", "customer_phone");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "meal_plan_sessions_state_idx" ON "meal_plan_sessions" USING btree ("state");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "meal_plan_sessions_next_run_idx" ON "meal_plan_sessions" USING btree ("next_run_at");
--> statement-breakpoint
-- Additive column on existing products table
ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "meal_plan_categories" jsonb DEFAULT '[]';
