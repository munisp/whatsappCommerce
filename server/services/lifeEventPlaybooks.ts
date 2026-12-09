// === W71 life-event-playbooks ===
/**
 * Playbook registry + learning engine.
 * Seed templates for 9 event types; learn from confirmed baskets.
 *
 * Discipline:
 *   - Tenant-specific first, then platform-wide fallback.
 *   - Anonymize before storing learnings (strip phone/IDs).
 *   - LLM via res.choices[0].message.content with deterministic fallback.
 */
import { eq, and, desc, sql } from "drizzle-orm";
import { lifeEventPlaybooks, confirmedPlaybookLearnings, goalBasketSessions } from "../../drizzle/schema";
import type { Db } from "./goalBasket";
import type { NeedItem } from "./goalBasket";

export const EVENT_TYPES = [
  "wedding",
  "funeral",
  "baby_shower",
  "hostel_move",
  "ramadan",
  "sallah",
  "christmas",
  "naming_ceremony",
  "birthday",
] as const;

export type EventType = (typeof EVENT_TYPES)[number];

export interface PlaybookTemplate {
  eventType: EventType;
  title: string;
  templateNeeds: Array<{ name: string; category: string; quantity: number; unit: string; estimatedPriceCents?: number }>;
  serviceTypes: string[];
}

