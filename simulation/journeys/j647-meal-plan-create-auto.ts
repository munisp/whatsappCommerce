// === W70 gift-mealplan-group ===
/**
 * J647 — Meal Plan create → sweep auto-executes on nextRunAt.
 */
import { eq, and } from "drizzle-orm";
import { assert, type World, TENANT_ID } from "../world";
import { adminCaller } from "./helpers";
import type { Journey } from "../runner";

export const journey: Journey = {
  id: "J647",
  name: "Meal Plan create and sweep auto-execute",
  feature: "W70 Meal-Plan Subscription",
  async run(world: World) {
    const phone = "2348000000647";
    const db = world.db;
    await world.grantConsent(phone);
    const caller = await adminCaller();

    // Seed products
    const { products } = await import("../../drizzle/schema");
    await db.insert(products).values([
      { id: "p-j647-rice", tenantId: TENANT_ID, name: "Rice", sku: "J647-RICE", price: "1200.00", currency: "NGN", stockQuantity: 100, status: "active", category: "grain" },
      { id: "p-j647-oil", tenantId: TENANT_ID, name: "Vegetable Oil", sku: "J647-OIL", price: "800.00", currency: "NGN", stockQuantity: 50, status: "active", category: "oil" },
    ]).onConflictDoNothing();

    // Mock LLM for meal plan decompose
    world.llm.when((text: string) => text.includes("meal-planning assistant"), {
      needs: [
        { name: "Rice", quantity: 2, unit: "kg", category: "grain" },
        { name: "Vegetable Oil", quantity: 1, unit: "bottle", category: "oil" },
      ],
    });

    // 1. Create meal plan
    const start = await caller.goalBasket.startMealPlan({
      tenantId: TENANT_ID,
      customerPhone: phone,
      goalText: "Weekly groceries for family of 4",
      budgetCents: 1000000,
      dayOfWeek: 1,
    });
    assert(start.planId != null, "J647-1: plan created");

    // 2. Backdate nextRunAt to trigger sweep
    const { mealPlanSessions } = await import("../../drizzle/schema");
    const past = new Date(Date.now() - 3600 * 1000);
    await db.update(mealPlanSessions).set({ nextRunAt: past }).where(eq(mealPlanSessions.id, start.planId));

    // 3. Run sweep
    const { runMealPlanSweep } = await import("../../server/services/mealPlanSubscription");
    const sweep = await runMealPlanSweep(db, {
      now: new Date(),
      createOrder: async () => ({ id: "order-j647", orderNumber: "J647-001" }),
    });
    assert(sweep.processed >= 1, `J647-2: sweep processed (got ${sweep.processed})`);

    // 4. Verify plan updated
    const [plan] = await db.select().from(mealPlanSessions).where(eq(mealPlanSessions.id, start.planId));
    assert(plan.totalRuns >= 1, `J647-3: totalRuns incremented (got ${plan.totalRuns})`);
  },
};
