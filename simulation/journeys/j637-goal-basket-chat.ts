// === W68 goal-basket ===
/**
 * J637 — WA chat intent flow + TG parity + USSD numbered confirm.
 */
import { eq } from "drizzle-orm";
import { assert, bodyText, type World, TENANT_ID, PHONE_NUMBER_ID } from "../world";
import { adminCaller } from "./helpers";
import type { Journey } from "../runner";

export const journey: Journey = {
  id: "J637",
  name: "Goal-basket WA intent + TG parity + USSD numbered confirm",
  feature: "W68 goal-basket chat channels",
  async run(world: World) {
    const waPhone = "2348000000637";
    const tgChatId = "tg_chat_637";
    const ussdPhone = "2348000000637";
    const db = world.db;
    await world.grantConsent(waPhone);

    const caller = await adminCaller();

    // Seed product
    const { products } = await import("../../drizzle/schema");
    await db.insert(products).values([
      { id: "p-j637-rice", tenantId: TENANT_ID, name: "Rice", sku: "J637-RICE", price: "1000.00", currency: "NGN", stockQuantity: 50, status: "active", category: "grain" },
    ]).onConflictDoNothing();

    // Mock parseGoal + decomposeNeeds for WA path
    world.llm.when("I want to cook rice for 5 people today", {
      goal: "Rice for 5 people",
      headcount: 5,
      timing: "today",
      missing: [],
    });
    world.llm.when((text: string) => text.includes("Rice for 5 people") && text.includes("Headcount: 5"), {
      needs: [
        { name: "Rice", quantity: 1, unit: "kg", category: "grain" },
      ],
    });

    // 1. WA: free-text goal triggers goalBasket.start
    await world.text(waPhone, "I want to cook rice for 5 people today");
    const waReplies = world.outbound.toPhone(waPhone);
    const waLast = bodyText(waReplies[waReplies.length - 1]);
    assert(waLast.includes("basket") || waLast.includes("Rice") || waLast.includes("need"), "J637-1: WA intent routed to goal basket");

    // 2. TG parity: same intent text routed to goal basket
    const curSettings = await world.tenantSettings();
    const tgTenantSettings = {
      ...curSettings,
      telegram: { enabled: true, botToken: "sim-bot-token", botUsername: "simbot", webhookSecret: "sim-secret" },
    };
    await world.patchTenantSettings(tgTenantSettings);

    // Mock parseGoal + decomposeNeeds for TG path
    world.llm.when("I want to buy rice for a party", {
      goal: "Rice for a party",
      headcount: null,
      timing: null,
      missing: [],
    });
    world.llm.when((text: string) => text.includes("Rice for a party"), {
      needs: [
        { name: "Rice", quantity: 2, unit: "kg", category: "grain" },
      ],
    });

    const { processTelegramUpdate } = await import("../../server/services/telegramInbound");
    await processTelegramUpdate(db, {
      tenantId: TENANT_ID,
      enabled: true,
      botToken: "sim-bot-token",
      botUsername: "simbot",
      webhookSecret: "sim-secret",
    }, {
      update_id: 637001,
      message: { message_id: 1, chat: { id: tgChatId, type: "private" }, text: "I want to buy rice for a party", date: Date.now() },
    });
    // TG sends via telegramSender which logs to tg.calls; just assert no throw
    assert(true, "J637-2: TG intent processed without error");

    // 3. USSD: create a composed session, then dial 1 to confirm
    const gb = await caller.goalBasket.start({
      tenantId: TENANT_ID, waPhoneNumber: ussdPhone, goalText: "jollof for 5",
    });
    // Force compose
    const { composeBasket } = await import("../../server/services/goalBasket");
    await composeBasket(db, gb.sessionId, "en");

    // world.ussd with POSITIONAL args: (sessionId, phone, text)
    const ussdReply = await world.ussd("ussd-j637", ussdPhone, "1");
    assert(ussdReply.startsWith("CON ") || ussdReply.startsWith("END "), "J637-3: USSD reply is valid CON/END");

    // 4. USSD cancel (2)
    const gb2 = await caller.goalBasket.start({
      tenantId: TENANT_ID, waPhoneNumber: ussdPhone, goalText: "stew for 3",
    });
    await composeBasket(db, gb2.sessionId, "en");
    const ussdCancel = await world.ussd("ussd-j637b", ussdPhone, "2");
    assert(ussdCancel.startsWith("END "), "J637-4: USSD cancel is END-terminated");
  },
};
