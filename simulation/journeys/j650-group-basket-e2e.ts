// === W70 gift-mealplan-group ===
/**
 * J650 — Group basket create→invite→join→pay→confirm→execute.
 */
import { eq } from "drizzle-orm";
import { assert, type World, TENANT_ID } from "../world";
import { adminCaller } from "./helpers";
import type { Journey } from "../runner";

export const journey: Journey = {
  id: "J650",
  name: "Group basket full e2e",
  feature: "W70 Group/Co-op Basket",
  async run(world: World) {
    const adminPhone = "2348000000650";
    const memberPhone = "2348000000651";
    const db = world.db;
    await world.grantConsent(adminPhone);
    await world.grantConsent(memberPhone);
    const caller = await adminCaller();

    // Seed products and wallet credits
    const { products, customers } = await import("../../drizzle/schema");
    await db.insert(products).values([
      { id: "p-j650-rice", tenantId: TENANT_ID, name: "Rice", sku: "J650-RICE", price: "1200.00", currency: "NGN", stockQuantity: 100, status: "active", category: "grain" },
    ]).onConflictDoNothing();

    // Ensure customers exist with wallet credit
    await db.insert(customers).values([
      { id: "cust-j650-admin", tenantId: TENANT_ID, whatsappPhone: adminPhone, name: "Admin", totalOrders: 0, totalSpent: "0.00" },
      { id: "cust-j650-mem", tenantId: TENANT_ID, whatsappPhone: memberPhone, name: "Member", totalOrders: 0, totalSpent: "0.00" },
    ]).onConflictDoNothing();

    // Credit wallets
    const { creditWallet } = await import("../../server/services/customerWallet");
    await creditWallet(TENANT_ID, adminPhone, 100000, "topup", `j650-admin-${Date.now()}`, db);
    await creditWallet(TENANT_ID, memberPhone, 100000, "topup", `j650-mem-${Date.now()}`, db);

    // 1. Create group basket
    const created = await caller.groupBasket.create({
      tenantId: TENANT_ID,
      adminPhone,
      groupName: "Family Rice Purchase",
      memberPhones: [memberPhone],
      splitType: "equal",
    });
    assert(created.groupBasketId != null, "J650-1: group basket created");

    // 2. Member joins
    const joined = await caller.groupBasket.join({
      groupBasketId: created.groupBasketId,
      memberPhone,
    });
    assert(joined.reply.includes("joined") || joined.reply.includes("Joined"), "J650-2: member joined");

    // 3. Add item
    const added = await caller.groupBasket.addItem({
      groupBasketId: created.groupBasketId,
      productId: "p-j650-rice",
      quantity: 2,
      memberPhone: adminPhone,
    });
    assert(added.totalCents === 240000, `J650-3: total 2400*100*2=${added.totalCents}`);

    // 4. Calculate split
    const { calculateSplit } = await import("../../server/services/groupBasket");
    const split = await calculateSplit(db, created.groupBasketId);
    assert(split.members.length === 2, `J650-4: 2 members (got ${split.members.length})`);

    // 5. Pay shares
    const adminPaid = await caller.groupBasket.payShare({
      groupBasketId: created.groupBasketId,
      memberPhone: adminPhone,
      via: "wallet",
    });
    assert(adminPaid.success === true, "J650-5: admin paid");

    const memberPaid = await caller.groupBasket.payShare({
      groupBasketId: created.groupBasketId,
      memberPhone,
      via: "wallet",
    });
    assert(memberPaid.success === true, "J650-5: member paid");

    // 6. Confirm
    const confirmed = await caller.groupBasket.confirm({
      groupBasketId: created.groupBasketId,
    });
    assert(confirmed.reply.includes("executed") || confirmed.reply.includes("Executed"), "J650-6: group basket executed");

    // 7. Verify status
    const { groupBaskets } = await import("../../drizzle/schema");
    const [basket] = await db.select().from(groupBaskets).where(eq(groupBaskets.id, created.groupBasketId));
    assert(basket.status === "executed", `J650-7: status executed (got ${basket.status})`);
  },
};
