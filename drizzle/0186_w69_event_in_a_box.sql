-- === W69 event-restock-voice === Feature 1: Event-in-a-Box
-- Additive-only; all indexes are IF NOT EXISTS.
CREATE TABLE IF NOT EXISTS "event_service_listings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" varchar(36) NOT NULL,
	"provider_tenant_id" varchar(36) NOT NULL,
	"service_type" varchar(32) NOT NULL,
	"title" varchar(255) NOT NULL,
	"description" text,
	"base_price_cents" bigint NOT NULL DEFAULT 0,
	"per_guest_price_cents" bigint NOT NULL DEFAULT 0,
	"currency" varchar(3) NOT NULL DEFAULT 'NGN',
	"location_coverage" jsonb DEFAULT '[]' NOT NULL,
	"min_guests" integer,
	"max_guests" integer,
	"lead_time_hours" integer NOT NULL DEFAULT 48,
	"status" varchar(20) NOT NULL DEFAULT 'active',
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "event_service_listings_tenant_idx" ON "event_service_listings" USING btree ("tenant_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "event_service_listings_provider_idx" ON "event_service_listings" USING btree ("provider_tenant_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "event_service_listings_type_status_idx" ON "event_service_listings" USING btree ("service_type", "status");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "event_service_bookings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" varchar(36) NOT NULL,
	"session_id" uuid NOT NULL REFERENCES "goal_basket_sessions"("id"),
	"listing_id" uuid NOT NULL REFERENCES "event_service_listings"("id"),
	"provider_tenant_id" varchar(36) NOT NULL,
	"event_date" timestamp NOT NULL,
	"guest_count" integer NOT NULL,
	"location" varchar(255) NOT NULL,
	"total_price_cents" bigint NOT NULL,
	"currency" varchar(3) NOT NULL DEFAULT 'NGN',
	"status" varchar(20) NOT NULL DEFAULT 'pending_confirmation',
	"delivery_slot_id" uuid,
	"metadata" jsonb DEFAULT '{}',
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "event_service_bookings_session_idx" ON "event_service_bookings" USING btree ("session_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "event_service_bookings_provider_idx" ON "event_service_bookings" USING btree ("provider_tenant_id", "status");
--> statement-breakpoint
-- Additive column on existing products table
ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "event_categories" jsonb DEFAULT '[]';
