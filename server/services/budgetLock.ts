// === W71 budget-lock ===
/**
 * Budget enforcement middleware: set/get/pause/resume/cancel/check/suggest/rollup.
 *
 * Discipline:
 *   - periodStart/periodEnd are PgDateString columns → pass ISO strings, NOT Date objects.
 *   - buyerBudgetSpend.insert() values object correctly typed.
 *   - Integer cents everywhere; fail-closed on money.
 */
import { eq, and, gte, lte, sql } from "drizzle-orm";
import { buyerBudgetLocks, buyerBudgetSpend, orders, orderItems, products } from "../../drizzle/schema";
import type { Db } from "./goalBasket";

type BudgetStatus = "active" | "paused" | "cancelled";

export interface BudgetCheckResult {
  allowed: boolean;
  warning?: boolean;
  remainingCents?: number;
  overspendCents?: number;
  reason?: string;
}

export async function setBudgetLock(
  db: Db,
  opts: {
    tenantId: string;
    customerPhone: string;
    budgetCents: number;
    categoryScope?: string[];
    period?: "weekly" | "monthly";
    warningThreshold?: number;
  },
) {
  const now = new Date();
  const periodStart = getPeriodStart(now, opts.period ?? "monthly");
  const periodEnd = getPeriodEnd(now, opts.period ?? "monthly");

  const values: any = {
    tenantId: opts.tenantId,
    customerPhone: opts.customerPhone,
    budgetCents: opts.budgetCents,
    categoryScope: opts.categoryScope ?? ["groceries", "beverages", "household"],
    period: opts.period ?? "monthly",
    warningThreshold: opts.warningThreshold ?? 80,
    status: "active",
    updatedAt: now,
  };

  const existing = await db
    .select()
    .from(buyerBudgetLocks)
    .where(
      and(
        eq(buyerBudgetLocks.tenantId, opts.tenantId),
        eq(buyerBudgetLocks.customerPhone, opts.customerPhone),
        eq(buyerBudgetLocks.period, opts.period ?? "monthly"),
      ),
    )
    .limit(1);

  if (existing.length > 0) {
    await db
      .update(buyerBudgetLocks)
      .set(values)
      .where(eq(buyerBudgetLocks.id, existing[0].id));
    return { lockId: existing[0].id, updated: true };
  }

  const inserted = await db.insert(buyerBudgetLocks).values(values).returning();
  return { lockId: inserted[0].id, updated: false };
}

export async function getBudgetLock(
  db: Db,
  tenantId: string,
  customerPhone: string,
  period: "weekly" | "monthly" = "monthly",
) {
  const [row] = await db
    .select()
    .from(buyerBudgetLocks)
    .where(
      and(
        eq(buyerBudgetLocks.tenantId, tenantId),
        eq(buyerBudgetLocks.customerPhone, customerPhone),
        eq(buyerBudgetLocks.period, period),
      ),
    )
    .limit(1);
  return row ?? null;
}

export async function pauseBudgetLock(db: Db, tenantId: string, customerPhone: string) {
  const existing = await db
    .select()
    .from(buyerBudgetLocks)
    .where(and(eq(buyerBudgetLocks.tenantId, tenantId), eq(buyerBudgetLocks.customerPhone, customerPhone)))
    .limit(1);
  if (existing.length === 0) return { ok: false, reason: "no_lock_found" };
  await db
    .update(buyerBudgetLocks)
    .set({ status: "paused", updatedAt: new Date() })
    .where(eq(buyerBudgetLocks.id, existing[0].id));
  return { ok: true };
}

export async function resumeBudgetLock(db: Db, tenantId: string, customerPhone: string) {
  const existing = await db
    .select()
    .from(buyerBudgetLocks)
    .where(and(eq(buyerBudgetLocks.tenantId, tenantId), eq(buyerBudgetLocks.customerPhone, customerPhone)))
    .limit(1);
  if (existing.length === 0) return { ok: false, reason: "no_lock_found" };
  await db
    .update(buyerBudgetLocks)
    .set({ status: "active", updatedAt: new Date() })
    .where(eq(buyerBudgetLocks.id, existing[0].id));
  return { ok: true };
}

export async function cancelBudgetLock(db: Db, tenantId: string, customerPhone: string) {
  const existing = await db
    .select()
    .from(buyerBudgetLocks)
    .where(and(eq(buyerBudgetLocks.tenantId, tenantId), eq(buyerBudgetLocks.customerPhone, customerPhone)))
    .limit(1);
  if (existing.length === 0) return { ok: false, reason: "no_lock_found" };
  await db
    .update(buyerBudgetLocks)
    .set({ status: "cancelled", updatedAt: new Date() })
    .where(eq(buyerBudgetLocks.id, existing[0].id));
  return { ok: true };
}

