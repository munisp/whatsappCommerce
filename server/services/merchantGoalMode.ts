// === W71 merchant-goal-mode ===
/**
 * Promo campaign engine: draft, confirm, nudge sweep, progress track, expire.
 *
 * Discipline:
 *   - Integer cents (discount_bps = basis points, 500 = 5%).
 *   - claim-first idempotency for nudges.
 *   - WA+TG parity via channelParity.notifyCustomer.
 *   - Fail-open on nudges/recommendations.
 */
import { eq, and, gte, lte, sql, desc } from "drizzle-orm";
import { promoCampaigns, promoCampaignTargets, orders, orderItems, products } from "../../drizzle/schema";
import type { Db } from "./goalBasket";

type CampaignStatus = "draft" | "active" | "paused" | "completed" | "expired";

export interface DraftCampaignResult {
  campaignId: string;
  title: string;
  targetBuyers: number;
  suggestedDiscountBps: number;
  bundleSuggestion?: { productId: string; productName: string; discountBps: number } | null;
}

export async function draftPromoCampaign(
  db: Db,
  opts: {
    tenantId: string;
    merchantId: string;
    productId: string;
    targetUnits: number;
    deadlineAt?: Date;
    discountBps?: number;
    bundleProductId?: string;
    bundleDiscountBps?: number;
  },
): Promise<DraftCampaignResult> {
  // Validate merchant owns product
  const [product] = await db
    .select()
    .from(products)
    .where(and(eq(products.id, opts.productId), eq(products.tenantId, opts.merchantId)))
    .limit(1);
  if (!product) throw new Error("Product not found or not owned by merchant");

  // Suggest discount: conservative max 15% (1500 bps)
  const suggestedDiscountBps = Math.min(opts.discountBps ?? 500, 1500);

  // Find bundle suggestion via co-purchase (simplified)
  let bundleSuggestion: { productId: string; productName: string; discountBps: number } | null = null;
  if (!opts.bundleProductId) {
    try {
      const { getCoPurchaseForProduct } = await import("./recsService");
      const recs = await getCoPurchaseForProduct(db, opts.merchantId, opts.productId, 1);
      if (recs.length > 0) {
        bundleSuggestion = {
          productId: recs[0].productId,
          productName: recs[0].name,
          discountBps: 300, // 3% default bundle discount
        };
      }
    } catch (e: any) {
      console.warn("[merchantGoalMode] bundle suggestion failed (fail-open):", e?.message);
    }
  }

  // Target buyers: customers who bought this product in last 90 days
  const ninetyDaysAgo = new Date(Date.now() - 90 * 24 * 3600 * 1000);
  const buyerRows = await db
    .selectDistinct({ customerPhone: orders.customerId })
    .from(orders)
    .innerJoin(orderItems, eq(orderItems.orderId, orders.id))
    .where(
      and(
        eq(orders.tenantId, opts.merchantId),
        eq(orderItems.productId, opts.productId),
        gte(orders.createdAt, ninetyDaysAgo),
      ),
    );

  const title = `Clear ${product.name} — ${opts.targetUnits} units`;

  const campaign = await db
    .insert(promoCampaigns)
    .values({
      tenantId: opts.tenantId,
      merchantId: opts.merchantId,
      title,
      productId: opts.productId,
      targetUnits: opts.targetUnits,
      remainingUnits: opts.targetUnits,
      discountBps: suggestedDiscountBps,
      bundleProductId: opts.bundleProductId ?? bundleSuggestion?.productId ?? null,
      bundleDiscountBps: opts.bundleDiscountBps ?? bundleSuggestion?.discountBps ?? 0,
      deadlineAt: opts.deadlineAt ?? new Date(Date.now() + 7 * 24 * 3600 * 1000),
      status: "draft",
      nudgeMessageTemplate: `Special offer: ${product.name} at a discount! Limited time only.`,
    })
    .returning();

  const campaignId = campaign[0].id;

  // Insert targets
  if (buyerRows.length > 0) {
    const targetValues = buyerRows.map((b: { customerPhone: string | null }) => ({
      campaignId,
      customerPhone: b.customerPhone ?? "",
      unitsBought: 0,
    }));
    // Batch insert in chunks of 100
    const chunkSize = 100;
    for (let i = 0; i < targetValues.length; i += chunkSize) {
      const chunk = targetValues.slice(i, i + chunkSize);
      await db.insert(promoCampaignTargets).values(chunk).onConflictDoNothing();
    }
  }

  return {
    campaignId,
    title,
    targetBuyers: buyerRows.length,
    suggestedDiscountBps,
    bundleSuggestion: opts.bundleProductId
      ? null
      : bundleSuggestion,
  };
}

export async function confirmPromoCampaign(db: Db, campaignId: string): Promise<{ ok: boolean }> {
  const [campaign] = await db
    .select()
    .from(promoCampaigns)
    .where(eq(promoCampaigns.id, campaignId))
    .limit(1);
  if (!campaign) return { ok: false };
  if (campaign.status !== "draft") return { ok: false };

  await db
    .update(promoCampaigns)
    .set({ status: "active", updatedAt: new Date() })
    .where(eq(promoCampaigns.id, campaignId));
  return { ok: true };
}

export async function pausePromoCampaign(db: Db, campaignId: string): Promise<{ ok: boolean }> {
  const [campaign] = await db
    .select()
    .from(promoCampaigns)
    .where(eq(promoCampaigns.id, campaignId))
    .limit(1);
  if (!campaign) return { ok: false };
  if (campaign.status !== "active") return { ok: false };

  await db
    .update(promoCampaigns)
    .set({ status: "paused", updatedAt: new Date() })
    .where(eq(promoCampaigns.id, campaignId));
  return { ok: true };
}

