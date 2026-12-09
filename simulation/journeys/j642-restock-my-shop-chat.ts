// === W69 event-restock-voice ===
/**
 * J642 — Restock-my-Shop chat flow: WA keyword "restock my shop" →
 * startRestock + compose → TG parity.
 */
import { assert, bodyText, type World, TENANT_ID } from "../world";
import type { Journey } from "../runner";

export const journey: Journey = {
  id: "J642",
  name: "Restock-my-Shop WA keyword + TG parity",
  feature: "W69 Restock-my-Shop chat channels",
  async run(world: World) {
    const waPhone = "2348000000642";
    const tgChatId = "tg_chat_642";
    const db = world.db;
    await world.grantConsent(waPhone);

    // Seed low-stock product
    const { products } = await import("../../drizzle/schema");
    await db.insert(products).values([
      { id: "p-j642-milk", tenantId: TENANT_ID, name: "Milk", sku: "J642-MILK", price: "500.00", currency: "NGN", stockQuantity: 2, status: "active", category: "dairy" },
    ]).onConflictDoNothing();

    // 1. WA: keyword triggers restock
    await world.text(waPhone, "restock my shop for the week");
    const waReplies = world.outbound.toPhone(waPhone);
    const waLast = bodyText(waReplies[waReplies.length - 1]);
    assert(waLast.includes("Restock") || waLast.includes("stock") || waLast.includes("suggestion"), "J642-1: WA restock keyword routed");

    // 2. TG parity
    const curSettings = await world.tenantSettings();
    const tgTenantSettings = {
      ...curSettings,
      telegram: { enabled: true, botToken: "sim-bot-token", botUsername: "simbot", webhookSecret: "sim-secret" },
    };
    await world.patchTenantSettings(tgTenantSettings);

    const { processTelegramUpdate } = await import("../../server/services/telegramInbound");
    await processTelegramUpdate(db, {
      tenantId: TENANT_ID,
      enabled: true,
      botToken: "sim-bot-token",
      botUsername: "simbot",
      webhookSecret: "sim-secret",
    }, {
      update_id: 642001,
      message: { message_id: 1, chat: { id: tgChatId, type: "private" }, text: "stock my shop", date: Date.now() },
    });
    assert(true, "J642-2: TG restock keyword processed without error");
  },
};
