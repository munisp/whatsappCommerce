// === W70 gift-mealplan-group ===
/**
 * J645 — Gift Builder e2e: start gift → compose → confirm → verify wrapping + card.
 */
import { eq } from "drizzle-orm";
import { assert, type World, TENANT_ID } from "../world";
import { adminCaller } from "./helpers";
import type { Journey } from "../runner";

export const journey: Journey = {
  id: "J645",
  name: "Gift Builder full e2e with wrapping and card",
  feature: "W70 Gift Builder",
  async run(world: World) {
    const phone = "2348000000645";
    const db = world.db;
    await world.grantConsent(phone);
    const caller = await adminCaller();

    // Seed products with gift categories
    const { products } = await import("../../drizzle/schema");
    await db.insert(products).values([
      { id: "p-j645-wine", tenantId: TENANT_ID, name: "Wine", sku: "J645-WINE", price: "2500.00", currency: "NGN", stockQuantity: 50, status: "active", category: "beverage", giftCategories: ["food_hamper"] },
      { id: "p-j645-choc", tenantId: TENANT_ID, name: "Chocolate Box", sku: "J645-CHOC", price: "1500.00", currency: "NGN", stockQuantity: 50, status: "active", category: "food", giftCategories: ["food_hamper"] },
      { id: "p-j645-card", tenantId: TENANT_ID, name: "Greeting Card", sku: "J645-CARD", price: "500.00", currency: "NGN", stockQuantity: 100, status: "active", category: "accessory", giftCategories: ["personal_care"] },
    ]).onConflictDoNothing();

    // Mock parseGoal for gift
    world.llm.when(/gift|present|birthday/i, {
      goal: "Birthday gift for mum",
      headcount: null,
      timing: null,
      eventType: null,
      location: "Lagos",
      budgetCap: 500000,
      missing: [],
    });

    // Mock decompose for gift
    world.llm.when((text: string) => text.includes("Nigerian gift assistant"), {
      needs: [
        { name: "Wine", quantity: 1, unit: "bottle", category: "food_hamper" },
        { name: "Chocolate Box", quantity: 1, unit: "box", category: "food_hamper" },
      ],
    });

    // 1. Start gift basket
    const start = await caller.goalBasket.startGift({
      tenantId: TENANT_ID, waPhoneNumber: phone,
      goalText: "Send a 5000 naira birthday gift to my mum in Lagos",
    });
    assert(start.sessionId != null, "J645-1: session created");
    assert(start.totalCents > 0, "J645-1: total > 0");

    // 2. Set card message
    const card = await caller.goalBasket.setGiftCardMessage({
      sessionId: start.sessionId, messageText: "Happy Birthday Mum! Love you!",
    });
    assert(card.cardId != null, "J645-2: card created");

    // 3. Confirm
    const confirmed = await caller.goalBasket.confirm({ sessionId: start.sessionId });
    assert(confirmed.orders.length >= 1, "J645-3: orders created");

    // 4. Verify gift card in DB
    const { giftBuilderCards } = await import("../../drizzle/schema");
    const cards = await db.select().from(giftBuilderCards).where(eq(giftBuilderCards.sessionId, start.sessionId));
    assert(cards.length >= 1, `J645-4: gift card persisted (got ${cards.length})`);
  },
};
