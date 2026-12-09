// === W70 gift-mealplan-group ===
/**
 * J651 — Group basket deadline-passed refund.
 */
import { eq } from "drizzle-orm";
import { assert, type World, TENANT_ID } from "../world";
import { adminCaller } from "./helpers";
import type { Journey } from "../runner";

export const journey: Journey = {
  id: "J651",
  name: "Group basket deadline refund",
  feature: "W70 Group/Co-op Basket",
  async run(world: World) {
    const adminPhone = "2348000000652";
    const memberPhone = "2348000000653";
    const db = world.db;
    await world.grantConsent(adminPhone);
    await world.grantConsent(memberPhone);
    const caller = await adminCaller();

    const { products, customers } = await import("../../drizzle/schema");
    await db.insert(products).values([
      { id: "p-j651-rice", tenantId: TENANT_ID, name: "Rice", sku: "J651-RICE", price: "1200.00", currency: "NGN", stockQuantity: 100, status: "active", category: "grain" },
    ]).onConflictDoNothing();

    await db.insert(customers).values([
      { id: "cust-j651-admin", tenantId: TENANT_ID, whatsappPhone: adminPhone, name: "Admin", totalOrders: 0, totalSpent: "0.00" },
      { id: "cust-j651-mem", tenantId: TENANT_ID, whatsappPhone: memberPhone, name: "Member", totalOrders: 0, totalSpent: "0.00" },
    ]).onConflictDoNothing();

    const { creditWallet } = await import("../../server/services/customerWallet");
    await creditWallet(TENANT_ID, memberPhone, 100000, "topup", `j651-mem-${Date.now()}`, db);

    const created = await caller.groupBasket.create({
      tenantId: TENANT_ID,
      adminPhone,
      groupName: "Expired Purchase",
      memberPhones: [memberPhone],
      deadlineHours: 1,
    });

    await caller.groupBasket.join({ groupBasketId: created.groupBasketId, memberPhone });
    await caller.groupBasket.addItem({ groupBasketId: created.groupBasketId, productId: "p-j651-rice", quantity: 1, memberPhone: adminPhone });
    await caller.groupBasket.payShare({ groupBasketId: created.groupBasketId, memberPhone, via: "wallet" });

    // Backdate deadline
    const { groupBaskets } = await import("../../drizzle/schema");
    await db.update(groupBaskets).set({ deadlineAt: new Date(Date.now() - 3600 * 1000) }).where(eq(groupBaskets.id, created.groupBasketId));

    // Cancel should refund
    const cancelled = await caller.groupBasket.cancel({ groupBasketId: created.groupBasketId });
    assert(cancelled.reply.includes("refund") || cancelled.reply.includes("Refund"), "J651-1: refund mentioned");

    const { groupBasketMembers } = await import("../../drizzle/schema");
    const members = await db.select().from(groupBasketMembers).where(eq(groupBasketMembers.groupBasketId, created.groupBasketId));
    const refundedMember = members.find((m) => m.memberPhone === memberPhone);
    assert(refundedMember?.status === "refunded", `J651-2: member refunded (got ${refundedMember?.status})`);
  },
};
