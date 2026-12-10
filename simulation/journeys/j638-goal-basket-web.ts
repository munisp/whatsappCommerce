// === W68 goal-basket ===
/**
 * J638 — Web UI tRPC flow: start→update→confirm via caller; i18n catalog completeness.
 */
import { eq } from "drizzle-orm";
import { assert, type World, TENANT_ID } from "../world";
import { adminCaller } from "./helpers";
import type { Journey } from "../runner";

export const journey: Journey = {
  id: "J638",
  name: "Goal-basket web UI tRPC flow + i18n catalog completeness",
  feature: "W68 goal-basket web + i18n",
  async run(_world: World) {
    const caller = await adminCaller();

    // 1. tRPC start
    const start = await caller.goalBasket.start({
      tenantId: TENANT_ID, waPhoneNumber: "web-j638", goalText: "party jollof for 20",
    });
    assert(!!start.sessionId, "J638-1: start returns sessionId");
    assert(typeof start.reply === "string", "J638-1: start returns reply");

    // 2. tRPC get state
    const state = await caller.goalBasket.get({ sessionId: start.sessionId });
    assert(!!state, "J638-2: get returns state");
    assert(state!.tenantId === TENANT_ID, "J638-2: tenantId correct");

    // 3. tRPC update item quantity
    const { goalBasketSessions, products } = await import("../../drizzle/schema");
    const db = (await import("../../server/db")).getDb;
    const dbc = await db();
    if (dbc) {
      await dbc.insert(products).values([
        { id: "p-j638-chicken", tenantId: TENANT_ID, name: "Chicken", sku: "J638-CHI", price: "3500.00", currency: "NGN", stockQuantity: 20, status: "active", category: "protein" },
      ]).onConflictDoNothing();
      // Manually add a matched item to test update
      const [sess] = await dbc.select().from(goalBasketSessions).where(eq(goalBasketSessions.id, start.sessionId)).limit(1);
      if (sess) {
        const matched = [
          { needName: "Chicken", productId: "p-j638-chicken", productName: "Chicken", unitPriceCents: 350000, currency: "NGN", quantity: 2, merchantId: TENANT_ID },
        ];
        await dbc.update(goalBasketSessions).set({ matchedItems: matched, state: "composed" }).where(eq(goalBasketSessions.id, start.sessionId));
      }
    }

    const updated = await caller.goalBasket.updateItem({ sessionId: start.sessionId, productId: "p-j638-chicken", quantity: 5 });
    assert(updated.ok === true, "J638-3: updateItem succeeds");

    // 4. tRPC toggle addon
    const addonToggled = await caller.goalBasket.toggleAddon({ sessionId: start.sessionId, productId: "p-j638-chicken" });
    assert(addonToggled.ok === true, "J638-4: toggleAddon succeeds");

    // 5. tRPC toggle service
    const svcToggled = await caller.goalBasket.toggleService({ sessionId: start.sessionId, service: "delivery" });
    assert(svcToggled.services.delivery === true, "J638-5: delivery toggled on");

    // 6. i18n catalog completeness: all 8 locales have all 14 goal-basket keys
    const { LOCALE_PACKS, SUPPORTED_LOCALES } = await import("../../server/services/i18n");
    const goalKeys: string[] = [
      "goalBasketWelcome", "goalBasketClarify", "goalBasketDecomposed",
      "goalBasketMatched", "goalBasketUnmatched", "goalBasketAddons",
      "goalBasketServices", "goalBasketConfirm", "goalBasketConfirmed",
      "goalBasketCancelled", "goalBasketDoubleConfirm", "goalBasketNeedHeadcount",
      "goalBasketNeedTiming", "goalBasketLLMDown",
    ];
    for (const loc of SUPPORTED_LOCALES) {
      const pack = LOCALE_PACKS[loc];
      for (const k of goalKeys) {
        const v = (pack as any)[k];
        assert(typeof v === "string" && v.length > 0, `J638-6: ${loc}.${k} is present`);
      }
    }

    // 7. tRPC cancel (clean up)
    const cancelled = await caller.goalBasket.cancel({ sessionId: start.sessionId });
    assert(cancelled.reply.includes("cancelled") || cancelled.reply.includes("Cancelled"), "J638-7: cancel reply");
  },
};