function getPeriodStart(now: Date, period: "weekly" | "monthly"): string {
  if (period === "weekly") {
    const d = new Date(now);
    const day = d.getDay();
    const diff = d.getDate() - day + (day === 0 ? -6 : 1); // Monday start
    d.setDate(diff);
    d.setHours(0, 0, 0, 0);
    return d.toISOString().slice(0, 10);
  }
  // monthly
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-01`;
}

function getPeriodEnd(now: Date, period: "weekly" | "monthly"): string {
  if (period === "weekly") {
    const d = new Date(now);
    const day = d.getDay();
    const diff = d.getDate() - day + (day === 0 ? -6 : 1) + 6; // Sunday end
    d.setDate(diff);
    d.setHours(23, 59, 59, 999);
    return d.toISOString().slice(0, 10);
  }
  // monthly
  const nextMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0);
  return nextMonth.toISOString().slice(0, 10);
}

export async function getBudgetSpend(
  db: Db,
  tenantId: string,
  customerPhone: string,
  periodStart: string,
  periodEnd: string,
): Promise<number> {
  // Try cached spend first
  const [cached] = await db
    .select()
    .from(buyerBudgetSpend)
    .where(
      and(
        eq(buyerBudgetSpend.tenantId, tenantId),
        eq(buyerBudgetSpend.customerPhone, customerPhone),
        eq(buyerBudgetSpend.periodStart, periodStart),
      ),
    )
    .limit(1);

  if (cached) return cached.spentCents;

  // Compute from orders (completed status, in period)
  const orderRows = await db
    .select({ totalAmount: orders.totalAmount })
    .from(orders)
    .where(
      and(
        eq(orders.tenantId, tenantId),
        eq(orders.customerId, customerPhone),
        eq(orders.status, "delivered"),
        gte(orders.createdAt, new Date(periodStart + "T00:00:00.000Z")),
        lte(orders.createdAt, new Date(periodEnd + "T23:59:59.999Z")),
      ),
    );

  const spentCents = orderRows.reduce((sum: number, r: { totalAmount: string | number | null }) => sum + Math.round(Number(r.totalAmount) * 100), 0);

  // Cache it
  const insertValues: any = {
    tenantId,
    customerPhone,
    periodStart,
    periodEnd,
    spentCents,
    currency: "NGN",
    updatedAt: new Date(),
  };
  await db.insert(buyerBudgetSpend).values(insertValues).onConflictDoNothing();

  return spentCents;
}

export async function checkBudgetBeforeConfirm(
  db: Db,
  tenantId: string,
  customerPhone: string,
  basketTotalCents: number,
): Promise<BudgetCheckResult> {
  const lock = await getBudgetLock(db, tenantId, customerPhone);
  if (!lock || lock.status !== "active") {
    return { allowed: true };
  }

  const now = new Date();
  const periodStart = getPeriodStart(now, lock.period as "weekly" | "monthly");
  const periodEnd = getPeriodEnd(now, lock.period as "weekly" | "monthly");
  const spent = await getBudgetSpend(db, tenantId, customerPhone, periodStart, periodEnd);
  const totalAfter = spent + basketTotalCents;
  const budget = lock.budgetCents;
  const threshold = lock.warningThreshold;

  if (totalAfter > budget) {
    return {
      allowed: false,
      reason: "over_budget",
      overspendCents: totalAfter - budget,
      remainingCents: Math.max(0, budget - spent),
    };
  }

  if (totalAfter > (budget * threshold) / 100) {
    return {
      allowed: true,
      warning: true,
      remainingCents: budget - totalAfter,
    };
  }

  return { allowed: true };
}

export interface SubstitutionSuggestion {
  originalProductId: string;
  originalName: string;
  originalPriceCents: number;
  substituteProductId: string;
  substituteName: string;
  substitutePriceCents: number;
  savingsCents: number;
}

export async function suggestSubstitutions(
  db: Db,
  tenantId: string,
  matchedItems: Array<{ productId: string; productName: string; unitPriceCents: number; category?: string; quantity: number }>,
  targetReductionCents: number,
): Promise<SubstitutionSuggestion[]> {
  const suggestions: SubstitutionSuggestion[] = [];
  let remaining = targetReductionCents;

  for (const item of matchedItems) {
    if (remaining <= 0) break;
    const category = item.category ?? "other";
    const cheaper = await db
      .select()
      .from(products)
      .where(
        and(
          eq(products.tenantId, tenantId),
          eq(products.status, "active"),
          sql`LOWER(${products.category}) = LOWER(${category})`,
        ),
      )
      .orderBy(products.price)
      .limit(5);

    for (const alt of cheaper) {
      const altPriceCents = Math.round(Number(alt.price) * 100);
      if (alt.id === item.productId) continue;
      if (altPriceCents < item.unitPriceCents) {
        const savings = (item.unitPriceCents - altPriceCents) * item.quantity;
        suggestions.push({
          originalProductId: item.productId,
          originalName: item.productName,
          originalPriceCents: item.unitPriceCents,
          substituteProductId: alt.id,
          substituteName: alt.name,
          substitutePriceCents: altPriceCents,
          savingsCents: savings,
        });
        remaining -= savings;
        break;
      }
    }
  }

  return suggestions;
}

export async function rollupBudgetSpend(db: Db): Promise<{ rowsUpdated: number }> {
  // Recompute all active locks' current period spend and cache
  const locks = await db
    .select()
    .from(buyerBudgetLocks)
    .where(eq(buyerBudgetLocks.status, "active"));

  let rowsUpdated = 0;
  for (const lock of locks) {
    const now = new Date();
    const periodStart = getPeriodStart(now, lock.period as "weekly" | "monthly");
    const periodEnd = getPeriodEnd(now, lock.period as "weekly" | "monthly");
    const spent = await getBudgetSpend(db, lock.tenantId, lock.customerPhone, periodStart, periodEnd);
    rowsUpdated++;
  }
  return { rowsUpdated };
}
