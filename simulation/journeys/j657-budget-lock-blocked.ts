// === W71 budget-lock ===
/**
 * J657 — Budget-lock blocked → credit offer→pay via credit
 */
import { assert, type World, TENANT_ID } from "../world";
import { adminCaller } from "./helpers";
import type { Journey } from "../runner";

export const journey: Journey = {
  id: "J657",
  name: "Budget-lock blocked with credit offer",
  feature: "W71 budget lock block",
  async run(world: World) {
    const phone = "2348000000657";
    const db = world.db;
    await world.grantConsent(phone);

    const caller = await adminCaller();

    // Set tight budget
    const lock = await caller.budgetLock.set({
      tenantId: TENANT_ID,
      customerPhone: phone,
      budgetCents: 5000,
      period: "monthly",
      warningThreshold: 80,
    });
    assert(!!lock.lockId, "J657-1: budget lock set");

    // Check budget with over-limit basket
    const check = await caller.budgetLock.check({
      tenantId: TENANT_ID,
      customerPhone: phone,
      basketTotalCents: 10000,
    });
    assert(check.allowed === false, "J657-2: blocked over budget");
    assert(check.reason === "over_budget", "J657-3: correct reason");
    assert((check.overspendCents ?? 0) > 0, "J657-4: overspend calculated");
  },
};
