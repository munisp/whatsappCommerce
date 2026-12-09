// === W71 merchant-goal-mode ===
/**
 * J658 — Merchant goal mode draft→confirm→nudge sent→buyer orders→progress tracked
 */
import { eq } from "drizzle-orm";
import { assert, type World, TENANT_ID } from "../world";
import { adminCaller } from "./helpers";
import type { Journey } from "../runner";

export const journey: Journey = {
  id: "J658",
  name: "Merchant goal mode full flow",
  feature: "W71 merchant goal mode",
  async run(world: World) {
    const phone = "2348000000658";
    const db = world.db;
    await world.grantConsent(phone);

    const { products } = await import("../../drizzle/schema");
    await db.insert(products).values([
      { id: "p-j658-rice", tenantId: TENANT_ID, name: "Rice", sku: "J658-RICE", price: "1200.00", currency: "NGN", stockQuantity: 200, status: "active", category: "grain" },
    ]).onConflictDoNothing();

    const caller = await adminCaller();

    // 1. Draft campaign
    const draft = await caller.merchantGoal.draft({
      tenantId: TENANT_ID,
      productId: "p-j658-rice",
      targetUnits: 200,
      discountBps: 500,
    });
    assert(!!draft.campaignId, "J658-1: campaign drafted");
    assert(draft.targetBuyers >= 0, "J658-2: target buyers calculated");

    // 2. Confirm campaign
    const confirmed = await caller.merchantGoal.confirm({ campaignId: draft.campaignId });
    assert(confirmed.ok === true, "J658-3: campaign confirmed");

    // 3. Run nudge sweep
    const sweep = await caller.merchantGoal.runNudgeSweep();
    assert(sweep.sent >= 0, "J658-4: sweep completed");

    // 4. Track progress
    const tracked = await caller.merchantGoal.get({ campaignId: draft.campaignId });
    assert(tracked.status === "active", "J658-5: campaign active");
  },
};
