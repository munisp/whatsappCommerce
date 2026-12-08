// === W69 event-restock-voice === Feature 1: Event-in-a-Box
/**
 * Event-in-a-Box service: playbook registry, event template packs,
 * service-provider matching, pricing, and booking creation.
 */
import { eq, and, sql } from "drizzle-orm";
import { getDb } from "../db";
import { eventServiceListings, eventServiceBookings, products } from "../../drizzle/schema";
import crypto from "crypto";

type Db = NonNullable<Awaited<ReturnType<typeof getDb>>>;

export interface EventServiceMatch {
  listingId: string;
  providerTenantId: string;
  serviceType: string;
  title: string;
  basePriceCents: number;
  perGuestPriceCents: number;
  totalPriceCents: number;
  currency: string;
}

/** Find active event-service listings matching the event criteria. */
export async function findEventServices(
  db: Db,
  tenantId: string,
  opts: {
    eventType: string;
    location: string;
    guestCount: number;
    serviceTypes?: string[];
  },
): Promise<EventServiceMatch[]> {
  const types = opts.serviceTypes?.length ? opts.serviceTypes : defaultServiceTypesForEvent(opts.eventType);
  const matches: EventServiceMatch[] = [];

  for (const serviceType of types) {
    const rows = await db
      .select()
      .from(eventServiceListings)
      .where(
        and(
          eq(eventServiceListings.tenantId, tenantId),
          eq(eventServiceListings.serviceType, serviceType),
          eq(eventServiceListings.status, "active"),
        ),
      )
      .limit(10);

    for (const r of rows) {
      const coverage = (r.locationCoverage ?? []) as string[];
      if (coverage.length > 0 && !coverage.some((c: string) => c.toLowerCase() === opts.location.toLowerCase())) {
        continue;
      }
      if (r.minGuests != null && opts.guestCount < r.minGuests) continue;
      if (r.maxGuests != null && opts.guestCount > r.maxGuests) continue;
      const total = priceEventService(r, opts.guestCount);
      matches.push({
        listingId: r.id,
        providerTenantId: r.providerTenantId,
        serviceType: r.serviceType,
        title: r.title,
        basePriceCents: Number(r.basePriceCents),
        perGuestPriceCents: Number(r.perGuestPriceCents),
        totalPriceCents: total,
        currency: r.currency,
      });
      break; // one match per service type
    }
  }
  return matches;
}

export function priceEventService(listing: { basePriceCents: number | bigint; perGuestPriceCents: number | bigint }, guestCount: number): number {
  return Number(listing.basePriceCents) + Number(listing.perGuestPriceCents) * guestCount;
}

/** Create pending event-service booking rows for a confirmed session. */
export async function createEventServiceBookings(
  db: Db,
  opts: {
    sessionId: string;
    tenantId: string;
    matchedServices: EventServiceMatch[];
    eventDate: Date;
    location: string;
    guestCount: number;
  },
): Promise<{ bookingId: string; listingId: string }[]> {
  const created: { bookingId: string; listingId: string }[] = [];
  for (const svc of opts.matchedServices) {
    const [row] = await db
      .insert(eventServiceBookings)
      .values({
        id: crypto.randomUUID(),
        tenantId: opts.tenantId,
        sessionId: opts.sessionId,
        listingId: svc.listingId,
        providerTenantId: svc.providerTenantId,
        eventDate: opts.eventDate,
        guestCount: opts.guestCount,
        location: opts.location,
        totalPriceCents: svc.totalPriceCents,
        currency: svc.currency,
        status: "pending_confirmation",
      })
      .returning();
    if (row) created.push({ bookingId: row.id, listingId: svc.listingId });
  }
  return created;
}

/** Default service-type bundle per event type. */
function defaultServiceTypesForEvent(eventType: string): string[] {
  const t = eventType.toLowerCase();
  if (t.includes("naming")) return ["venue", "catering", "drinks", "photography"];
  if (t.includes("wedding")) return ["venue", "catering", "drinks", "dj", "photography", "rentals"];
  if (t.includes("birthday")) return ["venue", "catering", "drinks", "dj", "photography"];
  if (t.includes("funeral")) return ["venue", "catering", "drinks", "generator", "rentals"];
  return ["venue", "catering", "drinks", "photography"];
}

/** Seed an event-service listing (for sim/tests). */
export async function seedEventServiceListing(
  db: Db,
  opts: {
    tenantId: string;
    providerTenantId: string;
    serviceType: string;
    title: string;
    basePriceCents: number;
    perGuestPriceCents: number;
    locationCoverage?: string[];
    minGuests?: number;
    maxGuests?: number;
  },
): Promise<string> {
  const [row] = await db
    .insert(eventServiceListings)
    .values({
      id: crypto.randomUUID(),
      tenantId: opts.tenantId,
      providerTenantId: opts.providerTenantId,
      serviceType: opts.serviceType,
      title: opts.title,
      basePriceCents: opts.basePriceCents,
      perGuestPriceCents: opts.perGuestPriceCents,
      locationCoverage: opts.locationCoverage ?? [],
      minGuests: opts.minGuests,
      maxGuests: opts.maxGuests,
    })
    .returning();
  return row.id;
}
// === END W69 event-restock-voice ===
