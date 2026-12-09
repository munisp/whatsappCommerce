// === W71 budget-lock ===
/**
 * J655 — Budget-lock set → confirm basket under budget
 */
import { eq } from "drizzle-orm";
import { assert, type World, TENANT_ID } from "../world";
import { adminCaller } from "./helpers";
import type { Journey } from "../runner";

export const journey: Journey = {
  id: "J655",
  name: "Budget-lock set and basket under budget",
  feature: "W71 budget lock",
  async run(world: World) {
    const phone = "2348000000655";
    const db = world.db;
    await world.grantConsent(phone);

    const { products } = await import("../../drizzle/schema");
    await db.insert(products).values([
      { id: "p-j655-rice", tenantId: TENANT_ID, name: "Rice", sku: "J655-RICE", price: "500.00", currency: "NGN", stockQuantity: 100, status: "active", category: "grain" },
    ]).onConflictDoNothing();

    const caller = await adminCaller();

    // 1. Set budget lock
    const lock = await caller.budgetLock.set({
      tenantId: TENANT_ID,
      customerPhone: phone,
      budgetCents: 500000,
      period: "monthly",
      warningThreshold: 80,
    });
    assert(!!lock.lockId, "J655-1: budget lock set");

    // 2. Start basket (total 5000c, well under 500000c)
    world.llm.when("jollof", {
      goal: "Jollof rice", headcount: 2, timing: "tomorrow", missing: [],
    });
    world.llm.when((text: string) => text.includes("Jollof rice"), {
      needs: [{ name: "Rice", quantity: 1, unit: "kg", category: "grain" }],
    });

    const start = await caller.goalBasket.start({
      tenantId: TENANT_ID, waPhoneNumber: phone, goalText: "jollof",
    });
    assert(!start.needsClarification, "J655-2: no clarification needed");

    // 3. Confirm basket (should pass budget check)
    const confirmed = await caller.goalBasket.confirm({ sessionId: start.sessionId });
    assert(confirmed.orders.length >= 1, "J655-3: order created under budget");
  },
};
