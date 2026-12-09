// === W69 event-restock-voice === Feature 2: Restock-my-Shop
/**
 * Restock-my-Shop goal-basket specialization.
 * Merchant says "restock my shop" → basket from restockIntel + demandSignals +
 * smartDefaults → credit terms pre-applied → multi-wholesaler split → confirm →
 * POs drafted via existing poFlow.
 */
import { eq, and, sql } from "drizzle-orm";
import { getDb } from "../db";
import { goalBasketSessions, purchaseOrders, poItems, creditAccounts } from "../../drizzle/schema";
import crypto from "crypto";
import { computeRestockSignals, lowCoverSignals, draftRestockPo } from "./restockIntel";
import { summarizeDemandSignals } from "./demandSignals";
import { tr } from "./i18n";

type Db = NonNullable<Awaited<ReturnType<typeof getDb>>>;

export interface RestockItem {
  productId: string;
  productName: string;
  suggestedQty: number;
  supplierTenantId: string | null;
  unitPriceCents: number;
  reason: "low_cover" | "demand_signal";
}

export async function startRestockBasket(
  db: Db,
  opts: {
    tenantId: string;
    waPhoneNumber: string;
    timing?: string;
    useCredit?: boolean;
    locale?: string;
  },
): Promise<{ sessionId: string; reply: string }> {
  const [session] = await db
    .insert(goalBasketSessions)
    .values({
      tenantId: opts.tenantId,
      waPhoneNumber: opts.waPhoneNumber,
      state: "restock_draft",
      goalText: opts.timing ? `restock my shop for ${opts.timing}` : "restock my shop",
      parsedGoal: { goal: "restock", timing: opts.timing ?? "this_week" },
      needs: [],
      matchedItems: [],
      unmatchedItems: [],
      addons: [],
      services: { chef: false, shopper: false, delivery: true, credit: opts.useCredit ?? false },
    })
    .returning();
  return {
    sessionId: session.id,
    reply: tr(opts.locale, "restockWelcome"),
  };
}

export interface ComposeRestockResult {
  items: RestockItem[];
  totalCents: number;
  creditLimitCents: number;
  creditAvailableCents: number;
  reply: string;
}

export async function composeRestockBasket(
  db: Db,
  sessionId: string,
  locale?: string,
): Promise<ComposeRestockResult> {
  const [row] = await db.select().from(goalBasketSessions).where(eq(goalBasketSessions.id, sessionId)).limit(1);
  if (!row) return { items: [], totalCents: 0, creditLimitCents: 0, creditAvailableCents: 0, reply: "Session not found." };

  const tenantId = row.tenantId;

  // 1. Restock signals
  const signals = await computeRestockSignals(db, tenantId);
  const low = lowCoverSignals(signals);

  // 2. Build restock items from low-cover signals only
  //    (demandSignals returns zero-result search queries, not product signals)
  const items: RestockItem[] = low.map((s) => ({
    productId: s.productId,
    productName: s.productName,
    suggestedQty: s.suggestedQty,
    supplierTenantId: null, // resolved below
    unitPriceCents: 0,
    reason: "low_cover" as const,
  }));

  // 4. Resolve last supplier per item via raw SQL (restockIntel.lastSupplierForProduct)
  for (const item of items) {
    const suppRows = await db.execute(sql`
      SELECT po.supplier_tenant_id AS supplier_id, pi.unit_price_cents
      FROM po_items pi
      JOIN purchase_orders po ON po.id = pi.po_id
      WHERE po.buyer_tenant_id = ${tenantId}
        AND pi.product_ref = ${item.productId}
        AND po.status IN ('submitted','approved','fulfilled','invoiced','paid')
      ORDER BY po.created_at DESC
      LIMIT 1
    `).then((r: any) => (r.rows ?? r)).catch(() => [] as any[]);
    const supp = (suppRows as any[])[0];
    if (supp) {
      item.supplierTenantId = supp.supplier_id;
      item.unitPriceCents = Number(supp.unit_price_cents ?? 0);
    }
  }

  // 5. Credit cap check
  const svc = row.services as Record<string, boolean>;
  const useCredit = svc.credit ?? false;
  let creditLimitCents = 0;
  let creditAvailableCents = 0;
  if (useCredit) {
    const [ca] = await db.select().from(creditAccounts).where(eq(creditAccounts.buyerTenantId, tenantId)).limit(1).catch(() => [] as any[]);
    if (ca) {
      creditLimitCents = Number(ca.limitCents ?? 0);
      const outstanding = Number(ca.outstandingCents ?? 0);
      creditAvailableCents = Math.max(0, creditLimitCents - outstanding);
    }
  }

  let totalCents = items.reduce((s, i) => s + i.unitPriceCents * i.suggestedQty, 0);

  // Truncate lowest-priority items if over credit cap
  if (useCredit && creditAvailableCents > 0 && totalCents > creditAvailableCents) {
    // Sort by priority: low_cover first, then demand_signal; within same priority, sort by total price desc
    items.sort((a, b) => {
      const priA = a.reason === "low_cover" ? 0 : 1;
      const priB = b.reason === "low_cover" ? 0 : 1;
      if (priA !== priB) return priA - priB;
      return (b.unitPriceCents * b.suggestedQty) - (a.unitPriceCents * a.suggestedQty);
    });
    let running = 0;
    const kept: RestockItem[] = [];
    for (const item of items) {
      const itemTotal = item.unitPriceCents * item.suggestedQty;
      if (running + itemTotal <= creditAvailableCents) {
        running += itemTotal;
        kept.push(item);
      }
    }
    items.length = 0;
    items.push(...kept);
    totalCents = running;
  }

  // Store in session
  await db
    .update(goalBasketSessions)
    .set({
      matchedItems: items.map((i) => ({
        needName: i.productName,
        productId: i.productId,
        productName: i.productName,
        unitPriceCents: i.unitPriceCents,
        currency: "NGN",
        quantity: i.suggestedQty,
        merchantId: i.supplierTenantId ?? tenantId,
      })),
      state: "restock_composed",
      updatedAt: new Date(),
    })
    .where(eq(goalBasketSessions.id, sessionId));

  const lines: string[] = [];
  lines.push(tr(locale, "restockComposed"));
  if (items.length === 0) {
    lines.push(tr(locale, "restockNoSignals"));
  } else {
    for (const item of items) {
      const badge = item.reason === "low_cover" ? tr(locale, "restockLowCover") : tr(locale, "restockDemandSignal");
      lines.push(`• ${item.productName} ×${item.suggestedQty} @ ${(item.unitPriceCents / 100).toFixed(2)} NGN — ${badge}`);
    }
    lines.push("", `Total: NGN ${(totalCents / 100).toFixed(2)}`);
    if (useCredit) {
      lines.push("", tr(locale, "restockCreditCap").replace("{limit}", (creditLimitCents / 100).toFixed(2)).replace("{available}", (creditAvailableCents / 100).toFixed(2)));
    }
    lines.push("", tr(locale, "restockConfirm"));
  }

  return { items, totalCents, creditLimitCents, creditAvailableCents, reply: lines.join("\n") };
}

