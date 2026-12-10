// === W68 goal-basket ===
/**
 * Goal-to-Basket tRPC router: start/answer/get/updateItem/toggleAddon/
 * toggleService/confirm/cancel.
 */
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { protectedProcedure, internalProcedure, serviceOrUserProcedure, assertCallerTenant, router, assertTenantAccess } from "../_core/trpc";
import { getDb } from "../db";
import {
  startGoalBasket,
  answerClarification,
  composeBasket,
  toggleService,
  confirmBasket,
  cancelBasket,
  getBasketState,
  updateItemQuantity,
  toggleAddon,
} from "../services/goalBasket";
import { startRestockBasket, composeRestockBasket, confirmRestockBasket } from "../services/restockGoalBasket";
import { findEventServices } from "../services/eventInABox";
import { goalBasketSessions, eventServiceListings, mealPlanSessions } from "../../drizzle/schema";
import { eq, and, desc } from "drizzle-orm";

async function assertGoalBasketAccess(
  user: { role: string; tenantId?: string | null; memberships?: readonly string[] | null },
  sessionId: string,
): Promise<void> {
  const db = await getDb();
  if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
  const [row] = await db
    .select({ tenantId: goalBasketSessions.tenantId })
    .from(goalBasketSessions)
    .where(eq(goalBasketSessions.id, sessionId))
    .limit(1);
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Session not found" });
  assertTenantAccess(user, row.tenantId);
}

async function assertMealPlanAccess(
  user: { role: string; tenantId?: string | null; memberships?: readonly string[] | null },
  planId: string,
): Promise<void> {
  const db = await getDb();
  if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
  const [row] = await db.select({ tenantId: mealPlanSessions.tenantId }).from(mealPlanSessions).where(eq(mealPlanSessions.id, planId)).limit(1);
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Meal plan not found" });
  assertTenantAccess(user, row.tenantId);
}

