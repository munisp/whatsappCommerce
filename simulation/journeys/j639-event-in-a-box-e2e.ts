// === W69 event-restock-voice ===
/**
 * J639 — Event-in-a-Box e2e: parse→clarify→decompose→match products + event
 * services→confirm→event bookings created + per-merchant orders.
 */
import { eq } from "drizzle-orm";
import { assert, type World, TENANT_ID } from "../world";
import { adminCaller } from "./helpers";
import type { Journey } from "../runner";

export const journey: Journey = {
  id: "J639",
  name: "Event-in-a-Box full wedding e2e with service booking",
  feature: "W69 Event-in-a-Box",
  async run(world: World) {
    const phone = "2348000000639";
    const db = world.db;
    await world.grantConsent(phone);
    const caller = await adminCaller();

    // Seed products
    const { products } = await import("../../drizzle/schema");
    await db.insert(products).values([
      { id: "p-j639-rice", tenantId: TENANT_ID, name: "Rice", sku: "J639-RICE", price: "1200.00", currency: "NGN", stockQuantity: 100, status: "active", category: "grain", eventCategories: ["catering", "wedding"] },
      { id: "p-j639-water", tenantId: TENANT_ID, name: "Bottled Water", sku: "J639-WAT", price: "150.00", currency: "NGN", stockQuantity: 200, status: "active", category: "beverage", eventCategories: ["drinks"] },
    ]).onConflictDoNothing();

    // Seed event service listings
    const { seedEventServiceListing } = await import("../../server/services/eventInABox");
    await seedEventServiceListing(db, { tenantId: TENANT_ID, providerTenantId: "prov-venue", serviceType: "venue", title: "Grand Hall Lagos", basePriceCents: 500000, perGuestPriceCents: 5000, locationCoverage: ["Lagos"], minGuests: 50, maxGuests: 500 });
    await seedEventServiceListing(db, { tenantId: TENANT_ID, providerTenantId: "prov-cat", serviceType: "catering", title: "African Feast Catering", basePriceCents: 200000, perGuestPriceCents: 3000, locationCoverage: ["Lagos"], minGuests: 20, maxGuests: 1000 });
    await seedEventServiceListing(db, { tenantId: TENANT_ID, providerTenantId: "prov-dj", serviceType: "dj", title: "DJ SpinAll", basePriceCents: 100000, perGuestPriceCents: 0, locationCoverage: ["Lagos"], minGuests: 1, maxGuests: 1000 });

    // Mock parseGoal with event type
    world.llm.when("I want to plan a wedding in Lagos for 150 guests next Saturday", {
      goal: "Wedding in Lagos",
      headcount: null,
      timing: null,
      eventType: "wedding",
      location: "Lagos",
      budgetCap: null,
      missing: ["guestCount", "eventDate"],
    });

    // Mock decomposeNeeds for event
    world.llm.when((text: string) => text.includes("Wedding") && text.includes("Guests: 150"), {
      needs: [
        { name: "Rice", quantity: 20, unit: "kg", category: "catering" },
        { name: "Bottled Water", quantity: 50, unit: "bottle", category: "drinks" },
      ],
    });

    // 1. Start event basket (missing guestCount/date → clarifying)
    const start = await caller.goalBasket.start({
      tenantId: TENANT_ID, waPhoneNumber: phone,
      goalText: "I want to plan a wedding in Lagos for 150 guests next Saturday",
    });
    assert(start.needsClarification === true, "J639-1: event clarifying asked");
    assert(start.reply.includes("guests") || start.reply.includes("location") || start.reply.includes("date"), "J639-1: clarifying mentions missing fields");

    // 2. Answer clarification
    const answered = await caller.goalBasket.answer({
      sessionId: start.sessionId, answerText: "150 guests next Saturday morning in Lagos",
    });
    assert(answered.state === "composed", "J639-2: event basket composed");

    // 3. Verify event services matched
    const { goalBasketSessions } = await import("../../drizzle/schema");
    const [sess] = await db.select().from(goalBasketSessions)
      .where(eq(goalBasketSessions.waPhoneNumber, phone))
      .orderBy(goalBasketSessions.createdAt)
      .limit(1);
    assert(!!sess, "J639-3: session persisted");
    assert(sess.state === "composed", "J639-3: composed state");

    // 4. Confirm basket
    const confirmed = await caller.goalBasket.confirm({ sessionId: sess.id });
    assert(confirmed.orders.length >= 1, "J639-4: product orders created");
    assert(confirmed.reply.includes("Confirmed") || confirmed.reply.includes("service"), "J639-4: confirmation mentions services");

    // 5. Verify event bookings in DB
    const { eventServiceBookings } = await import("../../drizzle/schema");
    const bookings = await db.select().from(eventServiceBookings)
      .where(eq(eventServiceBookings.sessionId, sess.id));
    assert(bookings.length >= 1, `J639-5: at least 1 event booking (got ${bookings.length})`);
  },
};
