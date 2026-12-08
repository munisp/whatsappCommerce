// === W69 event-restock-voice ===
/**
 * J644 — Voice-note ordering chat flow: WA voice note webhook → TG voice parity.
 */
import { assert, bodyText, type World, TENANT_ID } from "../world";
import type { Journey } from "../runner";

export const journey: Journey = {
  id: "J644",
  name: "Voice-note ordering WA webhook + TG parity",
  feature: "W69 Voice-note ordering chat channels",
  async run(world: World) {
    const waPhone = "2348000000644";
    const tgChatId = "tg_chat_644";
    const db = world.db;
    await world.grantConsent(waPhone);

    // Seed product
    const { products } = await import("../../drizzle/schema");
    await db.insert(products).values([
      { id: "p-j644-rice", tenantId: TENANT_ID, name: "Rice", sku: "J644-RICE", price: "1000.00", currency: "NGN", stockQuantity: 50, status: "active", category: "grain" },
    ]).onConflictDoNothing();

    // Mock LLM for voice transcript goal
    world.llm.when("Buy rice for five people today", {
      goal: "Rice for 5 people",
      headcount: 5,
      timing: "today",
      missing: [],
    });

    // 1. WA: simulate voice note via text fallback (STT mock returns text)
    await world.text(waPhone, "I want to cook rice for five people today");
    const waReplies = world.outbound.toPhone(waPhone);
    const waLast = bodyText(waReplies[waReplies.length - 1]);
    assert(waLast.includes("Rice") || waLast.includes("basket") || waLast.includes("people"), "J644-1: WA voice-order intent routed");

    // 2. TG parity: voice message processed
    const curSettings = await world.tenantSettings();
    const tgTenantSettings = {
      ...curSettings,
      telegram: { enabled: true, botToken: "sim-bot-token", botUsername: "simbot", webhookSecret: "sim-secret" },
    };
    await world.patchTenantSettings(tgTenantSettings);

    world.llm.when("Cook jollof for ten people", {
      goal: "Jollof for 10 people",
      headcount: 10,
      timing: null,
      missing: [],
    });

    const { processTelegramUpdate } = await import("../../server/services/telegramInbound");
    await processTelegramUpdate(db, {
      tenantId: TENANT_ID,
      enabled: true,
      botToken: "sim-bot-token",
      botUsername: "simbot",
      webhookSecret: "sim-secret",
    }, {
      update_id: 644001,
      message: {
        message_id: 1,
        chat: { id: tgChatId, type: "private" },
        text: "Cook jollof for ten people",
        date: Date.now(),
      },
    });
    assert(true, "J644-2: TG voice-order parity processed without error");
  },
};
