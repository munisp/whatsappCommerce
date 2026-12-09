// === W71 merchant-goal-mode ===
/**
 * J659 — Merchant goal mode auto-expire on deadline
 */
import { assert, type World, TENANT_ID } from "../world";
import { adminCaller } from "./helpers";
import type { Journey } from "../runner";

export const journey: Journey = {
  id: "J659",
  name: "Merchant goal mode auto-expire",
  feature: "W71 merchant goal expire",
  async run(world: World) {
    const phone = "2348000000659";
    const db = world.db;
    await world.grantConsent(phone);

    const { products } = await import("../../drizzle/schema");
    await db.insert(products).values([
      { id: "p-j659-rice", tenantId: TENANT_ID, name: "Rice", sku: "J659-RICE", price: "1200.00", currency: "NGN", stockQuantity: 200, status: "active", category: "grain" },
    ]).onConflictDoNothing();

    const caller = await adminCaller();

    // Draft with past deadline
    const draft = await caller.merchantGoal.draft({
      tenantId: TENANT_ID,
      productId: "p-j659-rice",
      targetUnits: 200,
      deadlineAt: new Date(Date.now() - 24 * 3600 * 1000).toISOString(),
    });
    assert(!!draft.campaignId, "J659-1: campaign drafted");

    // Confirm
    await caller.merchantGoal.confirm({ campaignId: draft.campaignId });

    // Expire sweep
    const expired = await caller.merchantGoal.expire();
    assert(expired.expired >= 1, "J659-2: campaign expired");

    const campaign = await caller.merchantGoal.get({ campaignId: draft.campaignId });
    assert(campaign.status === "expired", "J659-3: status is expired");
  },
};
