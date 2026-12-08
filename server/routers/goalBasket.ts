// === W68 goal-basket ===
/**
 * Goal-to-Basket tRPC router: start/answer/get/updateItem/toggleAddon/
 * toggleService/confirm/cancel.
 */
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { protectedProcedure, internalProcedure, router, assertTenantAccess } from "../_core/trpc";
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
import { goalBasketSessions } from "../../drizzle/schema";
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

export const goalBasketRouter = router({
  start: internalProcedure
    .input(
      z.object({
        tenantId: z.string().min(1),
        waPhoneNumber: z.string().min(1),
        goalText: z.string().min(1),
        locale: z.string().optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      const result = await startGoalBasket(db, input);
      return result;
    }),

  answer: internalProcedure
    .input(
      z.object({
        sessionId: z.string().uuid(),
        answerText: z.string().min(1),
        locale: z.string().optional(),
      }),
    )
    .mutation(async ({ input }) => {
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
        service: z.enum(["chef", "shopper", "delivery"]),
        locale: z.string().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      await assertGoalBasketAccess(ctx.user, input.sessionId);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      return toggleService(db, input.sessionId, input.service, input.locale);
    }),

  confirm: internalProcedure
    .input(
      z.object({
        sessionId: z.string().uuid(),
        locale: z.string().optional(),
      }),
    )
    .mutation(async ({ input, ctx }): Promise<{ reply: string; orders: Array<{ orderId: string; orderNumber?: string; merchantId: string }>; alreadyConfirmed?: boolean }> => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      const mod: any = await import("../routers");
      const caller = mod.appRouter.createCaller(ctx);
      return confirmBasket(db, {
        sessionId: input.sessionId,
        locale: input.locale,
        createOrder: (orderInput: any): Promise<any> => caller.orderCrud.create(orderInput),
      });
    }),

  cancel: internalProcedure
    .input(
      z.object({
        sessionId: z.string().uuid(),
        locale: z.string().optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      const reply = await cancelBasket(db, input.sessionId, input.locale);
      return { reply };
    }),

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
