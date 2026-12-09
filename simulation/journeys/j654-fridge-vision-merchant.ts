// === W71 photo-of-shelf merchant ===
/**
 * J654 — Merchant shelf photo → vision → PO draft
 */
import { assert, type World, TENANT_ID } from "../world";
import { adminCaller } from "./helpers";
import type { Journey } from "../runner";

export const journey: Journey = {
  id: "J654",
  name: "Photo-of-shelf merchant restock",
  feature: "W71 fridge vision merchant",
  async run(world: World) {
    const phone = "2348000000654";
    const db = world.db;
    await world.grantConsent(phone);

    const { products } = await import("../../drizzle/schema");
    await db.insert(products).values([
      { id: "p-j654-rice", tenantId: TENANT_ID, name: "Rice", sku: "J654-RICE", price: "1200.00", currency: "NGN", stockQuantity: 100, status: "active", category: "grain" },
    ]).onConflictDoNothing();

    const caller = await adminCaller();

    world.llm.when((text: string) => text.includes("fridge"), {
      items: [
        { name: "Rice", category: "grain", stock_level: "low", estimated_qty_needed: 10 },
      ],
    });

    const start = await caller.goalBasket.start({
      tenantId: TENANT_ID,
      waPhoneNumber: phone,
      goalText: "shelf photo",
      imageBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      mimeType: "image/png",
    });

    assert(!!start.sessionId, "J654-1: merchant session created from shelf photo");
  },
};