export const goalBasketRouter = router({
  start: serviceOrUserProcedure
    .input(
      z.object({
        tenantId: z.string().min(1),
        waPhoneNumber: z.string().min(1),
        goalText: z.string().min(1),
        locale: z.string().optional(),
        imageBase64: z.string().optional(),
        mimeType: z.enum(["image/jpeg", "image/png", "image/webp"]).optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      assertCallerTenant(ctx, input.tenantId);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      // A signed-in web user is not left waiting on a long photo read; WhatsApp (service) calls keep the old flow.
      const result = await startGoalBasket(db, { ...input, background: !ctx.serviceCall && !!input.imageBase64 });
      return result;
    }),

  answer: serviceOrUserProcedure
    .input(
      z.object({
        sessionId: z.string().uuid(),
        answerText: z.string().min(1),
        locale: z.string().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      if (!ctx.serviceCall) await assertGoalBasketAccess(ctx.user!, input.sessionId);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      return answerClarification(db, input);
    }),

  get: protectedProcedure
    .input(z.object({ sessionId: z.string().uuid() }))
    .query(async ({ input, ctx }) => {
      await assertGoalBasketAccess(ctx.user, input.sessionId);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      return getBasketState(db, input.sessionId);
    }),

  updateItem: protectedProcedure
    .input(
      z.object({
        sessionId: z.string().uuid(),
        productId: z.string().min(1),
        quantity: z.number().int().min(1),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      await assertGoalBasketAccess(ctx.user, input.sessionId);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      const ok = await updateItemQuantity(db, input.sessionId, input.productId, input.quantity);
      if (!ok) throw new TRPCError({ code: "NOT_FOUND", message: "Item not found in basket" });
      return { ok: true };
    }),

  toggleAddon: protectedProcedure
    .input(
      z.object({
        sessionId: z.string().uuid(),
        productId: z.string().min(1),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      await assertGoalBasketAccess(ctx.user, input.sessionId);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      const ok = await toggleAddon(db, input.sessionId, input.productId);
      if (!ok) throw new TRPCError({ code: "NOT_FOUND", message: "Addon not found" });
      return { ok: true };
    }),

  toggleService: protectedProcedure
    .input(
      z.object({
        sessionId: z.string().uuid(),
        service: z.enum(["chef", "shopper", "delivery", "setup", "cleanup"]),
        locale: z.string().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      await assertGoalBasketAccess(ctx.user, input.sessionId);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      return toggleService(db, input.sessionId, input.service, input.locale);
    }),

  confirm: serviceOrUserProcedure
    .input(
      z.object({
        sessionId: z.string().uuid(),
        locale: z.string().optional(),
      }),
    )
    .mutation(async ({ input, ctx }): Promise<{ reply: string; orders: Array<{ orderId: string; orderNumber?: string; merchantId: string }>; alreadyConfirmed?: boolean; poIds?: string[] }> => {
      if (!ctx.serviceCall) await assertGoalBasketAccess(ctx.user!, input.sessionId);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      // Check if this is a restock session
      const [row] = await db.select({ state: goalBasketSessions.state }).from(goalBasketSessions).where(eq(goalBasketSessions.id, input.sessionId)).limit(1);
      if (row?.state?.startsWith("restock_")) {
        const result = await confirmRestockBasket(db, { sessionId: input.sessionId, locale: input.locale });
        return { reply: result.reply, orders: [], poIds: result.poIds, alreadyConfirmed: result.alreadyConfirmed };
      }
      const mod: any = await import("../routers");
      const caller = mod.appRouter.createCaller(ctx);
      return confirmBasket(db, {
        sessionId: input.sessionId,
        locale: input.locale,
        createOrder: (orderInput: any): Promise<any> => caller.orderCrud.create(orderInput),
      });
    }),

  cancel: serviceOrUserProcedure
    .input(
      z.object({
        sessionId: z.string().uuid(),
        locale: z.string().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      if (!ctx.serviceCall) await assertGoalBasketAccess(ctx.user!, input.sessionId);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      const reply = await cancelBasket(db, input.sessionId, input.locale);
      return { reply };
    }),

  // === W69 event-restock-voice ===
  listEventServices: protectedProcedure
    .input(
      z.object({
        tenantId: z.string().min(1),
        serviceType: z.string().optional(),
        location: z.string().optional(),
        guestCount: z.number().int().min(1).optional(),
        limit: z.number().int().min(1).max(100).default(20),
      }),
    )
    .query(async ({ input, ctx }) => {
      assertTenantAccess(ctx.user, input.tenantId);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      const where = [eq(eventServiceListings.tenantId, input.tenantId), eq(eventServiceListings.status, "active")];
      if (input.serviceType) where.push(eq(eventServiceListings.serviceType, input.serviceType));
      const rows = await db.select().from(eventServiceListings).where(and(...where)).limit(input.limit);
      // Filter by location/guests in memory (JSONB @> is complex in drizzle)
      return rows.filter((r) => {
        if (input.guestCount != null) {
          if (r.minGuests != null && input.guestCount < r.minGuests) return false;
          if (r.maxGuests != null && input.guestCount > r.maxGuests) return false;
        }
        if (input.location) {
          const coverage = (r.locationCoverage ?? []) as string[];
          if (coverage.length > 0 && !coverage.some((c: string) => c.toLowerCase() === input.location!.toLowerCase())) return false;
        }
        return true;
      });
    }),

  startRestock: serviceOrUserProcedure
    .input(
      z.object({
        tenantId: z.string().min(1),
        waPhoneNumber: z.string().min(1),
        timing: z.string().optional(),
        useCredit: z.boolean().optional(),
        locale: z.string().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      assertCallerTenant(ctx, input.tenantId);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      const result = await startRestockBasket(db, input);
      // Auto-compose
      try {
        const composed = await composeRestockBasket(db, result.sessionId, input.locale);
        return { sessionId: result.sessionId, reply: composed.reply, items: composed.items, totalCents: composed.totalCents };
      } catch (e: any) {
        return { sessionId: result.sessionId, reply: result.reply, items: [], totalCents: 0 };
      }
    }),
  // === END W69 event-restock-voice ===

  // === W70 gift-mealplan-group ===
  startGift: serviceOrUserProcedure
    .input(
      z.object({
        tenantId: z.string().min(1),
        waPhoneNumber: z.string().min(1),
        goalText: z.string().min(1),
        locale: z.string().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      assertCallerTenant(ctx, input.tenantId);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      const { composeGiftBasket } = await import("../services/giftBuilder");
      const { startGoalBasket } = await import("../services/goalBasket");
      const startResult = await startGoalBasket(db, { ...input, parseOnly: true });
      // A gift needs no headcount or date, so a "how many guests?" clarification from the goal parser is skipped.
      if (startResult.sessionId) {
        const composed = await composeGiftBasket(db, startResult.sessionId, input.locale);
        return { sessionId: startResult.sessionId, reply: composed.reply, totalCents: composed.totalCents, overBudget: composed.overBudget };
      }
      return { sessionId: startResult.sessionId, reply: startResult.reply, totalCents: 0, overBudget: false };
    }),

  composeGift: serviceOrUserProcedure
    .input(z.object({ sessionId: z.string().uuid(), locale: z.string().optional() }))
    .mutation(async ({ input, ctx }) => {
      if (!ctx.serviceCall) await assertGoalBasketAccess(ctx.user!, input.sessionId);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      const { composeGiftBasket } = await import("../services/giftBuilder");
      return composeGiftBasket(db, input.sessionId, input.locale);
    }),

  setGiftCardMessage: serviceOrUserProcedure
    .input(z.object({ sessionId: z.string().uuid(), messageText: z.string().min(1).max(1000) }))
    .mutation(async ({ input, ctx }) => {
      if (!ctx.serviceCall) await assertGoalBasketAccess(ctx.user!, input.sessionId);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      const { createGiftCard } = await import("../services/giftBuilder");
      const [sess] = await db.select({ tenantId: goalBasketSessions.tenantId }).from(goalBasketSessions).where(eq(goalBasketSessions.id, input.sessionId)).limit(1);
      if (!sess) throw new TRPCError({ code: "NOT_FOUND", message: "Session not found" });
      const cardId = await createGiftCard(db, { tenantId: sess.tenantId, sessionId: input.sessionId, messageText: input.messageText });
      return { cardId };
    }),

  startMealPlan: serviceOrUserProcedure
    .input(
      z.object({
        tenantId: z.string().min(1),
        customerPhone: z.string().min(1),
        goalText: z.string().min(1),
        budgetCents: z.number().int().min(0).optional(),
        dayOfWeek: z.number().int().min(0).max(6).optional(),
        timeOfDay: z.string().optional(),
        locale: z.string().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      assertCallerTenant(ctx, input.tenantId);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      const { startMealPlan } = await import("../services/mealPlanSubscription");
      return startMealPlan(db, input);
    }),

  cancelMealPlan: serviceOrUserProcedure
    .input(z.object({ planId: z.string().uuid(), locale: z.string().optional() }))
    .mutation(async ({ input, ctx }) => {
      if (!ctx.serviceCall) await assertMealPlanAccess(ctx.user!, input.planId);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      const { cancelMealPlan } = await import("../services/mealPlanSubscription");
      return cancelMealPlan(db, input.planId, input.locale);
    }),
  // === END W70 gift-mealplan-group ===

  list: protectedProcedure
    .input(
      z.object({
        tenantId: z.string().min(1),
        waPhoneNumber: z.string().optional(),
        limit: z.number().int().min(1).max(100).default(20),
      }),
    )
    .query(async ({ input, ctx }) => {
      assertTenantAccess(ctx.user, input.tenantId);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      const rows = await db
        .select()
        .from(goalBasketSessions)
        .where(
          and(
            eq(goalBasketSessions.tenantId, input.tenantId),
            input.waPhoneNumber ? eq(goalBasketSessions.waPhoneNumber, input.waPhoneNumber) : undefined,
          ),
        )
        .orderBy(desc(goalBasketSessions.updatedAt))
        .limit(input.limit);
      return rows;
    }),
});
// === END W68 goal-basket ===