const PLATFORM_TEMPLATES: PlaybookTemplate[] = [
  {
    eventType: "wedding",
    title: "Wedding Essentials",
    templateNeeds: [
      { name: "Rice", category: "catering", quantity: 10, unit: "kg", estimatedPriceCents: 120000 },
      { name: "Chicken", category: "catering", quantity: 5, unit: "whole", estimatedPriceCents: 250000 },
      { name: "Drinks", category: "drinks", quantity: 50, unit: "bottle", estimatedPriceCents: 150000 },
      { name: "Chairs", category: "rentals", quantity: 100, unit: "pcs", estimatedPriceCents: 500000 },
      { name: "Canopy", category: "rentals", quantity: 2, unit: "set", estimatedPriceCents: 300000 },
    ],
    serviceTypes: ["venue", "catering", "photography", "entertainment"],
  },
  {
    eventType: "funeral",
    title: "Funeral Arrangement",
    templateNeeds: [
      { name: "Rice", category: "catering", quantity: 8, unit: "kg", estimatedPriceCents: 96000 },
      { name: "Goat meat", category: "catering", quantity: 3, unit: "whole", estimatedPriceCents: 180000 },
      { name: "Drinks", category: "drinks", quantity: 30, unit: "bottle", estimatedPriceCents: 90000 },
      { name: "Water", category: "drinks", quantity: 30, unit: "bottle", estimatedPriceCents: 45000 },
    ],
    serviceTypes: ["venue", "catering"],
  },
  {
    eventType: "baby_shower",
    title: "Baby Shower Package",
    templateNeeds: [
      { name: "Soft drinks", category: "drinks", quantity: 24, unit: "bottle", estimatedPriceCents: 72000 },
      { name: "Small chops", category: "catering", quantity: 50, unit: "pcs", estimatedPriceCents: 50000 },
      { name: "Balloons", category: "rentals", quantity: 20, unit: "pcs", estimatedPriceCents: 20000 },
      { name: "Cake", category: "catering", quantity: 1, unit: "whole", estimatedPriceCents: 80000 },
    ],
    serviceTypes: ["catering", "photography"],
  },
  {
    eventType: "hostel_move",
    title: "Hostel Move-in Kit",
    templateNeeds: [
      { name: "Mattress", category: "household", quantity: 1, unit: "pcs", estimatedPriceCents: 45000 },
      { name: "Bucket", category: "household", quantity: 2, unit: "pcs", estimatedPriceCents: 6000 },
      { name: "Broom", category: "household", quantity: 1, unit: "pcs", estimatedPriceCents: 2000 },
      { name: "Rice", category: "grain", quantity: 2, unit: "kg", estimatedPriceCents: 24000 },
      { name: "Indomie", category: "grain", quantity: 1, unit: "carton", estimatedPriceCents: 12000 },
    ],
    serviceTypes: ["delivery"],
  },
  {
    eventType: "ramadan",
    title: "Ramadan Prep",
    templateNeeds: [
      { name: "Dates", category: "groceries", quantity: 2, unit: "kg", estimatedPriceCents: 16000 },
      { name: "Rice", category: "grain", quantity: 5, unit: "kg", estimatedPriceCents: 60000 },
      { name: "Vegetable oil", category: "oil", quantity: 2, unit: "bottle", estimatedPriceCents: 50000 },
      { name: "Chicken", category: "protein", quantity: 3, unit: "whole", estimatedPriceCents: 150000 },
    ],
    serviceTypes: ["catering", "delivery"],
  },
  {
    eventType: "sallah",
    title: "Sallah Celebration",
    templateNeeds: [
      { name: "Rice", category: "grain", quantity: 5, unit: "kg", estimatedPriceCents: 60000 },
      { name: "Ram", category: "protein", quantity: 1, unit: "whole", estimatedPriceCents: 200000 },
      { name: "Vegetable oil", category: "oil", quantity: 2, unit: "bottle", estimatedPriceCents: 50000 },
      { name: "Drinks", category: "drinks", quantity: 24, unit: "bottle", estimatedPriceCents: 72000 },
    ],
    serviceTypes: ["catering", "delivery"],
  },
  {
    eventType: "christmas",
    title: "Christmas Feast",
    templateNeeds: [
      { name: "Rice", category: "grain", quantity: 3, unit: "kg", estimatedPriceCents: 36000 },
      { name: "Chicken", category: "protein", quantity: 2, unit: "whole", estimatedPriceCents: 100000 },
      { name: "Soft drinks", category: "drinks", quantity: 12, unit: "bottle", estimatedPriceCents: 36000 },
      { name: "Wine", category: "drinks", quantity: 2, unit: "bottle", estimatedPriceCents: 40000 },
    ],
    serviceTypes: ["catering", "delivery"],
  },
  {
    eventType: "naming_ceremony",
    title: "Naming Ceremony Package",
    templateNeeds: [
      { name: "Rice", category: "grain", quantity: 5, unit: "kg", estimatedPriceCents: 60000 },
      { name: "Goat meat", category: "protein", quantity: 2, unit: "whole", estimatedPriceCents: 120000 },
      { name: "Drinks", category: "drinks", quantity: 30, unit: "bottle", estimatedPriceCents: 90000 },
      { name: "Chairs", category: "rentals", quantity: 50, unit: "pcs", estimatedPriceCents: 250000 },
    ],
    serviceTypes: ["venue", "catering", "photography"],
  },
  {
    eventType: "birthday",
    title: "Birthday Party Pack",
    templateNeeds: [
      { name: "Cake", category: "catering", quantity: 1, unit: "whole", estimatedPriceCents: 80000 },
      { name: "Soft drinks", category: "drinks", quantity: 24, unit: "bottle", estimatedPriceCents: 72000 },
      { name: "Small chops", category: "catering", quantity: 50, unit: "pcs", estimatedPriceCents: 50000 },
      { name: "Balloons", category: "rentals", quantity: 30, unit: "pcs", estimatedPriceCents: 30000 },
    ],
    serviceTypes: ["catering", "photography", "entertainment"],
  },
];

export async function seedPlatformPlaybooks(db: Db): Promise<{ inserted: number }> {
  let inserted = 0;
  for (const tmpl of PLATFORM_TEMPLATES) {
    const values: any = {
      tenantId: null,
      eventType: tmpl.eventType,
      title: tmpl.title,
      templateNeeds: tmpl.templateNeeds,
      serviceTypes: tmpl.serviceTypes,
      source: "platform",
      status: "active",
      updatedAt: new Date(),
    };
    const result = await db
      .insert(lifeEventPlaybooks)
      .values(values)
      .onConflictDoNothing()
      .returning();
    if (result.length > 0) inserted++;
  }
  return { inserted };
}

