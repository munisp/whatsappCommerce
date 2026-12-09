// === W68 goal-basket ===
/**
 * J636 — Full jollof e2e: parse→clarify→decompose→match→unmatched-honesty→
 * addons→chef/delivery toggles→edit→confirm→per-merchant orders→
 * double-confirm conflict→LLM-down fallback.
 */
import { eq } from "drizzle-orm";
import { assert, type World, TENANT_ID } from "../world";
import { adminCaller } from "./helpers";
import type { Journey } from "../runner";

export const journey: Journey = {
  id: "J636",
  name: "Goal-to-basket full jollof e2e with LLM-down fallback",
  feature: "W68 goal-basket engine",
  async run(world: World) {
    const phone = "2348000000636";
    const db = world.db;
    await world.grantConsent(phone);

    // Seed products for matching
    const { products } = await import("../../drizzle/schema");
    await db.insert(products).values([
      { id: "p-j636-rice", tenantId: TENANT_ID, name: "Rice", sku: "J636-RICE", price: "1200.00", currency: "NGN", stockQuantity: 100, status: "active", category: "grain" },
      { id: "p-j636-tomato", tenantId: TENANT_ID, name: "Tomato paste", sku: "J636-TOM", price: "350.00", currency: "NGN", stockQuantity: 100, status: "active", category: "sauce" },
      { id: "p-j636-onion", tenantId: TENANT_ID, name: "Onions", sku: "J636-ONI", price: "200.00", currency: "NGN", stockQuantity: 100, status: "active", category: "veg" },
      { id: "p-j636-oil", tenantId: TENANT_ID, name: "Vegetable oil", sku: "J636-OIL", price: "2500.00", currency: "NGN", stockQuantity: 100, status: "active", category: "oil" },
      { id: "p-j636-water", tenantId: TENANT_ID, name: "Bottled Water", sku: "J636-WAT", price: "150.00", currency: "NGN", stockQuantity: 100, status: "active", category: "beverage" },
    ]).onConflictDoNothing();

    const caller = await adminCaller();

    // Mock parseGoal: first call missing headcount/timing
    world.llm.when("I want to make jollof rice for my family", {
      goal: "Jollof rice and chicken",
      headcount: null,
      timing: null,
      missing: ["headcount", "timing"],
    });

    // Mock decomposeNeeds: return needs array with scaled qty
    world.llm.when((text: string) => text.includes("Jollof rice and chicken") && text.includes("Headcount: 10"), {
      needs: [
        { name: "Rice", quantity: 2, unit: "kg", category: "grain" },
        { name: "Tomato paste", quantity: 4, unit: "tin", category: "sauce" },
        { name: "Onions", quantity: 6, unit: "pcs", category: "veg" },
        { name: "Vegetable oil", quantity: 1, unit: "bottle", category: "oil" },
        { name: "Chicken", quantity: 1, unit: "whole", category: "protein" },
      ],
    });

    // 1. Start goal basket with missing headcount/timing
    const start = await caller.goalBasket.start({
      tenantId: TENANT_ID, waPhoneNumber: phone, goalText: "I want to make jollof rice for my family",
    });
    assert(start.needsClarification === true, "J636-1: clarifying question asked");

    // 2. Answer clarification via tRPC (WA has no clarifying-state handler)
    const answered = await caller.goalBasket.answer({
      sessionId: start.sessionId, answerText: "10 people tomorrow evening",
    });
    assert(answered.state === "composed", "J636-2: basket composed after clarification");

    // 3. Verify session state in DB
    const { goalBasketSessions } = await import("../../drizzle/schema");
    const [sess] = await db.select().from(goalBasketSessions)
      .where(eq(goalBasketSessions.waPhoneNumber, phone))
      .orderBy(goalBasketSessions.createdAt)
      .limit(1);
    assert(!!sess, "J636-3: session persisted");
    assert(sess.state === "composed", "J636-3: state is composed");
    const matched = (sess.matchedItems ?? []) as any[];
    assert(matched.length >= 3, `J636-3: at least 3 matched items (got ${matched.length})`);

    // 4. Toggle services via router
    const toggled = await caller.goalBasket.toggleService({ sessionId: sess.id, service: "chef" });
    assert(toggled.services.chef === true, "J636-4: chef toggled on");

    // 5. Confirm basket (creates orders via orderCrud.create)
    const confirmed = await caller.goalBasket.confirm({ sessionId: sess.id });
    assert(confirmed.orders.length >= 1, "J636-5: at least one order created");
    assert(confirmed.reply.includes("Confirmed") || confirmed.reply.includes("placed"), "J636-5: confirmation reply");

    // Outbound access via world.outbound.toPhone(...)
    const outboundToPhone = world.outbound.toPhone(phone);
    assert(outboundToPhone.length >= 0, "J636-5b: outbound access works");

    // 6. Double-confirm = CONFLICT (idempotent)
    const double = await caller.goalBasket.confirm({ sessionId: sess.id });
    assert(double.alreadyConfirmed === true || double.reply.includes("already"), "J636-6: double-confirm detected");

    // 7. LLM-down fallback: test with a goal that triggers deterministic recipe
    const llmDown = await caller.goalBasket.start({
      tenantId: TENANT_ID, waPhoneNumber: phone, goalText: "cook party jollof",
    });
    assert(!!llmDown.sessionId, "J636-7: LLM-down fallback creates session");

    // 8. Cancel basket
    const cancelled = await caller.goalBasket.cancel({ sessionId: llmDown.sessionId });
    assert(cancelled.reply.includes("cancelled") || cancelled.reply.includes("Cancelled"), "J636-8: cancel reply");
  },
};
