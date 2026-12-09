// === W71 life-event-playbooks ===
/**
 * J661 — Life-event playbook learned template — enough confirmations→template regenerated
 */
import { eq } from "drizzle-orm";
import { assert, type World, TENANT_ID } from "../world";
import { adminCaller } from "./helpers";
import type { Journey } from "../runner";

export const journey: Journey = {
  id: "J661",
  name: "Life-event playbook learned template regeneration",
  feature: "W71 life event learned",
  async run(world: World) {
    const phone = "2348000000661";
    const db = world.db;
    await world.grantConsent(phone);

    const caller = await adminCaller();

    // Seed playbooks
    await caller.lifeEventPlaybooks.seed();

    const { lifeEventPlaybooks, confirmedPlaybookLearnings } = await import("../../drizzle/schema");

    // Insert 11 fake learnings to trigger regeneration
    for (let i = 0; i < 11; i++) {
      await db.insert(confirmedPlaybookLearnings).values({
        tenantId: TENANT_ID,
        eventType: "birthday",
        basketSnapshot: { items: [{ category: "catering", quantity: 5, unitPriceCents: 10000 }] },
        totalCents: 50000,
      });
    }

    // Start a session and learn from it
    const playbooks = await caller.lifeEventPlaybooks.list({ tenantId: TENANT_ID });
    const birthday = playbooks.find((p) => p.eventType === "birthday");
    assert(!!birthday, "J661-1: birthday playbook exists");

    const started = await caller.lifeEventPlaybooks.startFromPlaybook({
      tenantId: TENANT_ID,
      waPhoneNumber: phone,
      playbookId: birthday.id,
      headcount: 20,
    });

    // Mark session as confirmed by updating state directly
    const { goalBasketSessions } = await import("../../drizzle/schema");
    await db.update(goalBasketSessions)
      .set({ state: "confirmed", matchedItems: [{ productId: "p-j661", productName: "Cake", unitPriceCents: 80000, currency: "NGN", quantity: 1, merchantId: TENANT_ID, category: "catering" }] })
      .where(eq(goalBasketSessions.id, started.sessionId));

    const learned = await caller.lifeEventPlaybooks.learnFromBasket({ sessionId: started.sessionId });
    assert(learned.regenerated === true, "J661-2: template regenerated from learnings");
  },
};
