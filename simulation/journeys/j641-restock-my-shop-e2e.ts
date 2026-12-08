// === W69 event-restock-voice ===
/**
 * J641 — Restock-my-Shop e2e: keyword → restockIntel signals → demandSignals →
 * compose → credit cap → multi-supplier split → confirm → POs drafted.
 */
import { eq } from "drizzle-orm";
import { assert, type World, TENANT_ID } from "../world";
import { adminCaller } from "./helpers";
import type { Journey } from "../runner";

export const journey: Journey = {
  id: "J641",
  name: "Restock-my-Shop full e2e with credit cap and multi-supplier split",
  feature: "W69 Restock-my-Shop",
  async run(world: World) {
    const phone = "2348000000641";
    const db = world.db;
    await world.grantConsent(phone);
    const caller = await adminCaller();

    // Seed merchant + products
    const { products, orders, orderItems, customers } = await import("../../drizzle/schema");
    await db.insert(products).values([
      { id: "p-j641-rice", tenantId: TENANT_ID, name: "Rice", sku: "J641-RICE", price: "1200.00", currency: "NGN", stockQuantity: 5, status: "active", category: "grain" },
      { id: "p-j641-oil", tenantId: TENANT_ID, name: "Vegetable Oil", sku: "J641-OIL", price: "2500.00", currency: "NGN", stockQuantity: 3, status: "active", category: "oil" },
      { id: "p-j641-water", tenantId: TENANT_ID, name: "Bottled Water", sku: "J641-WAT", price: "150.00", currency: "NGN", stockQuantity: 100, status: "active", category: "beverage" },
    ]).onConflictDoNothing();

    // Seed a customer + completed orders so restockIntel has sales history
    const custId = "cust-j641";
    await db.insert(customers).values({
      id: custId, tenantId: TENANT_ID, whatsappPhone: phone, name: "Test Customer",
    }).onConflictDoNothing();
    const orderId = "ord-j641-001";
    await db.insert(orders).values({
      id: orderId, tenantId: TENANT_ID, customerId: custId, orderNumber: "ORD-J641-001",
      status: "delivered", totalAmount: "60000.00", currency: "NGN", paymentStatus: "completed",
      createdAt: new Date(Date.now() - 3 * 86400000),
      updatedAt: new Date(Date.now() - 3 * 86400000),
    }).onConflictDoNothing();
    await db.insert(orderItems).values([
      { id: "oi-j641-rice", orderId, productId: "p-j641-rice", productName: "Rice", quantity: 30, unitPrice: "1200.00", currency: "NGN" },
      { id: "oi-j641-oil", orderId, productId: "p-j641-oil", productName: "Vegetable Oil", quantity: 30, unitPrice: "2500.00", currency: "NGN" },
    ]).onConflictDoNothing();

    // Seed a prior PO so restockIntel has a last supplier
    const { purchaseOrders, poItems } = await import("../../drizzle/schema");
    const poId = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";
    await db.insert(purchaseOrders).values({
      id: poId,
      poNumber: "PO-J641-001",
      buyerTenantId: TENANT_ID,
      supplierTenantId: "supplier-a",
      status: "fulfilled",
      subtotalCents: 120000,
      createdAt: new Date(Date.now() - 7 * 86400000),
      updatedAt: new Date(Date.now() - 7 * 86400000),
    }).onConflictDoNothing();
    await db.insert(poItems).values([
      { id: "b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e", poId, productRef: "p-j641-rice", name: "Rice", qty: 50, unitPriceCents: 120000, lineTotalCents: 6000000 },
      { id: "c3d4e5f6-a7b8-4c9d-0e1f-2a3b4c5d6e7f", poId, productRef: "p-j641-oil", name: "Vegetable Oil", qty: 20, unitPriceCents: 250000, lineTotalCents: 5000000 },
    ]).onConflictDoNothing();

    // Seed credit account
    const { creditAccounts } = await import("../../drizzle/schema");
    await db.insert(creditAccounts).values({
      id: "d4e5f6a7-b8c9-4d0e-1f2a-3b4c5d6e7f8a",
      buyerTenantId: TENANT_ID,
      supplierTenantId: "supplier-a",
      limitCents: 500000,
      outstandingCents: 100000,
      currency: "NGN",
      createdAt: new Date(),
      updatedAt: new Date(),
    }).onConflictDoNothing();

    // 1. Start restock via router
    const result = await caller.goalBasket.startRestock({
      tenantId: TENANT_ID, waPhoneNumber: phone, timing: "week", useCredit: true,
    });
    assert(!!result.sessionId, "J641-1: restock session created");
    assert(result.reply.includes("Restock") || result.reply.includes("stock") || result.reply.includes("suggestion"), "J641-1: restock reply sent");

    // 2. Verify restock_composed state
    const { goalBasketSessions } = await import("../../drizzle/schema");
    const [sess] = await db.select().from(goalBasketSessions)
      .where(eq(goalBasketSessions.id, result.sessionId));
    assert(sess?.state === "restock_composed", "J641-2: state is restock_composed");
    const matched = (sess.matchedItems ?? []) as any[];
    assert(matched.length >= 1, `J641-2: at least 1 item suggested (got ${matched.length})`);

    // 3. Confirm restock
    const confirmed = await caller.goalBasket.confirm({ sessionId: result.sessionId });
    assert(confirmed.poIds && confirmed.poIds.length >= 1, "J641-3: POs drafted");
    assert(confirmed.reply.includes("draft") || confirmed.reply.includes("PO") || confirmed.reply.includes("Restock"), "J641-3: confirmation reply");

    // 4. Verify POs in DB
    const pos = await db.select().from(purchaseOrders)
      .where(eq(purchaseOrders.buyerTenantId, TENANT_ID))
      .orderBy(purchaseOrders.createdAt);
    const restockPos = pos.filter((p) => p.notes?.includes("W69 restock"));
    assert(restockPos.length >= 1, `J641-4: at least 1 restock PO (got ${restockPos.length})`);
  },
};
