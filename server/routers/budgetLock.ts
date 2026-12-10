// === W71 budget-lock ===
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { internalProcedure, serviceOrUserProcedure, assertCallerTenant, router, assertTenantAccess } from "../_core/trpc";
import { getDb } from "../db";
import {
  setBudgetLock,
  getBudgetLock,
  pauseBudgetLock,
  resumeBudgetLock,
  cancelBudgetLock,
  checkBudgetBeforeConfirm,
  suggestSubstitutions,
  rollupBudgetSpend,
} from "../services/budgetLock";

export const budgetLockRouter = router({
  set: serviceOrUserProcedure
    .input(
      z.object({
        tenantId: z.string().min(1),
        customerPhone: z.string().min(1),
        budgetCents: z.number().int().min(1),
        categoryScope: z.array(z.string()).optional(),
        period: z.enum(["weekly", "monthly"]).optional(),
        warningThreshold: z.number().int().min(1).max(100).optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      assertCallerTenant(ctx, input.tenantId);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      return setBudgetLock(db, input);
    }),

  get: serviceOrUserProcedure
    .input(
      z.object({
        tenantId: z.string().min(1),
        customerPhone: z.string().min(1),
        period: z.enum(["weekly", "monthly"]).optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      assertCallerTenant(ctx, input.tenantId);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      return getBudgetLock(db, input.tenantId, input.customerPhone, input.period);
    }),

  pause: serviceOrUserProcedure
    .input(
      z.object({
        tenantId: z.string().min(1),
        customerPhone: z.string().min(1),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      assertCallerTenant(ctx, input.tenantId);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      return pauseBudgetLock(db, input.tenantId, input.customerPhone);
    }),

  resume: serviceOrUserProcedure
    .input(
      z.object({
        tenantId: z.string().min(1),
        customerPhone: z.string().min(1),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      assertCallerTenant(ctx, input.tenantId);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      return resumeBudgetLock(db, input.tenantId, input.customerPhone);
    }),

  cancel: serviceOrUserProcedure
    .input(
      z.object({
        tenantId: z.string().min(1),
        customerPhone: z.string().min(1),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      assertCallerTenant(ctx, input.tenantId);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      return cancelBudgetLock(db, input.tenantId, input.customerPhone);
    }),

  check: serviceOrUserProcedure
    .input(
      z.object({
        tenantId: z.string().min(1),
        customerPhone: z.string().min(1),
        basketTotalCents: z.number().int().min(0),
      }),
    )
    .query(async ({ input, ctx }) => {
      assertCallerTenant(ctx, input.tenantId);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      return checkBudgetBeforeConfirm(db, input.tenantId, input.customerPhone, input.basketTotalCents);
    }),

  suggest: serviceOrUserProcedure
    .input(
      z.object({
        tenantId: z.string().min(1),
        matchedItems: z.array(
          z.object({
            productId: z.string(),
            productName: z.string(),
            unitPriceCents: z.number().int(),
            category: z.string().optional(),
            quantity: z.number().int(),
          }),
        ),
        targetReductionCents: z.number().int().min(1),
      }),
    )
    .query(async ({ input, ctx }) => {
      assertCallerTenant(ctx, input.tenantId);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      return suggestSubstitutions(db, input.tenantId, input.matchedItems, input.targetReductionCents);
    }),

  rollup: internalProcedure.mutation(async () => {
    const db = await getDb();
    if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
    return rollupBudgetSpend(db);
  }),
});
