// === W71 budget-lock ===
/**
 * J656 — Budget-lock warning at 80% → suggest substitutions
 */
import { assert, type World, TENANT_ID } from "../world";
import { adminCaller } from "./helpers";
import type { Journey } from "../runner";

export const journey: Journey = {
  id: "J656",
  name: "Budget-lock warning at 80% threshold",
  feature: "W71 budget lock warning",
  async run(world: World) {
    const phone = "2348000000656";
    const db = world.db;
    await world.grantConsent(phone);

    const caller = await adminCaller();

    // Set low budget to trigger warning
    const lock = await caller.budgetLock.set({
      tenantId: TENANT_ID,
      customerPhone: phone,
      budgetCents: 10000,
      period: "monthly",
      warningThreshold: 80,
    });
    assert(!!lock.lockId, "J656-1: budget lock set");

    // Check budget with a basket that pushes near the limit
    const check = await caller.budgetLock.check({
      tenantId: TENANT_ID,
      customerPhone: phone,
      basketTotalCents: 8500,
    });
    assert(check.allowed === true, "J656-2: still allowed");
    assert(check.warning === true, "J656-3: warning triggered at 85%");
  },
};
