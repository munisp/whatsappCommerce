// === W71 life-event-playbooks ===
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { protectedProcedure, internalProcedure, router, assertTenantAccess } from "../_core/trpc";
import { getDb } from "../db";
import {
  seedPlatformPlaybooks,
  loadPlaybook,
  startFromPlaybook,
  learnFromConfirmedBasket,
  listPlaybooks,
  getPlaybook,
} from "../services/lifeEventPlaybooks";
import { EVENT_TYPES } from "../services/lifeEventPlaybooks";

export const lifeEventPlaybookRouter = router({
  seed: internalProcedure.mutation(async () => {
    const db = await getDb();
    if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
    return seedPlatformPlaybooks(db);
  }),

  list: protectedProcedure
    .input(
      z.object({
        tenantId: z.string().min(1),
        eventType: z.enum(EVENT_TYPES as unknown as [string, ...string[]]).optional(),
        limit: z.number().int().min(1).max(100).optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      assertTenantAccess(ctx.user, input.tenantId);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      return listPlaybooks(db, input.tenantId, { eventType: input.eventType as any, limit: input.limit });
    }),

  get: protectedProcedure
    .input(z.object({ playbookId: z.string().uuid() }))
    .query(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      const playbook = await getPlaybook(db, input.playbookId);
      if (!playbook) throw new TRPCError({ code: "NOT_FOUND", message: "Playbook not found" });
      assertTenantAccess(ctx.user, playbook.tenantId ?? ctx.user.tenantId ?? "");
      return playbook;
    }),

  startFromPlaybook: internalProcedure
    .input(
      z.object({
        tenantId: z.string().min(1),
        waPhoneNumber: z.string().min(1),
        playbookId: z.string().uuid(),
        headcount: z.number().int().min(1).optional(),
        location: z.string().optional(),
        timing: z.string().optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      return startFromPlaybook(db, input);
    }),

  learnFromBasket: internalProcedure
    .input(z.object({ sessionId: z.string().uuid() }))
    .mutation(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      return learnFromConfirmedBasket(db, input.sessionId);
    }),
});