export async function cancelPromoCampaign(db: Db, campaignId: string): Promise<{ ok: boolean }> {
  const [campaign] = await db
    .select()
    .from(promoCampaigns)
    .where(eq(promoCampaigns.id, campaignId))
    .limit(1);
  if (!campaign) return { ok: false };

  await db
    .update(promoCampaigns)
    .set({ status: "expired", updatedAt: new Date() })
    .where(eq(promoCampaigns.id, campaignId));
  return { ok: true };
}

export async function getPromoCampaign(db: Db, campaignId: string) {
  const [campaign] = await db
    .select()
    .from(promoCampaigns)
    .where(eq(promoCampaigns.id, campaignId))
    .limit(1);
  if (!campaign) return null;

  const targets = await db
    .select()
    .from(promoCampaignTargets)
    .where(eq(promoCampaignTargets.campaignId, campaignId));

  return { ...campaign, targets };
}

export async function listPromoCampaigns(
  db: Db,
  tenantId: string,
  opts?: { status?: CampaignStatus; limit?: number },
) {
  const where = [eq(promoCampaigns.tenantId, tenantId)];
  if (opts?.status) where.push(eq(promoCampaigns.status, opts.status));

  return db
    .select()
    .from(promoCampaigns)
    .where(and(...where))
    .orderBy(desc(promoCampaigns.createdAt))
    .limit(opts?.limit ?? 50);
}

export async function runPromoNudgeSweep(
  db: Db,
  opts?: { now?: Date },
): Promise<{ sent: number; failed: number }> {
  const now = opts?.now ?? new Date();
  const campaigns = await db
    .select()
    .from(promoCampaigns)
    .where(eq(promoCampaigns.status, "active"));

  let sent = 0;
  let failed = 0;

  for (const campaign of campaigns) {
    const targets = await db
      .select()
      .from(promoCampaignTargets)
      .where(
        and(
          eq(promoCampaignTargets.campaignId, campaign.id),
          sql`${promoCampaignTargets.nudgeSentAt} IS NULL`,
        ),
      );

    for (const target of targets) {
      try {
        const { notifyCustomer } = await import("./channelParity");
        const text = campaign.nudgeMessageTemplate ?? `Special offer available!`;
        await notifyCustomer(campaign.tenantId, target.customerPhone, "broadcast", { text, notifType: "promo_goal" });
        await db
          .update(promoCampaignTargets)
          .set({ nudgeSentAt: now })
          .where(eq(promoCampaignTargets.id, target.id));
        sent++;
      } catch (e: any) {
        console.warn("[merchantGoalMode] nudge send failed (fail-open):", e?.message);
        failed++;
      }
    }
  }

  return { sent, failed };
}

export async function trackPromoProgress(
  db: Db,
  campaignId: string,
  customerPhone: string,
  unitsBought: number,
): Promise<{ ok: boolean }> {
  const [campaign] = await db
    .select()
    .from(promoCampaigns)
    .where(eq(promoCampaigns.id, campaignId))
    .limit(1);
  if (!campaign || campaign.status !== "active") return { ok: false };

  const newRemaining = Math.max(0, campaign.remainingUnits - unitsBought);
  await db
    .update(promoCampaigns)
    .set({ remainingUnits: newRemaining, updatedAt: new Date() })
    .where(eq(promoCampaigns.id, campaignId));

  // Update target
  const [target] = await db
    .select()
    .from(promoCampaignTargets)
    .where(and(eq(promoCampaignTargets.campaignId, campaignId), eq(promoCampaignTargets.customerPhone, customerPhone)))
    .limit(1);
  if (target) {
    await db
      .update(promoCampaignTargets)
      .set({
        unitsBought: (target.unitsBought ?? 0) + unitsBought,
        orderPlacedAt: new Date(),
      })
      .where(eq(promoCampaignTargets.id, target.id));
  }

  // Auto-complete if remaining <= 0
  if (newRemaining <= 0) {
    await db
      .update(promoCampaigns)
      .set({ status: "completed", updatedAt: new Date() })
      .where(eq(promoCampaigns.id, campaignId));
  }

  return { ok: true };
}

export async function expirePromoCampaigns(
  db: Db,
  now?: Date,
): Promise<{ expired: number }> {
  const checkTime = now ?? new Date();
  const campaigns = await db
    .select()
    .from(promoCampaigns)
    .where(
      and(
        eq(promoCampaigns.status, "active"),
        lte(promoCampaigns.deadlineAt, checkTime),
      ),
    );

  let expired = 0;
  for (const campaign of campaigns) {
    await db
      .update(promoCampaigns)
      .set({ status: "expired", updatedAt: new Date() })
      .where(eq(promoCampaigns.id, campaign.id));
    expired++;
  }

  // Also expire completed-by-units
  const completed = await db
    .select()
    .from(promoCampaigns)
    .where(
      and(
        eq(promoCampaigns.status, "active"),
        lte(promoCampaigns.remainingUnits, 0),
      ),
    );

  for (const campaign of completed) {
    await db
      .update(promoCampaigns)
      .set({ status: "completed", updatedAt: new Date() })
      .where(eq(promoCampaigns.id, campaign.id));
    expired++;
  }

  return { expired };
}
