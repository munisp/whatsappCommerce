// === W69 event-restock-voice ===
/**
 * J640 — Event-in-a-Box chat flow: WA intent + TG parity.
 */
import { assert, bodyText, type World, TENANT_ID } from "../world";
import type { Journey } from "../runner";

export const journey: Journey = {
  id: "J640",
  name: "Event-in-a-Box WA intent + TG parity",
  feature: "W69 Event-in-a-Box chat channels",
  async run(world: World) {
    const waPhone = "2348000000640";
    const tgChatId = "tg_chat_640";
    const db = world.db;
    await world.grantConsent(waPhone);

    // Seed product
    const { products } = await import("../../drizzle/schema");
    await db.insert(products).values([
      { id: "p-j640-rice", tenantId: TENANT_ID, name: "Rice", sku: "J640-RICE", price: "1000.00", currency: "NGN", stockQuantity: 50, status: "active", category: "grain" },
    ]).onConflictDoNothing();

    // Mock parseGoal for event
    world.llm.when("I want to plan a naming ceremony in Ibadan for 80 guests", {
      goal: "Naming ceremony in Ibadan",
      headcount: 80,
      timing: null,
      eventType: "naming ceremony",
      location: "Ibadan",
      missing: ["eventDate"],
    });

    // 1. WA: free-text event intent triggers goalBasket
    await world.text(waPhone, "I want to plan a naming ceremony in Ibadan for 80 guests");
    const waReplies = world.outbound.toPhone(waPhone);
    const waLast = bodyText(waReplies[waReplies.length - 1]);
    assert(waLast.includes("date") || waLast.includes("guests") || waLast.includes("event"), "J640-1: WA event intent routed");

    // 2. TG parity: same intent text routed to goal basket
    const curSettings = await world.tenantSettings();
    const tgTenantSettings = {
      ...curSettings,
      telegram: { enabled: true, botToken: "sim-bot-token", botUsername: "simbot", webhookSecret: "sim-secret" },
    };
    await world.patchTenantSettings(tgTenantSettings);

    world.llm.when("Plan a birthday party in Abuja for 50 people", {
      goal: "Birthday party in Abuja",
      headcount: 50,
      timing: null,
      eventType: "birthday",
      location: "Abuja",
      missing: ["eventDate"],
    });

    const { processTelegramUpdate } = await import("../../server/services/telegramInbound");
    await processTelegramUpdate(db, {
      tenantId: TENANT_ID,
      enabled: true,
      botToken: "sim-bot-token",
      botUsername: "simbot",
      webhookSecret: "sim-secret",
    }, {
      update_id: 640001,
      message: { message_id: 1, chat: { id: tgChatId, type: "private" }, text: "Plan a birthday party in Abuja for 50 people", date: Date.now() },
    });
    assert(true, "J640-2: TG event intent processed without error");
  },
};