export async function loadPlaybook(
  db: Db,
  tenantId: string | null,
  eventType: EventType,
) {
  // Tenant-specific first
  if (tenantId) {
    const [tenantSpecific] = await db
      .select()
      .from(lifeEventPlaybooks)
      .where(
        and(
          eq(lifeEventPlaybooks.tenantId, tenantId),
          eq(lifeEventPlaybooks.eventType, eventType),
          eq(lifeEventPlaybooks.status, "active"),
        ),
      )
      .limit(1);
    if (tenantSpecific) return tenantSpecific;
  }

  // Platform-wide fallback
  const [platform] = await db
    .select()
    .from(lifeEventPlaybooks)
    .where(
      and(
        sql`${lifeEventPlaybooks.tenantId} IS NULL`,
        eq(lifeEventPlaybooks.eventType, eventType),
        eq(lifeEventPlaybooks.status, "active"),
      ),
    )
    .limit(1);
  return platform ?? null;
}

export async function startFromPlaybook(
  db: Db,
  opts: {
    tenantId: string;
    waPhoneNumber: string;
    playbookId: string;
    headcount?: number;
    location?: string;
    timing?: string;
  },
) {
  const [playbook] = await db
    .select()
    .from(lifeEventPlaybooks)
    .where(eq(lifeEventPlaybooks.id, opts.playbookId))
    .limit(1);
  if (!playbook) throw new Error("Playbook not found");

  const templateNeeds = (playbook.templateNeeds ?? []) as Array<{
    name: string;
    category: string;
    quantity: number;
    unit: string;
  }>;

  const baseHeadcount = 10;
  const factor = opts.headcount && opts.headcount > 0 ? opts.headcount / baseHeadcount : 1;

  const needs: NeedItem[] = templateNeeds.map((n) => ({
    name: n.name,
    category: n.category,
    quantity: Math.max(1, Math.ceil(n.quantity * factor)),
    unit: n.unit,
  }));

  const { goalBasketSessions } = await import("../../drizzle/schema");
  const session = await db
    .insert(goalBasketSessions)
    .values({
      tenantId: opts.tenantId,
      waPhoneNumber: opts.waPhoneNumber,
      state: "draft",
      goalText: `Life event: ${playbook.eventType}`,
      parsedGoal: {
        goal: `Life event: ${playbook.eventType}`,
        headcount: opts.headcount,
        location: opts.location,
        timing: opts.timing,
        eventType: playbook.eventType,
        missing: [],
      },
      needs,
      matchedItems: [],
      unmatchedItems: [],
      addons: [],
      services: { chef: false, shopper: false, delivery: false, setup: false, cleanup: false },
    })
    .returning();

  return { sessionId: session[0].id, needs, eventType: playbook.eventType };
}