export interface ConfirmRestockResult {
  reply: string;
  poIds: string[];
  alreadyConfirmed?: boolean;
}

export async function confirmRestockBasket(
  db: Db,
  opts: {
    sessionId: string;
    locale?: string;
  },
): Promise<ConfirmRestockResult> {
  const [row] = await db.select().from(goalBasketSessions).where(eq(goalBasketSessions.id, opts.sessionId)).limit(1);
  if (!row) return { reply: "Session not found.", poIds: [] };
  if (row.state === "restock_confirmed") {
    return { reply: tr(opts.locale, "restockConfirmed"), poIds: [], alreadyConfirmed: true };
  }

  const items = (row.matchedItems ?? []) as any[];
  if (items.length === 0) return { reply: "No items to restock.", poIds: [] };

  // Group by supplier
  const bySupplier = new Map<string, any[]>();
  for (const item of items) {
    const sid = item.merchantId ?? row.tenantId;
    const list = bySupplier.get(sid) ?? [];
    list.push(item);
    bySupplier.set(sid, list);
  }

  const poIds: string[] = [];
  for (const [supplierId, supplierItems] of Array.from(bySupplier.entries())) {
    const poId = crypto.randomUUID();
    const now = new Date();
    const subtotal = supplierItems.reduce((s: number, i: any) => s + (i.unitPriceCents ?? 0) * (i.quantity ?? 1), 0);
    await db.insert(purchaseOrders).values({
      id: poId,
      poNumber: `PO-RSK-${now.toISOString().slice(0, 10).replace(/-/g, "")}-${crypto.randomUUID().slice(0, 6).toUpperCase()}`,
      buyerTenantId: row.tenantId,
      supplierTenantId: supplierId,
      status: "draft",
      subtotalCents: subtotal,
      paymentMode: "credit",
      notes: "W69 restock-my-shop draft",
      createdAt: now,
      updatedAt: now,
    });
    for (const item of supplierItems) {
      await db.insert(poItems).values({
        id: crypto.randomUUID(),
        poId,
        productRef: item.productId,
        name: item.productName,
        qty: item.quantity ?? 1,
        unitPriceCents: item.unitPriceCents ?? 0,
        lineTotalCents: (item.unitPriceCents ?? 0) * (item.quantity ?? 1),
      });
    }
    poIds.push(poId);
  }

  await db
    .update(goalBasketSessions)
    .set({ state: "restock_confirmed", updatedAt: new Date() })
    .where(eq(goalBasketSessions.id, opts.sessionId));

  return { reply: tr(opts.locale, "restockConfirmed"), poIds };
}
// === END W69 event-restock-voice ===
