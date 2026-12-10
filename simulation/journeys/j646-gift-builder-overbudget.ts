// === W70 gift-mealplan-group ===
/**
 * J646 — Gift Builder over-budget: basket total exceeds budgetCap → flagged.
 */
import { assert, type World, TENANT_ID } from "../world";
import { adminCaller } from "./helpers";
import type { Journey } from "../runner";

export const journey: Journey = {
  id: "J646",
  name: "Gift Builder over-budget flag",
  feature: "W70 Gift Builder",
  async run(world: World) {
    const phone = "2348000000646";
    const db = world.db;
    await world.grantConsent(phone);
    const caller = await adminCaller();

    // Seed expensive product
    const { products } = await import("../../drizzle/schema");
    await db.insert(products).values([
      { id: "p-j646-tv", tenantId: TENANT_ID, name: "Big TV", sku: "J646-TV", price: "100000.00", currency: "NGN", stockQuantity: 5, status: "active", category: "electronics", giftCategories: ["electronics"] },
    ]).onConflictDoNothing();

    // The gift assistant (matched on its system prompt, so it wins over the parse rule below) only offers the TV.
    world.llm.when((_text: string, body: any) => JSON.stringify(body?.messages ?? []).includes("Nigerian gift assistant"), {
      needs: [
        { name: "Big TV", quantity: 1, unit: "pcs", category: "electronics" },
      ],
    });

    // parseGoal: a 5,000 naira budget (parseGoal reads budgets in naira).
    world.llm.when(/gift|present/i, {
      goal: "Gift for dad",
      headcount: null,
      timing: null,
      eventType: null,
      location: "Lagos",
      budgetCap: 5000,
      missing: [],
    });

    const start = await caller.goalBasket.startGift({
      tenantId: TENANT_ID, waPhoneNumber: phone,
      goalText: "Send a 5000 naira gift to my dad",
    });
    assert(start.overBudget === true, "J646-1: overBudget flagged");
    // The only product the assistant picked (NGN 100,000) cannot be trimmed to fit NGN 5,000, so it is flagged.
    assert(start.totalCents > 500_000, "J646-1: total exceeds the NGN 5,000 budget");
  },
};