export async function learnFromConfirmedBasket(
  db: Db,
  sessionId: string,
): Promise<{ learningId: string; regenerated: boolean }> {
  const [session] = await db
    .select()
    .from(goalBasketSessions)
    .where(eq(goalBasketSessions.id, sessionId))
    .limit(1);
  if (!session || session.state !== "confirmed") {
    throw new Error("Session not found or not confirmed");
  }

  const parsed = session.parsedGoal as any;
  const eventType = parsed?.eventType as EventType | undefined;
  if (!eventType || !EVENT_TYPES.includes(eventType)) {
    return { learningId: "", regenerated: false };
  }

  const matchedItems = (session.matchedItems ?? []) as any[];
  const totalCents = matchedItems.reduce((s, m) => s + (m.unitPriceCents ?? 0) * (m.quantity ?? 1), 0);

  // Anonymize snapshot
  const basketSnapshot = {
    items: matchedItems.map((m) => ({
      category: m.category ?? "other",
      quantity: m.quantity,
      unitPriceCents: m.unitPriceCents,
    })),
    addons: ((session.addons ?? []) as Array<{ name: string; unitPriceCents: number }>).map((a: { name: string; unitPriceCents: number }) => ({
      name: a.name,
      unitPriceCents: a.unitPriceCents,
    })),
  };

  const learning = await db
    .insert(confirmedPlaybookLearnings)
    .values({
      tenantId: session.tenantId,
      eventType,
      goalBasketSessionId: sessionId,
      basketSnapshot,
      totalCents,
      headcount: parsed?.headcount ?? null,
      location: parsed?.location ?? null,
      timing: parsed?.timing ?? null,
    })
    .returning();

  const learningId = learning[0].id;

  // Check if enough learnings to regenerate template (>10)
  const learnings = await db
    .select()
    .from(confirmedPlaybookLearnings)
    .where(
      and(
        eq(confirmedPlaybookLearnings.eventType, eventType),
        eq(confirmedPlaybookLearnings.tenantId, session.tenantId),
      ),
    );

  if (learnings.length > 10) {
    // Regenerate template via LLM (simplified deterministic for reliability)
    const commonItems = aggregateCommonItems(learnings);
    const templateNeeds = commonItems.map((it) => ({
      name: it.name,
      category: it.category,
      quantity: Math.round(it.medianQty),
      unit: "pcs",
      estimatedPriceCents: it.medianPriceCents,
    }));

    const values: any = {
      tenantId: session.tenantId,
      eventType,
      title: `Learned ${eventType} template`,
      templateNeeds,
      serviceTypes: PLATFORM_TEMPLATES.find((t) => t.eventType === eventType)?.serviceTypes ?? [],
      source: "learned",
      confidenceScore: 0.75,
      status: "active",
      updatedAt: new Date(),
    };

    await db
      .insert(lifeEventPlaybooks)
      .values(values)
      .onConflictDoNothing();

    return { learningId, regenerated: true };
  }

  return { learningId, regenerated: false };
}

function aggregateCommonItems(
  learnings: Array<{ basketSnapshot: any }>,
): Array<{ name: string; category: string; medianQty: number; medianPriceCents: number }> {
  const itemMap = new Map<string, { quantities: number[]; prices: number[]; category: string }>();

  for (const l of learnings) {
    const snapshot = l.basketSnapshot as any;
    const items = snapshot?.items ?? [];
    for (const it of items as Array<{ name?: string; category?: string; quantity?: number; unitPriceCents?: number }>) {
      const key = it.name ?? "unknown";
      const existing = itemMap.get(key) ?? { quantities: [], prices: [], category: it.category ?? "other" };
      existing.quantities.push(it.quantity ?? 1);
      existing.prices.push(it.unitPriceCents ?? 0);
      itemMap.set(key, existing);
    }
  }

  const result: Array<{ name: string; category: string; medianQty: number; medianPriceCents: number }> = [];
  for (const [name, data] of Array.from(itemMap.entries())) {
    if (data.quantities.length >= 3) {
      result.push({
        name,
        category: data.category,
        medianQty: median(data.quantities),
        medianPriceCents: median(data.prices),
      });
    }
  }

  return result.sort((a, b) => b.medianQty - a.medianQty).slice(0, 10);
}

function median(arr: number[]): number {
  const sorted = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 !== 0 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

export async function listPlaybooks(
  db: Db,
  tenantId: string,
  opts?: { eventType?: EventType; limit?: number },
) {
  const where: any[] = [];
  // Tenant-specific OR platform-wide
  where.push(sql`(${lifeEventPlaybooks.tenantId} = ${tenantId} OR ${lifeEventPlaybooks.tenantId} IS NULL)`);
  if (opts?.eventType) where.push(eq(lifeEventPlaybooks.eventType, opts.eventType));
  where.push(eq(lifeEventPlaybooks.status, "active"));

  return db
    .select()
    .from(lifeEventPlaybooks)
    .where(and(...where))
    .orderBy(desc(lifeEventPlaybooks.usageCount))
    .limit(opts?.limit ?? 50);
}

export async function getPlaybook(db: Db, playbookId: string) {
  const [row] = await db
    .select()
    .from(lifeEventPlaybooks)
    .where(eq(lifeEventPlaybooks.id, playbookId))
    .limit(1);
  return row ?? null;
}
