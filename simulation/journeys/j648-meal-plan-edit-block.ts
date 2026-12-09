// === W70 gift-mealplan-group ===
/**
 * J648 — Meal Plan edit-block: sweep skips plans edited after cutoff.
 */
import { eq } from "drizzle-orm";
import { assert, type World, TENANT_ID } from "../world";
import { adminCaller } from "./helpers";
import type { Journey } from "../runner";

export const journey: Journey = {
  id: "J648",
  name: "Meal Plan edit-block sweep skip",
  feature: "W70 Meal-Plan Subscription",
  async run(world: World) {
    const phone = "2348000000648";
    const db = world.db;
    await world.grantConsent(phone);
    const caller = await adminCaller();

    const { products } = await import("../../drizzle/schema");
    await db.insert(products).values([
      { id: "p-j648-rice", tenantId: TENANT_ID, name: "Rice", sku: "J648-RICE", price: "1200.00", currency: "NGN", stockQuantity: 100, status: "active", category: "grain" },
    ]).onConflictDoNothing();

    world.llm.when((text: string) => text.includes("meal-planning assistant"), {
      needs: [{ name: "Rice", quantity: 1, unit: "kg", category: "grain" }],
    });

    const start = await caller.goalBasket.startMealPlan({
      tenantId: TENANT_ID,
      customerPhone: phone,
      goalText: "Weekly rice delivery",
      budgetCents: 100000,
    });
    assert(start.planId != null, "J648-1: plan created");

    // Set nextRunAt in past, but updatedAt in future (edit after cutoff)
    const { mealPlanSessions } = await import("../../drizzle/schema");
    const future = new Date(Date.now() + 24 * 3600 * 1000);
    await db.update(mealPlanSessions)
      .set({ nextRunAt: new Date(Date.now() - 3600 * 1000), updatedAt: future })
      .where(eq(mealPlanSessions.id, start.planId));

    const { runMealPlanSweep } = await import("../../server/services/mealPlanSubscription");
    const sweep = await runMealPlanSweep(db, { now: new Date() });
    assert(sweep.processed === 0, `J648-2: sweep skipped edited plan (processed=${sweep.processed})`);
  },
};
