// === W70 gift-mealplan-group ===
/**
 * J649 — Meal Plan cancel: plan state becomes cancelled.
 */
import { eq } from "drizzle-orm";
import { assert, type World, TENANT_ID } from "../world";
import { adminCaller } from "./helpers";
import type { Journey } from "../runner";

export const journey: Journey = {
  id: "J649",
  name: "Meal Plan cancel",
  feature: "W70 Meal-Plan Subscription",
  async run(world: World) {
    const phone = "2348000000649";
    const db = world.db;
    await world.grantConsent(phone);
    const caller = await adminCaller();

    const { products } = await import("../../drizzle/schema");
    await db.insert(products).values([
      { id: "p-j649-rice", tenantId: TENANT_ID, name: "Rice", sku: "J649-RICE", price: "1200.00", currency: "NGN", stockQuantity: 100, status: "active", category: "grain" },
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
    assert(start.planId != null, "J649-1: plan created");

    const cancel = await caller.goalBasket.cancelMealPlan({ planId: start.planId });
    assert(cancel.reply.includes("cancelled") || cancel.reply.includes("Cancelled"), "J649-2: cancel reply");

    const { mealPlanSessions } = await import("../../drizzle/schema");
    const [plan] = await db.select().from(mealPlanSessions).where(eq(mealPlanSessions.id, start.planId));
    assert(plan.state === "cancelled", `J649-3: plan state cancelled (got ${plan.state})`);
  },
};
