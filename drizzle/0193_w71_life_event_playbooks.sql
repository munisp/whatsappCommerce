-- migration 0193_w71_life_event_playbooks.sql
-- Feature: Life-Event Playbooks (W71)

CREATE TABLE IF NOT EXISTS "life_event_playbooks" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "tenant_id" varchar(36),
  "event_type" varchar(32) NOT NULL,
  "title" varchar(255) NOT NULL,
  "template_needs" jsonb NOT NULL DEFAULT '[]',
  "service_types" jsonb DEFAULT '[]',
  "source" varchar(20) NOT NULL DEFAULT 'platform',
  "confidence_score" real DEFAULT 0,
  "usage_count" integer NOT NULL DEFAULT 0,
  "status" varchar(20) NOT NULL DEFAULT 'active',
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL,
  UNIQUE ("tenant_id", "event_type", "source")
);
CREATE INDEX IF NOT EXISTS "life_event_playbooks_tenant_type_idx" ON "life_event_playbooks" USING btree ("tenant_id", "event_type", "status");

CREATE TABLE IF NOT EXISTS "confirmed_playbook_learnings" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "tenant_id" varchar(36) NOT NULL,
  "event_type" varchar(32) NOT NULL,
  "goal_basket_session_id" uuid REFERENCES "goal_basket_sessions"("id"),
  "basket_snapshot" jsonb NOT NULL,
  "total_cents" bigint NOT NULL,
  "headcount" integer,
  "location" varchar(255),
  "timing" varchar(255),
  "created_at" timestamp DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "confirmed_playbook_learnings_event_idx" ON "confirmed_playbook_learnings" USING btree ("event_type", "tenant_id");
