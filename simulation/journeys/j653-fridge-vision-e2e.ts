// === W71 photo-of-fridge ===
/**
 * J653 — Photo-of-fridge → vision → match → confirm
 */
import { eq } from "drizzle-orm";
import { assert, type World, TENANT_ID } from "../world";
import { adminCaller } from "./helpers";
import type { Journey } from "../runner";

export const journey: Journey = {
  id: "J653",
  name: "Photo-of-fridge vision-to-basket e2e",
  feature: "W71 fridge vision",
  async run(world: World) {
    const phone = "2348000000653";
    const db = world.db;
    await world.grantConsent(phone);

    const { products } = await import("../../drizzle/schema");
    await db.insert(products).values([
      { id: "p-j653-rice", tenantId: TENANT_ID, name: "Rice", sku: "J653-RICE", price: "1200.00", currency: "NGN", stockQuantity: 100, status: "active", category: "grain" },
      { id: "p-j653-oil", tenantId: TENANT_ID, name: "Vegetable oil", sku: "J653-OIL", price: "2500.00", currency: "NGN", stockQuantity: 100, status: "active", category: "oil" },
      { id: "p-j653-tomato", tenantId: TENANT_ID, name: "Tomato paste", sku: "J653-TOM", price: "350.00", currency: "NGN", stockQuantity: 100, status: "active", category: "sauce" },
    ]).onConflictDoNothing();

    const caller = await adminCaller();

    // Mock vision result
    world.llm.when((text: string) => text.includes("fridge"), {
      items: [
        { name: "Rice", category: "grain", stock_level: "low", estimated_qty_needed: 2 },
        { name: "Vegetable oil", category: "oil", stock_level: "empty", estimated_qty_needed: 1 },
        { name: "Tomato paste", category: "sauce", stock_level: "low", estimated_qty_needed: 2 },
      ],
    });

    const start = await caller.goalBasket.start({
      tenantId: TENANT_ID,
      waPhoneNumber: phone,
      goalText: "fridge photo",
      imageBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      mimeType: "image/png",
    });

    assert(!!start.sessionId, "J653-1: session created from photo");
    assert(start.reply.includes("analyzed") || start.reply.includes("items"), "J653-2: vision analyzed reply");

    const { goalBasketSessions } = await import("../../drizzle/schema");
    const [sess] = await db.select().from(goalBasketSessions)
      .where(eq(goalBasketSessions.id, start.sessionId))
      .limit(1);
    assert(!!sess, "J653-3: session persisted");
    const matched = (sess.matchedItems ?? []) as any[];
    assert(matched.length >= 2, `J653-3: at least 2 matched items (got ${matched.length})`);
  },
};
