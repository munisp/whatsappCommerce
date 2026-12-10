// === W70 gift-mealplan-group ===
/**
 * J652 — Group basket by-item split calculation.
 */
import { eq } from "drizzle-orm";
import { assert, type World, TENANT_ID } from "../world";
import { adminCaller } from "./helpers";
import type { Journey } from "../runner";

export const journey: Journey = {
  id: "J652",
  name: "Group basket by-item split",
  feature: "W70 Group/Co-op Basket",
  async run(world: World) {
    const adminPhone = "2348000000654";
    const memberPhone = "2348000000655";
    const db = world.db;
    await world.grantConsent(adminPhone);
    await world.grantConsent(memberPhone);
    const caller = await adminCaller();

    const { products } = await import("../../drizzle/schema");
    await db.insert(products).values([
      { id: "p-j652-rice", tenantId: TENANT_ID, name: "Rice", sku: "J652-RICE", price: "1200.00", currency: "NGN", stockQuantity: 100, status: "active", category: "grain" },
      { id: "p-j652-oil", tenantId: TENANT_ID, name: "Oil", sku: "J652-OIL", price: "800.00", currency: "NGN", stockQuantity: 50, status: "active", category: "oil" },
    ]).onConflictDoNothing();

    const created = await caller.groupBasket.create({
      tenantId: TENANT_ID,
      adminPhone,
      groupName: "Split by Item",
      memberPhones: [memberPhone],
      splitType: "by_item",
    });

    await caller.groupBasket.join({ groupBasketId: created.groupBasketId, memberPhone });

    // Admin adds rice
    await caller.groupBasket.addItem({ groupBasketId: created.groupBasketId, productId: "p-j652-rice", quantity: 2, memberPhone: adminPhone });
    // Member adds oil
    await caller.groupBasket.addItem({ groupBasketId: created.groupBasketId, productId: "p-j652-oil", quantity: 1, memberPhone });

    const { calculateSplit } = await import("../../server/services/groupBasket");
    const split = await calculateSplit(db, created.groupBasketId);

    const adminShare = split.members.find((m) => m.phone === adminPhone);
    const memberShare = split.members.find((m) => m.phone === memberPhone);

    assert(adminShare?.shareCents === 240000, `J652-1: admin share 2400*100=${adminShare?.shareCents}`);
    assert(memberShare?.shareCents === 80000, `J652-2: member share 800*100=${memberShare?.shareCents}`);
  },
};
