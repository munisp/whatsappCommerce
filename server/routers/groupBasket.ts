// === W70 gift-mealplan-group === Feature 6: Group/Co-op Basket
/**
 * Group Basket tRPC router: create/join/addItem/removeItem/payShare/confirm/cancel/get.
 */
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { protectedProcedure, internalProcedure, serviceOrUserProcedure, assertCallerTenant, router, assertTenantAccess } from "../_core/trpc";
import { getDb } from "../db";
import {
  createGroupBasket,
  joinGroupBasket,
  addGroupItem,
  removeGroupItem,
  calculateSplit,
  payShare,
  confirmGroupBasket,
  cancelGroupBasket,
  getGroupBasketState,
} from "../services/groupBasket";
import { groupBaskets } from "../../drizzle/schema";
import { eq } from "drizzle-orm";

async function assertGroupBasketAccess(
  user: { role: string; tenantId?: string | null; memberships?: readonly string[] | null },
  groupBasketId: string,
): Promise<void> {
  const db = await getDb();
  if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
  const [row] = await db
    .select({ tenantId: groupBaskets.tenantId, adminPhone: groupBaskets.adminPhone })
    .from(groupBaskets)
    .where(eq(groupBaskets.id, groupBasketId))
    .limit(1);
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Group basket not found" });
  assertTenantAccess(user, row.tenantId);
}

export const groupBasketRouter = router({
  create: serviceOrUserProcedure
    .input(
      z.object({
        tenantId: z.string().min(1),
        adminPhone: z.string().min(1),
        groupName: z.string().min(1),
        goalText: z.string().optional(),
        splitType: z.enum(["equal", "by_item"]).optional(),
        deadlineHours: z.number().int().min(1).optional(),
        memberPhones: z.array(z.string()).optional(),
        locale: z.string().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      assertCallerTenant(ctx, input.tenantId);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      return createGroupBasket(db, input);
    }),

  join: internalProcedure
    .input(z.object({ groupBasketId: z.string().uuid(), memberPhone: z.string().min(1), locale: z.string().optional() }))
    .mutation(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      return joinGroupBasket(db, input.groupBasketId, input.memberPhone, input.locale);
    }),

  addItem: protectedProcedure
    .input(
      z.object({
        groupBasketId: z.string().uuid(),
        productId: z.string().min(1),
        quantity: z.number().int().min(1),
        memberPhone: z.string().min(1),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      await assertGroupBasketAccess(ctx.user, input.groupBasketId);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      return addGroupItem(db, input);
    }),

  removeItem: protectedProcedure
    .input(
      z.object({
        groupBasketId: z.string().uuid(),
        productId: z.string().min(1),
        memberPhone: z.string().min(1),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      await assertGroupBasketAccess(ctx.user, input.groupBasketId);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      return removeGroupItem(db, input);
    }),

  payShare: internalProcedure
    .input(
      z.object({
        groupBasketId: z.string().uuid(),
        memberPhone: z.string().min(1),
        via: z.enum(["wallet", "paystack"]),
      }),
    )
    .mutation(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      return payShare(db, input);
    }),

  confirm: protectedProcedure
    .input(z.object({ groupBasketId: z.string().uuid() }))
    .mutation(async ({ input, ctx }) => {
      await assertGroupBasketAccess(ctx.user, input.groupBasketId);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      const mod: any = await import("../routers");
      const caller = mod.appRouter.createCaller(ctx);
      return confirmGroupBasket(db, input.groupBasketId, (orderInput: any) => caller.orderCrud.create(orderInput));
    }),

  cancel: protectedProcedure
    .input(z.object({ groupBasketId: z.string().uuid() }))
    .mutation(async ({ input, ctx }) => {
      await assertGroupBasketAccess(ctx.user, input.groupBasketId);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      return cancelGroupBasket(db, input.groupBasketId);
    }),

  get: protectedProcedure
    .input(z.object({ groupBasketId: z.string().uuid() }))
    .query(async ({ input, ctx }) => {
      await assertGroupBasketAccess(ctx.user, input.groupBasketId);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      return getGroupBasketState(db, input.groupBasketId);
    }),
});
