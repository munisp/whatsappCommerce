// === W71 merchant-goal-mode ===
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { protectedProcedure, router, assertTenantAccess } from "../_core/trpc";
import { getDb } from "../db";
import {
  draftPromoCampaign,
  confirmPromoCampaign,
  pausePromoCampaign,
  cancelPromoCampaign,
  getPromoCampaign,
  listPromoCampaigns,
  runPromoNudgeSweep,
  expirePromoCampaigns,
} from "../services/merchantGoalMode";

export const merchantGoalRouter = router({
  draft: protectedProcedure
    .input(
      z.object({
        tenantId: z.string().min(1),
        productId: z.string().min(1),
        targetUnits: z.number().int().min(1),
        deadlineAt: z.string().datetime().optional(),
        discountBps: z.number().int().min(0).optional(),
        bundleProductId: z.string().optional(),
        bundleDiscountBps: z.number().int().min(0).optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      assertTenantAccess(ctx.user, input.tenantId);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      const merchantId = ctx.user.tenantId ?? input.tenantId;
      return draftPromoCampaign(db, {
        tenantId: input.tenantId,
        merchantId,
        productId: input.productId,
        targetUnits: input.targetUnits,
        deadlineAt: input.deadlineAt ? new Date(input.deadlineAt) : undefined,
        discountBps: input.discountBps,
        bundleProductId: input.bundleProductId,
        bundleDiscountBps: input.bundleDiscountBps,
      });
    }),

  confirm: protectedProcedure
    .input(z.object({ campaignId: z.string().uuid() }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      const campaign = await getPromoCampaign(db, input.campaignId);
      if (!campaign) throw new TRPCError({ code: "NOT_FOUND", message: "Campaign not found" });
      assertTenantAccess(ctx.user, campaign.tenantId);
      return confirmPromoCampaign(db, input.campaignId);
    }),

  pause: protectedProcedure
    .input(z.object({ campaignId: z.string().uuid() }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      const campaign = await getPromoCampaign(db, input.campaignId);
      if (!campaign) throw new TRPCError({ code: "NOT_FOUND", message: "Campaign not found" });
      assertTenantAccess(ctx.user, campaign.tenantId);
      return pausePromoCampaign(db, input.campaignId);
    }),

  cancel: protectedProcedure
    .input(z.object({ campaignId: z.string().uuid() }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      const campaign = await getPromoCampaign(db, input.campaignId);
      if (!campaign) throw new TRPCError({ code: "NOT_FOUND", message: "Campaign not found" });
      assertTenantAccess(ctx.user, campaign.tenantId);
      return cancelPromoCampaign(db, input.campaignId);
    }),

  get: protectedProcedure
    .input(z.object({ campaignId: z.string().uuid() }))
    .query(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      const campaign = await getPromoCampaign(db, input.campaignId);
      if (!campaign) throw new TRPCError({ code: "NOT_FOUND", message: "Campaign not found" });
      assertTenantAccess(ctx.user, campaign.tenantId);
      return campaign;
    }),

  list: protectedProcedure
    .input(
      z.object({
        tenantId: z.string().min(1),
        status: z.enum(["draft", "active", "paused", "completed", "expired"]).optional(),
        limit: z.number().int().min(1).max(100).optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      assertTenantAccess(ctx.user, input.tenantId);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      return listPromoCampaigns(db, input.tenantId, { status: input.status, limit: input.limit });
    }),

  runNudgeSweep: protectedProcedure.mutation(async () => {
    const db = await getDb();
    if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
    return runPromoNudgeSweep(db);
  }),

  expire: protectedProcedure.mutation(async () => {
    const db = await getDb();
    if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
    return expirePromoCampaigns(db);
  }),
});
