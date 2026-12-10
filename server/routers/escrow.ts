import { z } from "zod";
import { eq, and, desc, sql, inArray, gte, lte } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { protectedProcedure, adminProcedure, router, assertTenantAccess, assertMoneyAccess, moneyProcedure } from "../_core/trpc";
// === W34 otel-core === money-rail RED metrics (fail-open recorders).
import { recordEscrowSettlement, recordPayoutLatency } from "../_core/telemetry";
import { getDb } from "../db";
import { ENV } from "../_core/env";
import {
  escrowTransactions, escrowConfig, escrowDisputes, rmaRequests,
  merchantWallets, walletTransactions,
  orders, customers, users, logisticsShipments, paymentIntents, paymentTransactions,
  type EscrowTransaction, type EscrowConfig,
} from "../../drizzle/schema";
import { escrowTimelineAttachments } from "../../drizzle/schema";
import { storagePut } from "../storage";
import { splitEscrowAmounts } from "../../shared/escrowAmounts";
import { ledgerBridgeRequest, LedgerBridgeError, reverseCommittedTransfer } from "../services/ledgerBridge";
import { emitNotification, NOTIFICATION_TEMPLATES } from "./notifications";
import { notifyOwner } from "../_core/notification";
import { writeAuditLog } from "./audit";
import { raiseEscrowDispute } from "../services/disputes";

// ─── Helper: get or seed escrow config ───────────────────────────────────────
async function getEscrowConfig(db: Awaited<ReturnType<typeof getDb>>) {
  if (!db) throw new Error("DB unavailable");
  const [cfg] = await db.select().from(escrowConfig).where(eq(escrowConfig.id, 1));
  if (!cfg) {
    await db.insert(escrowConfig).values({
      id: 1,
      custodyMode: "pssp",
      platformFeeRate: "0.03125",
      buyerConfirmWindowHours: 24,
      disputeWindowHours: 48,
      autoConfirmEnabled: true,
      floatYieldRate: "0.08",
      updatedAt: new Date(),
    }).onConflictDoNothing();
    const [seeded] = await db.select().from(escrowConfig).where(eq(escrowConfig.id, 1));
    return seeded!;
  }
  return cfg;
}

// ─── DB / transaction handle types ───────────────────────────────────────────
type Db = NonNullable<Awaited<ReturnType<typeof getDb>>>;
// Both the pool-level drizzle instance and a transaction handle expose these.
type DbOrTx = Pick<Db, "select" | "insert" | "update" | "delete" | "execute">;

// ─── Authorization helpers ───────────────────────────────────────────────────
type SessionUser = { id: number; role: string; email: string | null; phone: string | null; tenantId: string | null };

/**
 * Verify the caller is the buyer of the escrow's order (or an admin).
 *
 * W30 (V2#14): a self-asserted string match is no longer sufficient. The
 * caller must present EITHER:
 *   1. a buyer capability token (signed, escrow-bound — minted server-side
 *      for the order's verified buyer channel), OR
 *   2. a session whose identity is VERIFIED: phone match requires the
 *      user's phone to be phoneVerified (OTP-verified); email match
 *      requires an IdP-backed login method (never the unverified
 *      ENABLE_LOCAL_AUTH "local" path).
 */
async function assertBuyerOrAdmin(
  db: DbOrTx,
  user: SessionUser,
  escrow: EscrowTransaction,
  opts: { buyerToken?: string | null } = {},
) {
  if (user.role === "admin") return;

  // Path 1: escrow-bound buyer capability token.
  if (opts.buyerToken) {
    const { verifyCapabilityToken } = await import("../services/capabilityTokens");
    if (verifyCapabilityToken(opts.buyerToken, "buyer_confirm", escrow.id)) return;
    throw new TRPCError({ code: "FORBIDDEN", message: "Invalid or expired buyer confirmation token" });
  }

  const [order] = await db.select().from(orders).where(eq(orders.id, escrow.orderId));
  const [customer] = order
    ? await db.select().from(customers).where(eq(customers.id, order.customerId))
    : [undefined];

  // Load the caller's verification state — the session JWT's email/phone
  // claims are self-asserted at login and don't prove channel ownership.
  const [userRow] = await db
    .select({ phoneVerified: users.phoneVerified, loginMethod: users.loginMethod })
    .from(users)
    .where(eq(users.id, user.id))
    .limit(1)
    .catch(() => [] as { phoneVerified: boolean; loginMethod: string | null }[]);

  const digits = (p?: string | null) => (p ?? "").replace(/\D/g, "");
  // Phone match only counts when the phone was OTP-verified.
  const phoneMatch =
    userRow?.phoneVerified === true &&
    !!digits(user.phone) &&
    digits(user.phone) === digits(customer?.whatsappPhone);
  // Email match only counts for IdP-verified logins — the local dev bypass
  // (ENABLE_LOCAL_AUTH) asserts any email without verification.
  const idpBacked = !!userRow?.loginMethod && userRow.loginMethod !== "local";
  const userEmail = user.email?.trim().toLowerCase();
  const custEmail = customer?.email?.trim().toLowerCase();
  const emailMatch = idpBacked && !!userEmail && !!custEmail && userEmail === custEmail;

  if (!emailMatch && !phoneMatch) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Only the verified buyer of this order (or an admin) can confirm receipt",
    });
  }
}

/** Internal control-flow signal: a same-reference withdrawal already exists. */
class WalletWithdrawalDuplicateError extends Error {
  constructor() { super("wallet_withdrawal_duplicate_reference"); }
}

/** SQLSTATE 23505 on wallet_tx_wallet_ref_uniq (0053). */
function isWalletRefUniqueViolation(err: unknown): boolean {
  const e = err as { code?: string; constraint?: string; message?: string };
  if (e?.code !== "23505") return false;
  const hay = `${e.constraint ?? ""} ${e.message ?? ""}`;
  return hay.includes("wallet_tx_wallet_ref_uniq");
}

// ─── Helper: get or create merchant wallet ────────────────────────────────────
async function getOrCreateWallet(db: DbOrTx, tenantId: string, custodyMode: "pssp" | "psp" = "pssp") {
  const [existing] = await db.select().from(merchantWallets).where(eq(merchantWallets.tenantId, tenantId));
  if (existing) return existing;
  const id = crypto.randomUUID();
  await db.insert(merchantWallets).values({
    id, tenantId, currency: "NGN",
    availableBalance: "0", escrowBalance: "0",
    totalEarned: "0", totalWithdrawn: "0",
    custodyMode, isActive: true,
    createdAt: new Date(), updatedAt: new Date(),
  }).onConflictDoNothing();
  const [created] = await db.select().from(merchantWallets).where(eq(merchantWallets.tenantId, tenantId));
  return created!;
}

// ─── Platform fee wallet (deterministic) ─────────────────────────────────────
// Platform fees collected at settlement are credited here so fee revenue is
// tracked as real money instead of vanishing from the ledger.
export const PLATFORM_FEE_WALLET_ID = "platform-fee-wallet";
const PLATFORM_FEE_TENANT_ID = "platform-fees";

async function getOrCreatePlatformFeeWallet(db: DbOrTx) {
  const [existing] = await db.select().from(merchantWallets).where(eq(merchantWallets.id, PLATFORM_FEE_WALLET_ID));
  if (existing) return existing;
  await db.insert(merchantWallets).values({
    id: PLATFORM_FEE_WALLET_ID,
    tenantId: PLATFORM_FEE_TENANT_ID,
    currency: "NGN",
    availableBalance: "0", escrowBalance: "0",
    totalEarned: "0", totalWithdrawn: "0",
    custodyMode: "psp", isActive: true,
    createdAt: new Date(), updatedAt: new Date(),
  }).onConflictDoNothing();
  const [created] = await db.select().from(merchantWallets).where(eq(merchantWallets.id, PLATFORM_FEE_WALLET_ID));
  return created!;
}

// ─── Helper: record wallet transaction (double-entry, transactional) ──────────
type WalletTxType = "escrow_credit" | "escrow_release" | "escrow_refund" | "float_income" | "withdrawal" | "fee_deduction";

/** Lock a wallet row inside an open transaction and return its balances. */
async function lockWalletRow(tx: DbOrTx, walletId: string): Promise<{ availableBalance: number; currency: string }> {
  const res = await tx.execute(sql`SELECT available_balance, currency FROM merchant_wallets WHERE id = ${walletId} FOR UPDATE`);
  const row = (res as unknown as Record<string, unknown>[])[0];
  if (!row) throw new Error("Wallet not found");
  return { availableBalance: parseFloat(String(row.available_balance)), currency: String(row.currency ?? "NGN") };
}

/**
 * Record a wallet ledger entry + balance update. MUST be called inside an open
 * DB transaction — the wallet row is locked with SELECT ... FOR UPDATE so
 * concurrent writers serialize and balances can never go wrong under load.
 */
async function recordWalletTxInTx(
  tx: DbOrTx,
  walletId: string,
  tenantId: string,
  type: WalletTxType,
  amount: number,
  opts: { orderId?: string; escrowTxId?: string; description?: string; reference?: string; metadata?: Record<string, unknown>; currency?: string },
): Promise<string | null> {
  const wallet = await lockWalletRow(tx, walletId);
  // Found live 2026-09-26 (user: "everything should be naira"): mirrors the same guard added to
  // paymentConfirm.ts's inline wallet-credit path. `amount` for escrow_credit comes from the ORDER's
  // payment (createHold's `input.currency`, caller-supplied below) — this tenant has real leftover
  // non-NGN orders from the earlier currency bug. Wallets are single-currency by design
  // (getOrCreateWallet always creates "NGN"), so crediting a mismatched-currency amount would silently
  // corrupt the balance under a wrong label. Refuse rather than fabricate a conversion; the caller's
  // escrow_transactions row already recorded its own correct currency separately.
  if (type === "escrow_credit" && opts.currency && opts.currency !== wallet.currency) {
    console.error(`[escrow] REFUSING wallet credit (tenant ${tenantId}, wallet ${walletId}): payment currency ${opts.currency} does not match wallet currency ${wallet.currency} — escrow hold recorded correctly, but the wallet ledger was NOT touched. Needs manual reconciliation.`);
    return null;
  }
  const before = wallet.availableBalance;
  // escrow_credit moves funds INTO escrowBalance; escrow_refund / fee_deduction
  // move funds OUT of escrowBalance (back to buyer / to the platform). Only
  // escrow_release, float_income and withdrawal touch availableBalance.
  const after = type === "escrow_release" || type === "float_income"
    ? before + amount
    : type === "withdrawal"
    ? before - amount
    : before;

  const txId = crypto.randomUUID();
  await tx.insert(walletTransactions).values({
    id: txId, walletId, tenantId, type,
    amount: amount.toFixed(2),
    balanceBefore: before.toFixed(2),
    balanceAfter: after.toFixed(2),
    currency: wallet.currency,
    orderId: opts.orderId,
    escrowTxId: opts.escrowTxId,
    description: opts.description,
    reference: opts.reference,
    metadata: opts.metadata,
    createdAt: new Date(),
  });

  if (type === "escrow_credit") {
    await tx.update(merchantWallets).set({
      escrowBalance: sql`${merchantWallets.escrowBalance} + ${amount.toFixed(2)}`,
      updatedAt: new Date(),
    }).where(eq(merchantWallets.id, walletId));
  } else if (type === "escrow_release") {
    await tx.update(merchantWallets).set({
      escrowBalance: sql`GREATEST(${merchantWallets.escrowBalance} - ${amount.toFixed(2)}, 0)`,
      availableBalance: sql`${merchantWallets.availableBalance} + ${amount.toFixed(2)}`,
      totalEarned: sql`${merchantWallets.totalEarned} + ${amount.toFixed(2)}`,
      updatedAt: new Date(),
    }).where(eq(merchantWallets.id, walletId));
  } else if (type === "escrow_refund") {
    await tx.update(merchantWallets).set({
      escrowBalance: sql`GREATEST(${merchantWallets.escrowBalance} - ${amount.toFixed(2)}, 0)`,
      updatedAt: new Date(),
    }).where(eq(merchantWallets.id, walletId));
  } else if (type === "float_income") {
    await tx.update(merchantWallets).set({
      availableBalance: sql`${merchantWallets.availableBalance} + ${amount.toFixed(2)}`,
      totalEarned: sql`${merchantWallets.totalEarned} + ${amount.toFixed(2)}`,
      updatedAt: new Date(),
    }).where(eq(merchantWallets.id, walletId));
  } else if (type === "fee_deduction") {
    // The fee portion moves OUT of the merchant's escrow balance (the merchant
    // was only ever credited the net amount to availableBalance, so it must NOT
    // be debited again) and is credited to the deterministic platform fee
    // wallet so platform revenue is tracked as real money.
    await tx.update(merchantWallets).set({
      escrowBalance: sql`GREATEST(${merchantWallets.escrowBalance} - ${amount.toFixed(2)}, 0)`,
      updatedAt: new Date(),
    }).where(eq(merchantWallets.id, walletId));

    const platform = await getOrCreatePlatformFeeWallet(tx);
    const pWallet = await lockWalletRow(tx, platform.id);
    await tx.insert(walletTransactions).values({
      id: crypto.randomUUID(),
      walletId: platform.id,
      tenantId: PLATFORM_FEE_TENANT_ID,
      // wallet_tx_type enum has no "fee_credit" value (no schema change
      // allowed); the credit is labelled via description + metadata.
      type: "float_income",
      amount: amount.toFixed(2),
      balanceBefore: pWallet.availableBalance.toFixed(2),
      balanceAfter: (pWallet.availableBalance + amount).toFixed(2),
      currency: pWallet.currency,
      orderId: opts.orderId,
      escrowTxId: opts.escrowTxId,
      description: `Platform fee collected${opts.description ? ` — ${opts.description}` : ""}`,
      reference: opts.reference,
      metadata: { ...opts.metadata, source: "platform_fee" },
      createdAt: new Date(),
    });
    await tx.update(merchantWallets).set({
      availableBalance: sql`${merchantWallets.availableBalance} + ${amount.toFixed(2)}`,
      totalEarned: sql`${merchantWallets.totalEarned} + ${amount.toFixed(2)}`,
      updatedAt: new Date(),
    }).where(eq(merchantWallets.id, platform.id));
  }
  // NOTE: "withdrawal" is handled by requestWithdrawal with an atomic
  // conditional debit — it never goes through this helper.
  return txId;
}

/**
 * Standalone ledger write: wraps the read + insert + balance update in a single
 * SQL transaction so concurrent calls serialize on the wallet row lock.
 */
async function recordWalletTx(
  db: Db,
  walletId: string,
  tenantId: string,
  type: WalletTxType,
  amount: number,
  opts: { orderId?: string; escrowTxId?: string; description?: string; reference?: string; metadata?: Record<string, unknown>; currency?: string },
) {
  return db.transaction(async (tx) => recordWalletTxInTx(tx, walletId, tenantId, type, amount, opts));
}

// ─── Atomic escrow release helper ─────────────────────────────────────────────
/**
 * Atomically transition an escrow to settled (PSP) or release_instructed (PSSP)
 * via a single guarded UPDATE ... WHERE id AND state IN (<allowed>). The wallet
 * is credited ONLY when exactly one row transitioned, inside the same DB
 * transaction — concurrent double-release is impossible.
 */
export async function settleEscrowAtomic(
  db: Db,
  escrowId: string,
  opts: { autoConfirmed: boolean; allowedFromStates: string[]; descriptionPrefix?: string },
): Promise<{ transitioned: boolean; newState?: "settled" | "release_instructed"; escrow?: EscrowTransaction; rmaPaused?: boolean }> {
  // === W41 rma-fx (Coder C): pause release while an RMA is open ===
  // A buyer with a pending/approved/received return must not lose their
  // refund window to an escrow release (manual OR SLA-scan auto-confirm).
  // The release is PAUSED (transitioned:false, rmaPaused:true) — the escrow
  // stays in its current state and can settle once the RMA closes.
  {
    const [esc] = await db.select({ orderId: escrowTransactions.orderId, tenantId: escrowTransactions.tenantId })
      .from(escrowTransactions).where(eq(escrowTransactions.id, escrowId)).limit(1)
      .catch(() => [] as any[]);
    if (esc) {
      const { hasOpenRma } = await import("../services/rma");
      if (await hasOpenRma(db, esc.tenantId, esc.orderId).catch(() => false)) {
        return { transitioned: false, rmaPaused: true };
      }
    }
  }
  const cfg = await getEscrowConfig(db);
  const now = new Date();
  // Ledger pending-transfer ids committed (captured) inside the transaction.
  // If the PG transaction rolls back AFTER a capture, the ledger commit
  // survives — these ids must be reversed by compensateEscrowSettlementFailure.
  const capturedPendingIds: string[] = [];
  try {
  const txResult = await db.transaction(async (tx) => {
    const targetState = (cfg.custodyMode === "psp" ? "settled" : "release_instructed") as "settled" | "release_instructed";
    const transitioned = await tx.update(escrowTransactions).set({
      state: targetState,
      buyerConfirmedAt: opts.autoConfirmed ? null : now,
      autoConfirmed: opts.autoConfirmed,
      ...(targetState === "settled"
        ? { settledAt: now }
        : {
            releaseInstructedAt: now,
            bankRef: `ESCROW-REL-${escrowId.slice(0, 8).toUpperCase()}-${Date.now()}`,
          }),
      updatedAt: now,
    }).where(and(
      eq(escrowTransactions.id, escrowId),
      inArray(escrowTransactions.state, opts.allowedFromStates as ("payment_received" | "escrow_held" | "delivery_confirmed" | "release_instructed" | "settled" | "dispute_raised" | "dispute_resolved" | "refunded" | "expired")[]),
    )).returning();

    if (transitioned.length !== 1) {
      // No row matched the state guard — someone else already transitioned it.
      return { transitioned: false };
    }
    const escrow = transitioned[0];

    if (cfg.custodyMode === "psp") {
      // ── Ledger capture (BEFORE wallet credit) ────────────────────────────
      // Commit the escrow-hold reservation made at payment time so the
      // settlement is reflected in the double-entry ledger. A 400 means the
      // reservation was already committed (e.g. by payment.confirm) — capture
      // is then a no-op, NOT an error. A 5xx/unreachable bridge throws here:
      // the PG transaction rolls back (escrow stays in its pre-settlement
      // state) and nothing was captured, so no compensation is needed. If a
      // LATER step (wallet credit) throws, the capture survives the PG
      // rollback — the caller compensates via compensateEscrowSettlementFailure.
      const [originIntent] = await tx.select({ ledgerPendingId: paymentIntents.ledgerPendingId })
        .from(paymentIntents)
        .where(and(
          eq(paymentIntents.orderId, escrow.orderId),
          eq(paymentIntents.tenantId, escrow.tenantId),
          eq(paymentIntents.status, "completed"),
        ))
        .orderBy(desc(paymentIntents.completedAt))
        .limit(1);
      if (originIntent?.ledgerPendingId) {
        try {
          await ledgerBridgeRequest("/ledger/commit", "POST", { pending_id: originIntent.ledgerPendingId });
        } catch (err: any) {
          if (!(err instanceof LedgerBridgeError && err.status === 400)) throw err;
          // Already committed elsewhere — capture already effective.
        }
        capturedPendingIds.push(originIntent.ledgerPendingId);
      }

      const wallet = await getOrCreateWallet(tx, escrow.tenantId, "psp");
      // F5 — remainder-aware release: after a PARTIAL refund the escrow still
      // holds only (amount − alreadyRefunded). Releasing the full stored
      // netMerchantAmount would pay out more than remains held. Refunds are
      // taken out of the merchant's net first (integer cents), so:
      //   release = max(0, net − alreadyRefunded), and release ≤ held remainder.
      const meta = (escrow.metadata ?? {}) as Record<string, unknown>;
      const alreadyRefundedCents = Math.round((parseFloat(String(meta.refundedAmount ?? "0")) || 0) * 100);
      const netCents = Math.round(parseFloat(escrow.netMerchantAmount) * 100);
      const feeCents = Math.round(parseFloat(escrow.platformFee) * 100);
      const grossCents = Math.round(parseFloat(escrow.amount) * 100);
      const heldRemainderCents = Math.max(0, grossCents - alreadyRefundedCents);
      // Fee is only collected to the extent funds actually remain held.
      const fee = Math.min(feeCents, heldRemainderCents) / 100;
      const netAmount = Math.min(Math.max(0, netCents - alreadyRefundedCents), Math.max(0, heldRemainderCents - Math.min(feeCents, heldRemainderCents))) / 100;
      // Skip a zero-amount ledger row when the refund consumed the entire net.
      const releaseTxId = netAmount > 0
        ? await recordWalletTxInTx(tx, wallet.id, escrow.tenantId, "escrow_release", netAmount, {
            orderId: escrow.orderId, escrowTxId: escrow.id,
            description: `${opts.descriptionPrefix ?? "Settlement"} for order ${escrow.orderId}${alreadyRefundedCents > 0 ? ` (net of ₦${(alreadyRefundedCents / 100).toFixed(2)} already refunded)` : ""}`,
          })
        : null;
      if (fee > 0) {
        await recordWalletTxInTx(tx, wallet.id, escrow.tenantId, "fee_deduction", fee, {
          orderId: escrow.orderId, escrowTxId: escrow.id,
          description: `Platform fee for order ${escrow.orderId}`,
        });
      }
      const [final] = await tx.update(escrowTransactions).set({ ...(releaseTxId ? { merchantWalletTxId: releaseTxId } : {}), updatedAt: new Date() })
        .where(eq(escrowTransactions.id, escrow.id))
        .returning();
      return { transitioned: true, newState: targetState, escrow: final ?? escrow };
    }
    return { transitioned: true, newState: targetState, escrow };
  });
  // === W34 otel-core === escrow_settlements_total{outcome} (fail-open recorder).
  recordEscrowSettlement(txResult.transitioned ? "success" : "skipped");
  // === W56 credit ===
  // Post-commit credit-score recompute seam (settlement event): additive,
  // non-blocking, dynamic import — recomputeAfterPaymentEvent never throws
  // and never touches the committed settlement (receipts pattern).
  if (txResult.transitioned) {
    void (async () => {
      try {
        const settled = txResult.escrow;
        if (!settled?.orderId) return;
        const { orders } = await import("../../drizzle/schema");
        const [ord] = await db
          .select({ customerId: orders.customerId })
          .from(orders)
          .where(eq(orders.id, settled.orderId))
          .limit(1)
          .catch(() => [] as any[]);
        const { recomputeAfterPaymentEvent } = await import("../services/creditScoring");
        await recomputeAfterPaymentEvent(db as any, {
          tenantId: settled.tenantId,
          buyerSubjectId: ord?.customerId ?? null,
          merchantId: settled.tenantId,
          kind: "settlement",
        });
      } catch { /* fail-open telemetry only */ }
    })();
  }
  // === END W56 credit ===
  return txResult;
  } catch (err) {
    recordEscrowSettlement("error"); // === W34 otel-core ===
    // The PG transaction rolled back — but any ledger capture committed
    // BEFORE the failure survives the rollback. Surface the captured ids so
    // the caller can compensate (reverse) them.
    if (capturedPendingIds.length > 0) {
      throw new EscrowSettlementError(escrowId, capturedPendingIds, err);
    }
    throw err;
  }
}

/** Thrown when escrow settlement fails AFTER a ledger capture — the PG
 * transaction rolled back but the ledger commit survived and must be reversed. */
export class EscrowSettlementError extends Error {
  escrowId: string;
  capturedPendingIds: string[];
  originalError: unknown;
  constructor(escrowId: string, capturedPendingIds: string[], cause: unknown) {
    super(`escrow settlement failed after ledger capture: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "EscrowSettlementError";
    this.escrowId = escrowId;
    this.capturedPendingIds = capturedPendingIds;
    this.originalError = cause;
  }
}

// ─── Saga compensation: reverse orphaned ledger captures ─────────────────────
/**
 * Compensate a failed escrow settlement: the wallet credit threw AFTER the
 * ledger capture, the PG transaction rolled back (escrow not settled), but
 * the committed ledger transfer survives. For each captured pending transfer:
 *   1. POST /ledger/reverse (idempotent — the bridge dedupes on
 *      reverse:{pending_id}, so retries and duplicate compensations are safe);
 *   2. mark the escrow not-settled (guarded — never unsettles a genuinely
 *      settled/released row) and stamp the failure in metadata;
 *   3. flag any UNCONFIRMED reversal (bridge unreachable/5xx) in metadata for
 *      the recon worker to pick up.
 * Wired into escrow.buyerConfirm and the bulk release path.
 */
export async function compensateEscrowSettlementFailure(
  db: Db,
  opts: { escrowId: string; pendingIds: string[]; reason: string },
): Promise<{ reversedPendingIds: string[]; unconfirmedPendingIds: string[]; escrowFlagged: boolean }> {
  const reversedPendingIds: string[] = [];
  const unconfirmedPendingIds: string[] = [];

  for (const pendingId of opts.pendingIds) {
    try {
      await reverseCommittedTransfer(pendingId, `escrow-settlement-failure:${opts.escrowId}`);
      reversedPendingIds.push(pendingId);
    } catch (err: any) {
      // 5xx / unreachable — the reversal could not be confirmed. Flag for recon.
      unconfirmedPendingIds.push(pendingId);
      console.error(`[escrow-compensation] UNCONFIRMED reversal for pending_id=${pendingId} (escrow ${opts.escrowId}) — recon required:`, err?.message ?? err);
    }
  }

  // Mark the escrow not-settled + stamp the compensation outcome. The guard
  // (state NOT IN settled/release_instructed) preserves the PG rollback: if
  // the row somehow IS settled, we do NOT unsettle it — we escalate instead.
  const now = new Date();
  const settlementFailure = {
    reason: opts.reason,
    at: now.toISOString(),
    reversedPendingIds,
    unconfirmedReversalPendingIds: unconfirmedPendingIds,
    reconRequired: unconfirmedPendingIds.length > 0,
  };
  const flagged = await db.update(escrowTransactions).set({
    metadata: sql`COALESCE(${escrowTransactions.metadata}, '{}'::jsonb) || ${JSON.stringify({ settlementFailure })}::jsonb`,
    updatedAt: now,
  }).where(and(
    eq(escrowTransactions.id, opts.escrowId),
    sql`${escrowTransactions.state} NOT IN ('settled', 'release_instructed')`,
  )).returning({ id: escrowTransactions.id });

  if (flagged.length === 0) {
    console.error(`[escrow-compensation] CRITICAL: escrow ${opts.escrowId} is settled/release_instructed despite a settlement failure — manual recon required. reversed=[${reversedPendingIds}] unconfirmed=[${unconfirmedPendingIds}]`);
  }

  return { reversedPendingIds, unconfirmedPendingIds, escrowFlagged: flagged.length > 0 };
}

// ─── Atomic escrow refund helper (full + partial) ─────────────────────────────
/**
 * Refund an escrow (fully or partially) with the row locked for the whole
 * read-check-write. Partial refunds keep the escrow in its current state and
 * accumulate metadata.refundedAmount; only a full refund flips state to
 * "refunded". Never refunds more than the remaining (not-yet-refunded) amount
 * and never touches settled / refunded / release_instructed escrows.
 */
export async function refundEscrowAtomic(
  db: Db,
  escrowId: string,
  opts: { reason: string; refundAmount?: number },
): Promise<{ success: boolean; fullRefund: boolean; refundedAmount: number; totalRefunded: number; remaining: number; escrow?: EscrowTransaction; error?: string }> {
  const fail = (error: string, remaining = 0, totalRefunded = 0) =>
    ({ success: false, fullRefund: false, refundedAmount: 0, totalRefunded, remaining, error });
  const cfg = await getEscrowConfig(db);
  return db.transaction(async (tx) => {
    // Lock the escrow row for the whole read-check-write.
    const locked = await tx.execute(sql`SELECT id FROM escrow_transactions WHERE id = ${escrowId} FOR UPDATE`);
    if ((locked as unknown as unknown[]).length === 0) return fail("Escrow not found");
    const [escrow] = await tx.select().from(escrowTransactions).where(eq(escrowTransactions.id, escrowId));
    if (!escrow) return fail("Escrow not found");

    // Defense in depth: never refund a settled / already-refunded / released escrow.
    if (["settled", "refunded", "release_instructed", "expired"].includes(escrow.state)) {
      return fail(`Cannot refund from state: ${escrow.state}`);
    }

    const total = parseFloat(escrow.amount);
    const priorMeta = (escrow.metadata ?? {}) as Record<string, unknown>;
    const alreadyRefunded = parseFloat(String(priorMeta.refundedAmount ?? "0")) || 0;
    const remaining = Math.round((total - alreadyRefunded) * 100) / 100;
    if (remaining <= 0) return fail("Escrow has already been fully refunded", 0, alreadyRefunded);

    const refundAmt = opts.refundAmount ?? remaining;
    if (!(refundAmt > 0)) return fail("Refund amount must be positive", remaining, alreadyRefunded);
    if (refundAmt > remaining + 0.004) {
      return fail(`Refund amount ${refundAmt.toFixed(2)} exceeds remaining escrow balance ${remaining.toFixed(2)}`, remaining, alreadyRefunded);
    }

    const totalRefunded = Math.round((alreadyRefunded + refundAmt) * 100) / 100;
    const fullRefund = totalRefunded >= total - 0.004;
    const newRemaining = fullRefund ? 0 : Math.round((total - totalRefunded) * 100) / 100;
    const now = new Date();

    // Guarded state update FIRST: full refund → "refunded"; partial refund keeps
    // the current state and only accumulates metadata.refundedAmount. If the
    // guard fails we return before any wallet write (nothing to roll back).
    const transitioned = await tx.update(escrowTransactions).set({
      state: fullRefund ? "refunded" : escrow.state,
      refundedAt: fullRefund ? now : escrow.refundedAt,
      metadata: { ...priorMeta, refundedAmount: totalRefunded.toFixed(2) },
      updatedAt: now,
    }).where(and(
      eq(escrowTransactions.id, escrowId),
      sql`${escrowTransactions.state} NOT IN ('settled', 'refunded', 'release_instructed', 'expired')`,
    )).returning();

    if (transitioned.length !== 1) {
      return fail("Escrow state changed concurrently; refund aborted", remaining, alreadyRefunded);
    }

    // Wallet refund only after exactly one row transitioned.
    if (cfg.custodyMode === "psp") {
      const wallet = await getOrCreateWallet(tx, escrow.tenantId, "psp");
      await recordWalletTxInTx(tx, wallet.id, escrow.tenantId, "escrow_refund", refundAmt, {
        orderId: escrow.orderId, escrowTxId: escrow.id,
        description: `${fullRefund ? "Refund" : "Partial refund"}: ${opts.reason}`,
      });
    }
    return { success: true, fullRefund, refundedAmount: refundAmt, totalRefunded, remaining: newRemaining, escrow: transitioned[0] };
  });
}

// ─── Wallet top-up credit (provider-confirmed) ────────────────────────────────
/**
 * Credit a merchant wallet for a COMPLETED wallet_topup payment intent.
 * Idempotent: the credit is claimed atomically by stamping
 * metadata.creditedAt in a conditional UPDATE — a second call (webhook retry,
 * reconciliation run) is a no-op.
 */
export async function creditWalletTopUp(db: Db, paymentIntentId: string): Promise<{ credited: boolean; reason?: string }> {
  return db.transaction(async (tx) => {
    const claimed = await tx.execute(sql`
      UPDATE payment_intents
      SET metadata = jsonb_set(COALESCE(metadata, '{}'::jsonb), '{creditedAt}', to_jsonb(now()::text), true),
          "updatedAt" = now()
      WHERE id = ${paymentIntentId}
        AND status = 'completed'
        AND metadata->>'type' = 'wallet_topup'
        AND metadata->>'walletId' IS NOT NULL
        AND metadata->>'creditedAt' IS NULL
      RETURNING id, "tenantId", amount, metadata
    `);
    const intent = (claimed as unknown as Record<string, unknown>[])[0];
    if (!intent) return { credited: false, reason: "Not a completed, uncredited wallet top-up" };

    const metadata = (intent.metadata ?? {}) as Record<string, unknown>;
    const walletId = String(metadata.walletId);
    const tenantId = String(intent.tenantId);
    const amount = parseFloat(String(intent.amount));
    if (!(amount > 0)) return { credited: false, reason: "Invalid top-up amount" };

    // wallet_tx_type enum has no "topup_credit" value (no schema change
    // allowed); the credit is labelled via description + metadata.source.
    await recordWalletTxInTx(tx, walletId, tenantId, "float_income", amount, {
      description: `Wallet top-up confirmed (payment intent ${String(intent.id).slice(0, 8)}…)`,
      reference: `TOPUP-CREDIT-${String(intent.id).slice(0, 12)}`,
      metadata: { source: "wallet_topup", paymentIntentId: String(intent.id) },
    });
    return { credited: true };
  });
}

/**
 * Finalizes a wallet withdrawal from a Paystack transfer webhook event.
 * requestWithdrawal already debited the balance and initiated the transfer
 * synchronously — this only ever does one of two things:
 *   - transfer.success  → mark the wallet_transactions row "completed" (no
 *     balance change, the money already left at debit time).
 *   - transfer.failed / transfer.reversed → credit the balance back
 *     (compensating credit) and mark the row "failed".
 * Both branches are claim-first (guarded on metadata.status not already being
 * a terminal state), so a replayed webhook can never double-credit or
 * downgrade an already-completed transfer.
 */
export async function finalizeWalletWithdrawal(
  db: Db,
  opts: { reference: string; event: "transfer.success" | "transfer.failed" | "transfer.reversed"; reason: string | null },
): Promise<{ ok: boolean; action: string }> {
  const [row] = await db.select().from(walletTransactions)
    .where(and(eq(walletTransactions.reference, opts.reference), eq(walletTransactions.type, "withdrawal")))
    .limit(1);
  if (!row) return { ok: false, action: "not-found" };
  const metadata = (row.metadata ?? {}) as Record<string, unknown>;
  const currentStatus = String(metadata.status ?? "");
  if (currentStatus === "completed" || currentStatus === "failed") {
    // F7 reconciliation: a webhook that CONTRADICTS the recorded terminal
    // state means money and ledger disagree — e.g. the row was refunded
    // ("failed") but Paystack now reports transfer.success (the payout
    // actually landed). Never silently swallow that: flag the row for manual
    // reconciliation and surface the conflict.
    const contradicts =
      (currentStatus === "failed" && opts.event === "transfer.success") ||
      (currentStatus === "completed" && opts.event !== "transfer.success");
    if (contradicts) {
      await db.execute(sql`
        UPDATE wallet_transactions
        SET metadata = jsonb_set(COALESCE(metadata, '{}'::jsonb), '{needsReconciliation}', 'true'::jsonb)
                        || ${JSON.stringify({ reconciliationReason: `webhook ${opts.event} contradicts recorded status ${currentStatus}`, conflictingEvent: opts.event, conflictingReason: opts.reason })}::jsonb
        WHERE id = ${row.id}
      `);
      console.error(`[withdrawal-reconciliation] CONFLICT on ref ${opts.reference}: recorded status "${currentStatus}" but received "${opts.event}" — flagged needsReconciliation`);
      return { ok: false, action: "conflict-flagged" };
    }
    return { ok: true, action: "already-terminal" };
  }
  // "uncertain" rows (initiate timed out and verification was inconclusive)
  // fall through and are finalized by this webhook normally.

  if (opts.event === "transfer.success") {
    const claimed = await db.execute(sql`
      UPDATE wallet_transactions
      SET metadata = jsonb_set(COALESCE(metadata, '{}'::jsonb), '{status}', '"completed"'::jsonb),
          description = 'Withdrawal completed'
      WHERE id = ${row.id} AND metadata->>'status' NOT IN ('completed', 'failed')
      RETURNING id
    `);
    // === W34 otel-core === payout_latency histogram (initiation → terminal).
    if ((claimed as unknown[]).length > 0) {
      recordPayoutLatency("completed", Date.now() - new Date(row.createdAt as unknown as string).getTime());
    }
    return { ok: (claimed as unknown[]).length > 0, action: "completed" };
  }

  // failed / reversed → compensating credit, claimed atomically first so a
  // replay of the same webhook (or a race with another finalize call) can
  // never credit the balance back twice for one withdrawal.
  const claimed = await db.execute(sql`
    UPDATE wallet_transactions
    SET metadata = jsonb_set(COALESCE(metadata, '{}'::jsonb), '{status}', '"failed"'::jsonb)
                    || ${JSON.stringify({ failureReason: opts.reason ?? opts.event })}::jsonb,
        description = 'Withdrawal failed — refunded'
    WHERE id = ${row.id} AND metadata->>'status' NOT IN ('completed', 'failed')
    RETURNING id
  `);
  if ((claimed as unknown[]).length === 0) return { ok: true, action: "already-terminal" };

  await db.execute(sql`
    UPDATE merchant_wallets
    SET available_balance = available_balance + ${row.amount}::numeric,
        total_withdrawn = total_withdrawn - ${row.amount}::numeric,
        updated_at = now()
    WHERE id = ${row.walletId}
  `);
  // === W34 otel-core === payout_latency histogram (initiation → terminal).
  recordPayoutLatency("failed", Date.now() - new Date(row.createdAt as unknown as string).getTime());
  return { ok: true, action: "refunded" };
}

// === W45 orders-p0 (PLT-13): call-time SSRF gate for the PSSP bank client ===
// Every outbound call to the configured bank API MUST resolve its base URL
// through this helper (never read escrowConfig.bankApiBaseUrl raw): the
// stored value is re-validated against ssrfGuard at CALL time so a config
// row written before this guard existed — or tampered with out-of-band —
// cannot redirect money instructions to internal endpoints. Throws on
// unsafe/unset URLs (fail-closed).
export async function assertSafeBankApiBaseUrl(raw: string | null | undefined): Promise<URL> {
  if (!raw) throw new Error("bankApiBaseUrl is not configured");
  const { assertSafeOutboundUrl } = await import("../services/ssrfGuard");
  return assertSafeOutboundUrl(raw, "bankApiBaseUrl");
}
// === END W45 orders-p0 ===

// ─── Escrow Router ────────────────────────────────────────────────────────────
export const escrowRouter = router({

  // Get platform escrow config
  getConfig: protectedProcedure.query(async () => {
    const db = await getDb();
    return getEscrowConfig(db);
  }),

  // Update escrow config (admin only)
  setConfig: adminProcedure
    .input(z.object({
      custodyMode: z.enum(["pssp", "psp"]).optional(),
      bankPartnerName: z.string().optional(),
      bankPartnerCode: z.string().optional(),
      // === W45 orders-p0 (PLT-13): bankApiBaseUrl was accepted with ZERO
      // validation — an admin (or a compromised admin session) could point
      // the PSSP bank client at an internal/metadata endpoint (SSRF). Now:
      // a syntactically valid URL at the schema layer + ssrfGuard at write
      // time; call time re-validates via assertSafeBankApiBaseUrl (below). ===
      bankApiBaseUrl: z.string().url().optional(),
      // === END W45 orders-p0 ===
      bankEscrowAccountNumber: z.string().optional(),
      shipbubbleApiKey: z.string().optional(),
      shipbubbleWebhookSecret: z.string().optional(),
      platformFeeRate: z.string().optional(),
      buyerConfirmWindowHours: z.number().optional(),
      disputeWindowHours: z.number().optional(),
      autoConfirmEnabled: z.boolean().optional(),
      floatYieldRate: z.string().optional(),
      minScanConfidence: z.string().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new Error("DB unavailable");
      // === W45 orders-p0 (PLT-13): write-time SSRF gate + audit trail ===
      if (input.bankApiBaseUrl !== undefined) {
        const { assertSafeOutboundUrl } = await import("../services/ssrfGuard");
        try {
          assertSafeOutboundUrl(input.bankApiBaseUrl, "bankApiBaseUrl");
        } catch (e: any) {
          await writeAuditLog({
            actorId: String(ctx.user?.id ?? "unknown"),
            actorRole: ctx.user?.role,
            action: "escrow.setConfig.bankApiBaseUrl.rejected",
            entityType: "escrow_config",
            entityId: "1",
            summary: `Rejected unsafe bankApiBaseUrl: ${e?.message ?? "ssrfGuard refusal"}`,
            after: { bankApiBaseUrl: input.bankApiBaseUrl },
          }).catch(() => {});
          throw e;
        }
        await writeAuditLog({
          actorId: String(ctx.user?.id ?? "unknown"),
          actorRole: ctx.user?.role,
          action: "escrow.setConfig.bankApiBaseUrl",
          entityType: "escrow_config",
          entityId: "1",
          summary: "Escrow bankApiBaseUrl updated (SSRF-validated)",
          after: { bankApiBaseUrl: input.bankApiBaseUrl },
        }).catch((e) => console.error("[escrow.setConfig] audit log failed:", e));
      }
      // === END W45 orders-p0 ===
      await db.update(escrowConfig).set({
        ...input,
        updatedAt: new Date(),
      }).where(eq(escrowConfig.id, 1));
      return getEscrowConfig(db);
    }),

  // Create escrow hold when payment is confirmed.
  // A hold can ONLY be created against a verified completed payment for the
  // order, and the hold amount is derived server-side from that payment — never
  // from the client — so escrow balances can never be minted out of thin air.
  createHold: protectedProcedure
    .input(z.object({
      orderId: z.string(),
      tenantId: z.string(),
      customerId: z.string().optional(),
      // Optional sanity bound; the actual hold amount always comes from the
      // verified payment, not from this value.
      amount: z.number().positive().optional(),
      currency: z.string().default("NGN"),
      idempotencyKey: z.string().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new Error("DB unavailable");
      // Only the tenant that owns the order (or an admin) may create a hold.
      assertTenantAccess(ctx.user, input.tenantId);
      // W30 (V2#1): KYB is a hard precondition for money surfaces — an
      // unverified tenant must never take escrowed funds. Fail-closed.
      const { requireApprovedKyb } = await import("../services/kycGate");
      await requireApprovedKyb(input.tenantId, db);
      const cfg = await getEscrowConfig(db);

      // Idempotency: one hold per order, always — even when the caller
      // supplies no key. The deterministic fallback "escrow-hold:<orderId>"
      // means a retry of the same hold (double-click, network retry,
      // payment-confirm replay) reuses the SAME key, so the unique index on
      // idempotency_key makes the second insert a replay instead of a
      // duplicate hold.
      const idempotencyKey = input.idempotencyKey ?? `escrow-hold:${input.orderId}`;
      {
        const [existing] = await db.select().from(escrowTransactions)
          .where(eq(escrowTransactions.idempotencyKey, idempotencyKey));
        if (existing) return existing;
      }

      // Require a verified completed payment for this order.
      const [completedIntent] = await db.select().from(paymentIntents)
        .where(and(
          eq(paymentIntents.orderId, input.orderId),
          eq(paymentIntents.tenantId, input.tenantId),
          eq(paymentIntents.status, "completed"),
        ))
        .orderBy(desc(paymentIntents.completedAt))
        .limit(1);
      const [completedTx] = completedIntent ? [undefined] : await db.select().from(paymentTransactions)
        .where(and(
          eq(paymentTransactions.orderId, input.orderId),
          eq(paymentTransactions.tenantId, input.tenantId),
          inArray(paymentTransactions.status, ["completed", "success"]),
        ))
        .orderBy(desc(paymentTransactions.paidAt))
        .limit(1);

      const verifiedPayment = completedIntent ?? completedTx;
      if (!verifiedPayment) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: `No completed payment found for order ${input.orderId} — an escrow hold cannot be created before payment is confirmed`,
        });
      }
      // Server-side amount derivation: the hold amount IS the verified payment
      // amount. A client-supplied amount may only act as a sanity bound.
      const holdAmount = parseFloat(verifiedPayment.amount);
      if (!(holdAmount > 0)) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Completed payment has an invalid amount" });
      }
      if (input.amount != null && holdAmount < input.amount - 0.004) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: `Requested hold ₦${input.amount.toFixed(2)} exceeds the verified payment amount ₦${holdAmount.toFixed(2)}`,
        });
      }

      // Integer minor-units split (shared/escrowAmounts): guarantees
      // platformFee + netMerchantAmount == amount for every hold — the old
      // float split (fee = amount * rate, net = amount - fee, each toFixed(2))
      // violated that invariant for ~2% of amounts.
      const split = splitEscrowAmounts(holdAmount, cfg.platformFeeRate);
      const buyerDeadline = new Date(Date.now() + cfg.buyerConfirmWindowHours * 3600 * 1000);

      const id = crypto.randomUUID();
      try {
        await db.insert(escrowTransactions).values({
          id,
          orderId: input.orderId,
          tenantId: input.tenantId,
          customerId: input.customerId,
          amount: split.gross,
          platformFee: split.fee,
          netMerchantAmount: split.net,
          currency: input.currency,
          custodyMode: cfg.custodyMode,
          state: "escrow_held",
          buyerConfirmDeadline: buyerDeadline,
          idempotencyKey,
          createdAt: new Date(),
          updatedAt: new Date(),
        });
      } catch (err: any) {
        // 23505 on idempotency_key: a concurrent same-order hold won the race
        // between our existence check and the insert. Replay it — never a
        // second hold for the same order.
        if (err?.code === "23505" || String(err?.message ?? "").includes("idempotency")) {
          const [existing] = await db.select().from(escrowTransactions)
            .where(eq(escrowTransactions.idempotencyKey, idempotencyKey));
          if (existing) return existing;
        }
        throw err;
      }

      // PSP mode: credit merchant escrow wallet
      if (cfg.custodyMode === "psp") {
        const wallet = await getOrCreateWallet(db, input.tenantId, "psp");
        const txId = await recordWalletTx(db, wallet.id, input.tenantId, "escrow_credit", holdAmount, {
          orderId: input.orderId, escrowTxId: id,
          description: `Escrow hold for order ${input.orderId}`,
          currency: input.currency,
        });
        // txId is null when recordWalletTxInTx refused a currency-mismatched credit (see its own
        // comment) — the escrow hold above already recorded its own correct currency either way, so
        // only link buyerWalletTxId when a wallet transaction actually happened.
        if (txId) {
          await db.update(escrowTransactions).set({ buyerWalletTxId: txId, updatedAt: new Date() })
            .where(eq(escrowTransactions.id, id));
        }
      }

      // Update order status to processing
      await db.update(orders).set({ status: "processing", updatedAt: new Date() })
        .where(eq(orders.id, input.orderId));

      const [created] = await db.select().from(escrowTransactions).where(eq(escrowTransactions.id, id));
      // Fire-and-forget: notify merchant of escrow hold
      emitNotification({
        id: crypto.randomUUID(), tenantId: input.tenantId, type: "escrow_held",
        title: "Payment Held in Escrow",
        body: `₦${holdAmount.toLocaleString()} for order ${input.orderId} is now held in escrow pending delivery.`,
        metadata: { orderId: input.orderId, amount: holdAmount },
        read: false, readAt: null, createdAt: new Date(),
      }).catch(() => {});
      return created!;
    }),

  // Confirm delivery and trigger buyer confirmation window
  confirmDelivery: protectedProcedure
    .input(z.object({
      escrowId: z.string(),
      shipmentId: z.string().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new Error("DB unavailable");
      const cfg = await getEscrowConfig(db);
      const [escrow] = await db.select().from(escrowTransactions)
        .where(eq(escrowTransactions.id, input.escrowId));
      if (!escrow) throw new Error("Escrow transaction not found");
      // Only the merchant that owns this escrow (their tenant) or an admin may
      // mark delivery confirmed — previously any authenticated user could
      // transition ANY tenant's escrow.
      // W30 hotfix (F7 residual): delivery confirmation starts the escrow
      // release clock — money-moving, so an ANALYST membership is not enough
      // (owner|operator or admin; assertTenantAccess was role-agnostic).
      // Buyer-facing delivery surfaces (logistics PIN / medusa order bridge)
      // never call this tRPC path — this is the merchant back-office op.
      await assertMoneyAccess(ctx.user, escrow.tenantId);
      if (!["escrow_held"].includes(escrow.state)) throw new Error(`Cannot confirm delivery in state: ${escrow.state}`);

      const deadline = new Date(Date.now() + cfg.buyerConfirmWindowHours * 3600 * 1000);
      await db.update(escrowTransactions).set({
        state: "delivery_confirmed",
        deliveryConfirmedAt: new Date(),
        shipmentId: input.shipmentId,
        buyerConfirmDeadline: deadline,
        updatedAt: new Date(),
      }).where(eq(escrowTransactions.id, input.escrowId));

      // Update order status to delivered
      await db.update(orders).set({ status: "delivered", updatedAt: new Date() })
        .where(eq(orders.id, escrow.orderId));

      const [updated] = await db.select().from(escrowTransactions).where(eq(escrowTransactions.id, input.escrowId));
      // Fire-and-forget: notify merchant of delivery confirmation
      emitNotification({
        id: crypto.randomUUID(), tenantId: escrow.tenantId, type: "delivery_confirmed",
        title: "Delivery Confirmed",
        body: `Order ${escrow.orderId} has been marked as delivered. Escrow release is in progress.`,
        metadata: { orderId: escrow.orderId, escrowId: input.escrowId },
        read: false, readAt: null, createdAt: new Date(),
      }).catch(() => {});
      return updated!;
    }),

  // Buyer confirms receipt → release to merchant.
  // Authorization: the caller must be the order's buyer (matched via the
  // order's customer record) or an admin. The state transition is a single
  // guarded UPDATE — the wallet is credited only when exactly one row
  // transitioned, inside the same DB transaction (no double-release).
  buyerConfirm: protectedProcedure
    .input(z.object({
      escrowId: z.string(),
      autoConfirmed: z.boolean().default(false),
      // W30 (V2#14): optional escrow-bound buyer capability token — the
      // verified-buyer alternative to a session identity match.
      buyerToken: z.string().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new Error("DB unavailable");
      const [escrow] = await db.select().from(escrowTransactions)
        .where(eq(escrowTransactions.id, input.escrowId));
      if (!escrow) throw new TRPCError({ code: "NOT_FOUND", message: "Escrow not found" });

      // Only the buyer of this order (or an admin) can release the funds.
      await assertBuyerOrAdmin(db, ctx.user, escrow, { buyerToken: input.buyerToken ?? null });
      // Only admins/system processes may mark a confirmation as automatic —
      // a merchant must never be able to self-release with autoConfirmed.
      const autoConfirmed = ctx.user.role === "admin" ? input.autoConfirmed : false;

      const result = await settleEscrowAtomic(db, input.escrowId, {
        autoConfirmed,
        // Buyer confirmation is only valid AFTER delivery has been confirmed —
        // releasing straight from escrow_held bypasses the delivery checkpoint.
        allowedFromStates: ["delivery_confirmed"],
      }).catch(async (settleErr) => {
        // Saga compensation: if the wallet credit threw AFTER the ledger
        // capture, reverse the orphaned commit (idempotent), keep the escrow
        // not-settled (PG rollback) and flag unconfirmed reversals for recon.
        if (settleErr instanceof EscrowSettlementError) {
          await compensateEscrowSettlementFailure(db, {
            escrowId: input.escrowId,
            pendingIds: settleErr.capturedPendingIds,
            reason: settleErr.message,
          }).catch((compErr) => console.error("[escrow.buyerConfirm] compensation failed:", compErr));
        }
        throw settleErr;
      });
      if (!result.transitioned || !result.escrow) {
        // W41: an open return pauses the release instead of erroring blind.
        if (result.rmaPaused) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "Release paused: a return request (RMA) is open for this order — resolve it first.",
          });
        }
        throw new TRPCError({
          code: "CONFLICT",
          message: `Cannot confirm in state: ${escrow.state} (delivery must be confirmed first, and the escrow must not already be released/settled)`,
        });
      }

      await db.update(orders).set({ status: "delivered", paymentStatus: "completed", updatedAt: new Date() })
        .where(eq(orders.id, escrow.orderId));

      await writeAuditLog({
        actorId: String(ctx.user.id),
        actorRole: ctx.user.role,
        action: "escrow.release",
        entityType: "escrow_transaction",
        entityId: input.escrowId,
        tenantId: escrow.tenantId,
        summary: `Escrow ${input.escrowId} released (${escrow.state} → ${result.newState}); net merchant ₦${escrow.netMerchantAmount}`,
        before: { state: escrow.state },
        after: { state: result.newState, netMerchantAmount: escrow.netMerchantAmount, autoConfirmed },
      });

      // Fire-and-forget: notify merchant of settlement
      emitNotification({
        id: crypto.randomUUID(), tenantId: escrow.tenantId, type: "escrow_settled",
        title: result.newState === "settled" ? "Funds Released to Your Wallet" : "Release Instruction Sent",
        body: result.newState === "settled"
          ? `₦${parseFloat(escrow.netMerchantAmount).toLocaleString()} from order ${escrow.orderId} released to your wallet.`
          : `Release instruction sent to bank for ₦${parseFloat(escrow.netMerchantAmount).toLocaleString()} from order ${escrow.orderId}.`,
        metadata: { orderId: escrow.orderId, escrowId: input.escrowId, netAmount: escrow.netMerchantAmount },
        read: false, readAt: null, createdAt: new Date(),
      }).catch(() => {});
      return result.escrow;
    }),

  // Bank confirms settlement (PSSP mode callback) — admin/system only
  bankSettlementConfirmed: adminProcedure
    .input(z.object({ escrowId: z.string(), bankRef: z.string() }))
    .mutation(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new Error("DB unavailable");
      const transitioned = await db.update(escrowTransactions).set({
        state: "settled",
        bankSettlementConfirmedAt: new Date(),
        settledAt: new Date(),
        bankRef: input.bankRef,
        updatedAt: new Date(),
      }).where(and(
        eq(escrowTransactions.id, input.escrowId),
        eq(escrowTransactions.state, "release_instructed"),
      )).returning();
      if (transitioned.length !== 1) {
        const [current] = await db.select().from(escrowTransactions).where(eq(escrowTransactions.id, input.escrowId));
        throw new TRPCError({
          code: current ? "CONFLICT" : "NOT_FOUND",
          message: current
            ? `Cannot confirm bank settlement in state: ${current.state}`
            : "Escrow not found",
        });
      }
      return transitioned[0];
    }),

  // Initiate refund (dispute resolved in buyer's favour or manual refund).
  // Admin only. Atomic: the escrow row is locked for the whole read-check-write
  // and the wallet refund happens in the same transaction as the state change.
  // Partial refunds keep the escrow in its current state and accumulate
  // metadata.refundedAmount — the escrow only flips to "refunded" when the
  // full amount has been returned. Never refunds more than the remainder.
  initiateRefund: adminProcedure
    .input(z.object({
      escrowId: z.string(),
      reason: z.string(),
      refundAmount: z.number().positive().optional(), // partial refund support
    }))
    .mutation(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new Error("DB unavailable");

      const result = await refundEscrowAtomic(db, input.escrowId, {
        reason: input.reason,
        refundAmount: input.refundAmount,
      });
      if (!result.success || !result.escrow) {
        const [current] = await db.select().from(escrowTransactions).where(eq(escrowTransactions.id, input.escrowId));
        throw new TRPCError({
          code: current ? "CONFLICT" : "NOT_FOUND",
          message: result.error ?? "Refund failed",
        });
      }
      const escrow = result.escrow;

      // Only a full refund closes the order out.
      if (result.fullRefund) {
        await db.update(orders).set({ status: "refunded", paymentStatus: "refunded", updatedAt: new Date() })
          .where(eq(orders.id, escrow.orderId));
      }

      // Fire-and-forget: notify merchant of refund
      emitNotification({
        id: crypto.randomUUID(), tenantId: escrow.tenantId, type: "escrow_refunded",
        title: result.fullRefund ? "Escrow Refunded to Buyer" : "Partial Refund Issued",
        body: result.fullRefund
          ? `Order ${escrow.orderId} refunded. ₦${result.refundedAmount.toLocaleString()} returned to buyer. Reason: ${input.reason}.`
          : `Order ${escrow.orderId} partially refunded: ₦${result.refundedAmount.toLocaleString()} returned to buyer (₦${result.remaining.toLocaleString()} remains in escrow). Reason: ${input.reason}.`,
        metadata: { orderId: escrow.orderId, escrowId: input.escrowId, amount: result.refundedAmount, totalRefunded: result.totalRefunded, remaining: result.remaining },
        read: false, readAt: null, createdAt: new Date(),
      }).catch(() => {});
      return escrow;
    }),

  // Get escrow by order
  getByOrder: protectedProcedure
    .input(z.object({ orderId: z.string() }))
    .query(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) return null;
      const [escrow] = await db.select().from(escrowTransactions)
        .where(eq(escrowTransactions.orderId, input.orderId))
        .orderBy(desc(escrowTransactions.createdAt));
      if (!escrow) return null;
      // Tenant isolation: merchants may only read their own tenant's escrows.
      assertTenantAccess(ctx.user, escrow.tenantId);
      return escrow;
    }),

  // List escrow transactions. Admins may list any tenant (or all); non-admin
  // callers are always restricted to their OWN tenant.
  listAll: protectedProcedure
    .input(z.object({
      tenantId: z.string().optional(),
      state: z.string().optional(),
      limit: z.number().default(50),
      offset: z.number().default(0),
    }))
    .query(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) return { items: [], total: 0 };
      // Tenant isolation: a non-admin can never list another tenant's escrows
      // (previously the tenantId filter was optional for any authenticated
      // caller — a cross-tenant read leak).
      let tenantId = input.tenantId;
      if (ctx.user.role !== "admin") {
        if (!ctx.user.tenantId) {
          throw new TRPCError({ code: "FORBIDDEN", message: "No tenant associated with this account" });
        }
        if (tenantId && tenantId !== ctx.user.tenantId) {
          throw new TRPCError({ code: "FORBIDDEN", message: "You can only list your own tenant's escrows" });
        }
        tenantId = ctx.user.tenantId;
      }
      const conditions = [];
      if (tenantId) conditions.push(eq(escrowTransactions.tenantId, tenantId));
      if (input.state) conditions.push(eq(escrowTransactions.state, input.state as any));
      const items = await db.select().from(escrowTransactions)
        .where(conditions.length ? and(...conditions) : undefined)
        .orderBy(desc(escrowTransactions.createdAt))
        .limit(input.limit)
        .offset(input.offset);
      const [{ count }] = await db.select({ count: sql<number>`count(*)::int` })
        .from(escrowTransactions)
        .where(conditions.length ? and(...conditions) : undefined);
      return { items, total: count };
    }),

  // Platform-level stats (aggregates across ALL tenants — admin only)
  getStats: adminProcedure.query(async () => {
    const db = await getDb();
    if (!db) return null;
    const cfg = await getEscrowConfig(db);
    const rows = await db.select({
      state: escrowTransactions.state,
      count: sql<number>`count(*)::int`,
      totalAmount: sql<string>`coalesce(sum(amount::numeric), 0)::text`,
      totalFees: sql<string>`coalesce(sum(platform_fee::numeric), 0)::text`,
    }).from(escrowTransactions).groupBy(escrowTransactions.state);

    type RowType = { state: string; count: number; totalAmount: string; totalFees: string };
    const byState = Object.fromEntries((rows as RowType[]).map((r) => [r.state, { count: r.count, amount: r.totalAmount, fees: r.totalFees }]));
    const totalHeld = rows
      .filter((r) => ["escrow_held", "delivery_confirmed", "release_instructed"].includes(r.state))
      .reduce((s: number, r: typeof rows[0]) => s + parseFloat(r.totalAmount), 0);
    const totalSettled = rows
      .filter((r: typeof rows[0]) => (r.state as string) === "settled")
      .reduce((s: number, r: typeof rows[0]) => s + parseFloat(r.totalAmount), 0);
    const totalFees = rows.reduce((s: number, r: typeof rows[0]) => s + parseFloat(r.totalFees), 0);
    const openDisputes = await db.select({ count: sql<number>`count(*)::int` })
      .from(escrowDisputes).where(inArray(escrowDisputes.status, ["open", "under_review"]));

      return {
        custodyMode: cfg.custodyMode,
        byState,
        totalHeld,
        totalSettled,
        totalFees,
        openDisputes: openDisputes[0]?.count ?? 0,
        platformFeeRate: cfg.platformFeeRate,
      };
    }),

  /** Get ordered timeline of all events for a single escrow transaction */
  getTimeline: protectedProcedure
    .input(z.object({ escrowId: z.string() }))
    .query(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) return [];

      const [escrow] = await db.select().from(escrowTransactions)
        .where(eq(escrowTransactions.id, input.escrowId));
      if (!escrow) return [];
      // Tenant isolation: timeline leaks order/dispute/shipment detail.
      assertTenantAccess(ctx.user, escrow.tenantId);

      const [shipment] = await db.select().from(logisticsShipments)
        .where(eq(logisticsShipments.escrowTxId, input.escrowId));

      const disputes = await db.select().from(escrowDisputes)
        .where(eq(escrowDisputes.escrowTxId, input.escrowId));

      type TimelineEvent = {
        id: string;
        timestamp: Date;
        type: "escrow_state" | "logistics" | "dispute";
        state?: string;
        title: string;
        description: string;
        icon: string;
        variant: "default" | "success" | "warning" | "error" | "info";
      };

      const events: TimelineEvent[] = [];

      // Escrow state events
      events.push({ id: `${input.escrowId}-created`, timestamp: escrow.createdAt, type: "escrow_state", state: "payment_received", title: "Payment Received", description: `₦${Number(escrow.amount).toLocaleString()} received from buyer. Escrow process initiated.`, icon: "circle-dollar-sign", variant: "info" });

      if (escrow.bankHoldConfirmedAt || !["payment_received"].includes(escrow.state)) {
        events.push({ id: `${input.escrowId}-held`, timestamp: escrow.bankHoldConfirmedAt ?? escrow.updatedAt, type: "escrow_state", state: "escrow_held", title: "Funds Held in Escrow", description: escrow.custodyMode === "psp" ? `₦${Number(escrow.amount).toLocaleString()} held in platform wallet. Awaiting delivery.` : `₦${Number(escrow.amount).toLocaleString()} held at bank partner (${escrow.bankRef ?? "pending ref"}). Awaiting delivery.`, icon: "lock", variant: "default" });
      }

      if (escrow.deliveryConfirmedAt) {
        events.push({ id: `${input.escrowId}-delivery`, timestamp: escrow.deliveryConfirmedAt, type: "escrow_state", state: "delivery_confirmed", title: "Delivery Confirmed", description: escrow.autoConfirmed ? "Delivery auto-confirmed after buyer confirmation window expired." : "Delivery confirmed by buyer via WhatsApp.", icon: "package-check", variant: "success" });
      }

      if (escrow.releaseInstructedAt) {
        events.push({ id: `${input.escrowId}-release`, timestamp: escrow.releaseInstructedAt, type: "escrow_state", state: "release_instructed", title: "Release Instruction Sent", description: `Platform instructed bank partner to release ₦${Number(escrow.netMerchantAmount).toLocaleString()} to merchant wallet.`, icon: "send", variant: "info" });
      }

      if (escrow.settledAt) {
        events.push({ id: `${input.escrowId}-settled`, timestamp: escrow.settledAt, type: "escrow_state", state: "settled", title: "Funds Released to Merchant", description: `₦${Number(escrow.netMerchantAmount).toLocaleString()} settled to merchant wallet. Platform fee: ₦${Number(escrow.platformFee).toLocaleString()}.`, icon: "check-circle", variant: "success" });
      }

      if (escrow.refundedAt) {
        events.push({ id: `${input.escrowId}-refunded`, timestamp: escrow.refundedAt, type: "escrow_state", state: "refunded", title: "Escrow Refunded", description: `₦${Number(escrow.amount).toLocaleString()} refunded to buyer.`, icon: "rotate-ccw", variant: "warning" });
      }

      // Logistics events
      if (shipment) {
        events.push({ id: `${input.escrowId}-shipment-created`, timestamp: shipment.createdAt, type: "logistics", title: "Shipment Created", description: `Tracking ID: ${shipment.trackingId ?? "pending"}. Provider: ${shipment.provider}.`, icon: "truck", variant: "info" });
        if (shipment.pickedUpAt) events.push({ id: `${input.escrowId}-picked-up`, timestamp: shipment.pickedUpAt, type: "logistics", title: "Package Picked Up", description: `${shipment.provider} collected the package from merchant.`, icon: "package", variant: "default" });
        if (shipment.inTransitAt) events.push({ id: `${input.escrowId}-in-transit`, timestamp: shipment.inTransitAt, type: "logistics", title: "In Transit", description: `Package is in transit to buyer.`, icon: "truck", variant: "info" });
        if (shipment.outForDeliveryAt) events.push({ id: `${input.escrowId}-out-for-delivery`, timestamp: shipment.outForDeliveryAt, type: "logistics", title: "Out for Delivery", description: `Package is out for delivery.`, icon: "navigation", variant: "info" });
        if (shipment.deliveredAt) events.push({ id: `${input.escrowId}-delivered`, timestamp: shipment.deliveredAt, type: "logistics", title: "Package Delivered", description: `Package delivered to buyer. Confirmation window started.`, icon: "package-check", variant: "success" });
      }

      // Dispute events
      for (const dispute of disputes) {
        events.push({ id: `${input.escrowId}-dispute-${dispute.id}`, timestamp: dispute.createdAt, type: "dispute", title: "Dispute Raised", description: `${dispute.raisedBy === "buyer" ? "Buyer" : "Merchant"} raised a dispute. Reason: ${dispute.reason}.`, icon: "alert-triangle", variant: "error" });
        if (dispute.resolvedAt) {
          events.push({ id: `${input.escrowId}-dispute-resolved-${dispute.id}`, timestamp: dispute.resolvedAt, type: "dispute", title: "Dispute Resolved", description: `Resolution: ${dispute.resolution ?? "see details"}. ${dispute.resolverNotes ? `Notes: ${dispute.resolverNotes}` : ""}`, icon: "check-circle-2", variant: "success" });
        }
      }

      events.sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());
      return events;
    }),

  // ── Bulk state update (admin: batch release or refund) ────────────────────
  // Each row is transitioned via the same atomic helpers as the single-row
  // endpoints: guarded UPDATE ... WHERE state IN (...); the wallet is credited
  // or refunded only when exactly one row transitioned, in the same transaction.
  bulkUpdateState: adminProcedure
    .input(z.object({
      escrowIds: z.array(z.string()).min(1).max(100),
      action: z.enum(["release", "refund"]),
      // W30 (verify-v2 #3): a bulk money movement must always carry a reason.
      reason: z.string().min(3),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new Error("DB unavailable");

      const rows = await db.select().from(escrowTransactions)
        .where(inArray(escrowTransactions.id, input.escrowIds));

      const results: { id: string; success: boolean; error?: string; newState?: string }[] = [];

      // === W48 PERF-API-13 (api-db): bounded-concurrency pool (5 workers,
      // Promise.allSettled) instead of up to 100 strictly-sequential escrow
      // settlements. Each settle/refund is its own claim-first atomic
      // transaction; results are keyed by index so per-row outcomes and the
      // audit trail are unchanged. ===
      const BULK_CONCURRENCY = 5;
      const indexedResults: ({ id: string; success: boolean; error?: string; newState?: string } | undefined)[] = new Array(rows.length);
      const processOneEscrow = async (idx: number): Promise<void> => {
        const escrow = rows[idx];
        try {
          if (input.action === "release") {
            const result = await settleEscrowAtomic(db, escrow.id, {
              autoConfirmed: true,
              // W30 (verify-v2 #3): aligned with the single-row release path —
              // delivery_confirmed ONLY. The old list (escrow_held,
              // dispute_resolved) let bulk release skip the delivery
              // checkpoint; dispute resolutions now execute their own
              // settlement inside escrowDispute.review.
              allowedFromStates: ["delivery_confirmed"],
              descriptionPrefix: "Bulk settlement",
            });
            if (!result.transitioned || !result.escrow) {
              indexedResults[idx] = { id: escrow.id, success: false, error: `Cannot release from state: ${escrow.state}` };
              return;
            }
            await db.update(orders).set({ status: "delivered", paymentStatus: "completed", updatedAt: new Date() })
              .where(eq(orders.id, escrow.orderId));
            emitNotification({
              id: crypto.randomUUID(), tenantId: escrow.tenantId, type: "escrow_settled",
              title: "Funds Released (Bulk Operation)",
              body: `₦${parseFloat(escrow.netMerchantAmount).toLocaleString()} from order ${escrow.orderId} released via bulk operation.`,
              metadata: { orderId: escrow.orderId, escrowId: escrow.id },
              read: false, readAt: null, createdAt: new Date(),
            }).catch(() => {});
            indexedResults[idx] = { id: escrow.id, success: true, newState: result.newState };
          } else {
            // Refund (always the full remaining amount in bulk operations)
            const result = await refundEscrowAtomic(db, escrow.id, {
              reason: input.reason,
            });
            if (!result.success) {
              indexedResults[idx] = { id: escrow.id, success: false, error: result.error ?? `Cannot refund from state: ${escrow.state}` };
              return;
            }
            // ── W38 (PAY-7) bulk refund honesty: the internal ledger refund
            // above is NOT money back to the buyer's bank when custody is PSP
            // (the platform still holds the funds at the provider). Execute
            // the REAL provider refund per escrow (the dispute-review path
            // pattern) and report honest statuses — never "refunded" without
            // money movement. On provider failure the order is honestly
            // "refund_pending" and the escrow is flagged for the SLA refund
            // sweep (verify-first, capped) — never silently dropped.
            if (escrow.custodyMode === "psp") {
              const { executeProviderRefund, honestOrderRefundStatus, honestRefundVocabulary } = await import("../services/payments/refunds");
              const outcome = await executeProviderRefund(db, {
                tenantId: escrow.tenantId,
                orderId: escrow.orderId,
                amountCents: Math.round(result.refundedAmount * 100),
                currency: escrow.currency ?? "NGN",
                reason: `Bulk escrow refund: ${input.reason}`,
              });
              if (outcome.status === "failed") {
                const meta = (escrow.metadata ?? {}) as Record<string, unknown>;
                await db.update(escrowTransactions).set({
                  metadata: {
                    ...meta,
                    refundSweepRequired: true,
                    providerRefundOnly: true,
                    providerRefundFailed: true,
                    providerRefundError: outcome.error ?? null,
                    providerRefundVocabulary: "refund_failed",
                  },
                  updatedAt: new Date(),
                }).where(eq(escrowTransactions.id, escrow.id));
                await db.update(orders).set({ status: "refunded", paymentStatus: "refund_pending", updatedAt: new Date() })
                  .where(eq(orders.id, escrow.orderId));
                emitNotification({
                  id: crypto.randomUUID(), tenantId: escrow.tenantId, type: "escrow_refunded",
                  title: "Refund Pending (Bulk Operation)",
                  body: `₦${result.refundedAmount.toLocaleString()} from order ${escrow.orderId}: internal refund done, provider refund FAILED (${outcome.error ?? "unknown"}) — queued for the refund sweep.`,
                  metadata: { orderId: escrow.orderId, escrowId: escrow.id, refundPending: true },
                  read: false, readAt: null, createdAt: new Date(),
                }).catch(() => {});
                indexedResults[idx] = { id: escrow.id, success: true, newState: "refund_pending" };
                return;
              }
              const honestStatus = honestOrderRefundStatus(outcome);
              await db.update(orders).set({ status: "refunded", paymentStatus: honestStatus, updatedAt: new Date() })
                .where(eq(orders.id, escrow.orderId));
              emitNotification({
                id: crypto.randomUUID(), tenantId: escrow.tenantId, type: "escrow_refunded",
                title: "Escrow Refunded (Bulk Operation)",
                body: `₦${result.refundedAmount.toLocaleString()} from order ${escrow.orderId} refunded via bulk operation (provider: ${honestRefundVocabulary(outcome)}).`,
                metadata: { orderId: escrow.orderId, escrowId: escrow.id, providerRefund: outcome.status },
                read: false, readAt: null, createdAt: new Date(),
              }).catch(() => {});
              indexedResults[idx] = { id: escrow.id, success: true, newState: honestStatus };
              return;
            }
            await db.update(orders).set({ status: "refunded", paymentStatus: "refunded", updatedAt: new Date() })
              .where(eq(orders.id, escrow.orderId));
            emitNotification({
              id: crypto.randomUUID(), tenantId: escrow.tenantId, type: "escrow_refunded",
              title: "Escrow Refunded (Bulk Operation)",
              body: `₦${result.refundedAmount.toLocaleString()} from order ${escrow.orderId} refunded via bulk operation.`,
              metadata: { orderId: escrow.orderId, escrowId: escrow.id },
              read: false, readAt: null, createdAt: new Date(),
            }).catch(() => {});
            indexedResults[idx] = { id: escrow.id, success: true, newState: "refunded" };
          }
        } catch (err) {
          // Bulk release: same saga compensation as buyerConfirm — reverse any
          // ledger capture orphaned by the rolled-back PG transaction.
          if (input.action === "release" && err instanceof EscrowSettlementError) {
            await compensateEscrowSettlementFailure(db, {
              escrowId: escrow.id,
              pendingIds: err.capturedPendingIds,
              reason: err.message,
            }).catch((compErr) => console.error("[escrow.bulkUpdateState] compensation failed:", compErr));
          }
          indexedResults[idx] = { id: escrow.id, success: false, error: err instanceof Error ? err.message : String(err) };
        }
      };
      let nextEscrowIdx = 0;
      const workers = Array.from({ length: Math.min(BULK_CONCURRENCY, rows.length) }, async () => {
        while (nextEscrowIdx < rows.length) {
          const i = nextEscrowIdx++;
          await processOneEscrow(i);
        }
      });
      await Promise.allSettled(workers);
      for (const r of indexedResults) if (r) results.push(r);
      // === END W48 ===

      const succeeded = results.filter(r => r.success).length;
      const failed = results.filter(r => !r.success).length;

      // W30 (verify-v2 #3): bulk money movement is always audit-logged with
      // the mandatory reason and per-row outcomes.
      await writeAuditLog({
        actorId: String(ctx.user.id),
        actorRole: ctx.user.role,
        action: `escrow.bulk_${input.action}`,
        entityType: "escrow_transaction",
        entityId: input.escrowIds.join(",").slice(0, 128),
        summary: `Bulk ${input.action} of ${input.escrowIds.length} escrow(s): ${succeeded} succeeded, ${failed} failed. Reason: ${input.reason}`,
        before: { states: rows.map((r) => ({ id: r.id, state: r.state })) },
        after: { results },
      }).catch((e) => console.error("[escrow.bulkUpdateState] audit log failed:", e));

      return { results, succeeded, failed };
    }),
});

// ─── Escrow Dispute Router ────────────────────────────────────────────────────
export const escrowDisputeRouter = router({

  raise: protectedProcedure
    .input(z.object({
      escrowTxId: z.string(),
      orderId: z.string(),
      tenantId: z.string(),
      raisedBy: z.enum(["buyer", "merchant"]).default("buyer"),
      reason: z.enum(["not_received", "wrong_item", "damaged", "partial_delivery", "other"]),
      description: z.string().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new Error("DB unavailable");

      // Tenant isolation: a caller can only raise a dispute on their OWN
      // tenant's escrow — previously any authenticated user could freeze ANY
      // tenant's escrow by guessing escrowTxId/orderId/tenantId.
      assertTenantAccess(ctx.user, input.tenantId);

      // Validation + freeze + insert + merchant notification live in the
      // shared dispute service (also used by WhatsApp chat dispute intake).
      const created = await raiseEscrowDispute(db, input);
      return created!;
    }),

  // === W54 disputes (DISP-3): merchant respond action ======================
  /**
   * First-class merchant response: flips status open → under_review (the enum
   * value existed since W30 but was NEVER set), attaches the merchant's note
   * (+ optional self-serve evidence token for the merchant's evidence
   * uploads), records metadata.merchantRespondedAt for the buyer-no-response
   * auto-close sweep (DISP-6), audit-logs, and notifies the buyer (WA/TG
   * parity, fail-open). Guarded: only while the dispute is still "open" AND
   * inside merchantResponseDeadline — a late response is a CONFLICT (the
   * deadline sweep owns escalation from there).
   */
  merchantRespond: protectedProcedure
    .input(z.object({
      disputeId: z.string(),
      note: z.string().min(1).max(4000),
      /** Also generate an evidence-portal token the merchant can upload with. */
      generateEvidenceToken: z.boolean().default(false),
      evidenceTokenExpiryHours: z.number().int().min(1).max(168).default(72),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new Error("DB unavailable");
      const [dispute] = await db.select().from(escrowDisputes).where(eq(escrowDisputes.id, input.disputeId));
      if (!dispute) throw new TRPCError({ code: "NOT_FOUND", message: "Dispute not found" });
      // Tenant isolation: only the dispute's own tenant (or an admin).
      assertTenantAccess(ctx.user, dispute.tenantId);
      const now = new Date();
      if (dispute.merchantResponseDeadline && dispute.merchantResponseDeadline < now) {
        throw new TRPCError({ code: "CONFLICT", message: "Merchant response deadline has passed — the dispute is owned by the escalation sweep" });
      }
      const respondedAt = now.toISOString();
      const merchantEvidence = {
        ...((dispute.merchantEvidence as Record<string, unknown>) ?? {}),
        note: input.note,
        respondedAt,
        respondedBy: ctx.user.email ?? ctx.user.name ?? String(ctx.user.id),
      };
      // Claim-first guarded transition: exactly one open → under_review flip.
      const claimed = await db.update(escrowDisputes).set({
        status: "under_review" as any,
        merchantEvidence: merchantEvidence as any,
        metadata: {
          ...((dispute.metadata as Record<string, unknown>) ?? {}),
          merchantRespondedAt: respondedAt,
        } as any,
        updatedAt: now,
      }).where(and(
        eq(escrowDisputes.id, input.disputeId),
        eq(escrowDisputes.status, "open"),
      )).returning({ id: escrowDisputes.id });
      if (claimed.length !== 1) {
        throw new TRPCError({ code: "CONFLICT", message: `Dispute is not open for a merchant response (status: ${dispute.status})` });
      }

      // Optional evidence token via the evidence-portal rail (same table +
      // portal URL as buyer evidence links).
      let evidence: { token: string; portalUrl: string; expiresAt: Date } | null = null;
      if (input.generateEvidenceToken) {
        const bytes = new Uint8Array(32);
        crypto.getRandomValues(bytes);
        const token = Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
        const expiresAt = new Date(now.getTime() + input.evidenceTokenExpiryHours * 3600 * 1000);
        const { disputeEvidenceTokens } = await import("../../drizzle/schema");
        await db.insert(disputeEvidenceTokens).values({
          id: crypto.randomUUID(),
          token,
          disputeId: input.disputeId,
          expiresAt,
        });
        evidence = { token, portalUrl: `/evidence/${token}`, expiresAt };
      }

      await writeAuditLog({
        actorId: String(ctx.user.id),
        actorRole: ctx.user.role,
        action: "dispute.merchant_responded",
        entityType: "escrow_dispute",
        entityId: dispute.id,
        tenantId: dispute.tenantId,
        summary: `Merchant responded to dispute ${dispute.id} (order ${dispute.orderId}): status open → under_review${evidence ? " + evidence token issued" : ""}`,
        after: { status: "under_review", note: input.note.slice(0, 500), evidenceTokenIssued: !!evidence },
      }).catch((e) => console.error("[escrow.merchantRespond] audit log failed:", e));

      // Buyer notification (WA/TG parity, localized, fail-open).
      const { notifyBuyerMerchantResponded } = await import("../services/disputeNotify");
      await notifyBuyerMerchantResponded(db, dispute.tenantId, dispute.orderId)
        .catch((e: any) => console.warn("[escrow.merchantRespond] buyer notify failed (fail-open):", e?.message));

      const [updated] = await db.select().from(escrowDisputes).where(eq(escrowDisputes.id, input.disputeId));
      return { dispute: updated!, evidence };
    }),
  // === END W54 disputes ===

  list: protectedProcedure
    .input(z.object({
      tenantId: z.string().optional(),
      status: z.string().optional(),
      limit: z.number().default(50),
    }))
    .query(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) return [];
      // Tenant isolation: non-admins are always restricted to their own tenant
      // (previously omitting tenantId returned ALL tenants' disputes).
      let tenantId = input.tenantId;
      if (ctx.user.role !== "admin") {
        if (!ctx.user.tenantId) {
          throw new TRPCError({ code: "FORBIDDEN", message: "No tenant associated with this account" });
        }
        if (tenantId && tenantId !== ctx.user.tenantId) {
          throw new TRPCError({ code: "FORBIDDEN", message: "You can only list your own tenant's disputes" });
        }
        tenantId = ctx.user.tenantId;
      }
      const conditions = [];
      if (tenantId) conditions.push(eq(escrowDisputes.tenantId, tenantId));
      if (input.status) conditions.push(eq(escrowDisputes.status, input.status as any));
      return db.select().from(escrowDisputes)
        .where(conditions.length ? and(...conditions) : undefined)
        .orderBy(desc(escrowDisputes.createdAt))
        .limit(input.limit);
    }),

  getByOrder: protectedProcedure
    .input(z.object({ orderId: z.string() }))
    .query(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) return [];
      // Tenant isolation: resolve the order's tenant and enforce ownership
      // (previously any authenticated user could read disputes for ANY order).
      const [order] = await db.select().from(orders).where(eq(orders.id, input.orderId));
      if (!order) return [];
      assertTenantAccess(ctx.user, order.tenantId);
      return db.select().from(escrowDisputes)
        .where(eq(escrowDisputes.orderId, input.orderId))
        .orderBy(desc(escrowDisputes.createdAt));
    }),

  // === W54 disputes (DISP-5): chargeback queue (payment_disputes) =========
  /** Admin chargeback/dispute queue — PSP-reported payment rail disputes
   *  (recordPspDispute), incl. escrow-freeze + recovery-entry state. */
  chargebacks: adminProcedure
    .input(z.object({
      status: z.enum(["open", "won", "lost", "accepted"]).optional(),
      limit: z.number().int().min(1).max(200).default(100),
    }).optional())
    .query(async ({ input }) => {
      const db = await getDb();
      if (!db) return [];
      const { paymentDisputes } = await import("../../drizzle/schema");
      const conds = input?.status ? [eq(paymentDisputes.status, input.status)] : [];
      return db.select().from(paymentDisputes)
        .where(conds.length ? and(...conds) : undefined)
        .orderBy(desc(paymentDisputes.createdAt))
        .limit(input?.limit ?? 100);
    }),
  // === END W54 disputes ===

  // Found live 2026-09-26, aggressive dashboard QA sweep: this was `adminProcedure` — PLATFORM admin only. A
  // tenant's own owner/operator could see a dispute (`list`, `protectedProcedure`) and escalate it
  // (`escalate`, `protectedProcedure` + `assertTenantAccess`) but was hard-blocked from ever actually
  // resolving it — the one action that matters. Same class of gap as QA-005/006 (money-moving procedures
  // stuck behind the wrong access check) and the same fix: `assertMoneyAccess` (owner|operator|finance),
  // matching `confirmDelivery` above — a dispute resolution moves real money (refund/release), so a
  // plain `assertTenantAccess` would be too permissive, but PLATFORM-admin-only was too restrictive by far.
  review: protectedProcedure
    .input(z.object({
      disputeId: z.string(),
      // === W54 disputes (DISP-7): "replacement" added — opens a linked RMA,
      // money untouched. ===
      resolution: z.enum(["full_release_to_merchant", "full_refund_to_buyer", "partial_refund", "no_action", "replacement"]),
      refundAmount: z.number().optional(),
      resolverNotes: z.string().optional(),
      // Accepted for backwards compatibility but IGNORED — the resolver identity
      // is always derived from the authenticated session.
      resolvedBy: z.string().optional(),
      buyerEmail: z.string().email().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new Error("DB unavailable");
      const [dispute] = await db.select().from(escrowDisputes).where(eq(escrowDisputes.id, input.disputeId));
      if (!dispute) throw new Error("Dispute not found");
      await assertMoneyAccess(ctx.user, dispute.tenantId);
      if (["resolved_merchant", "resolved_buyer"].includes(dispute.status)) {
        throw new TRPCError({ code: "CONFLICT", message: "Dispute is already resolved" });
      }

      // Server-side resolver identity — never trust the client.
      const resolvedBy = ctx.user.email ?? ctx.user.name ?? String(ctx.user.id);

      // ── W30 (verify-v1 #7): claim the dispute FIRST — a guarded UPDATE
      // makes resolution consumable by exactly ONE terminal action; a
      // concurrent double-resolve is a CONFLICT, never a double refund.
      const claimed = await db.update(escrowDisputes).set({
        status: "resolved_" + (input.resolution.includes("merchant") ? "merchant" : "buyer") as any,
        resolution: input.resolution,
        refundAmount: input.refundAmount?.toFixed(2),
        resolvedBy,
        resolverNotes: input.resolverNotes,
        resolvedAt: new Date(),
        updatedAt: new Date(),
      }).where(and(
        eq(escrowDisputes.id, input.disputeId),
        sql`${escrowDisputes.status} NOT IN ('resolved_merchant', 'resolved_buyer')`,
      )).returning({ id: escrowDisputes.id });
      if (claimed.length === 0) {
        throw new TRPCError({ code: "CONFLICT", message: "Dispute was resolved concurrently — exactly one resolution is allowed" });
      }

      // ── W30 (verify-v1 #7): EXECUTE the money movement the resolution
      // promises — before W30 this flow only flipped rows and emailed the
      // buyer "refund issued" while no money ever moved.
      const [escrowRow] = await db.select().from(escrowTransactions)
        .where(eq(escrowTransactions.id, dispute.escrowTxId)).limit(1);
      let moneyOutcome: { moved: boolean; kind: "refund" | "release" | "none"; amount?: number; detail?: string } = { moved: false, kind: "none" };
      // === W54 disputes (DISP-7): id of the RMA created by a "replacement"
      // resolution (null for every other path). ===
      let replacementRmaId: string | null = null;
      if (escrowRow) {
        if (input.resolution === "full_refund_to_buyer" || input.resolution === "partial_refund") {
          const refund = await refundEscrowAtomic(db, escrowRow.id, {
            reason: `Dispute ${dispute.id} resolved: ${input.resolution}${input.resolverNotes ? ` — ${input.resolverNotes}` : ""}`,
            refundAmount: input.resolution === "partial_refund" ? input.refundAmount : undefined,
          });
          if (!refund.success) {
            throw new TRPCError({ code: "CONFLICT", message: `Dispute refund could not be executed: ${refund.error}` });
          }
          moneyOutcome = { moved: true, kind: "refund", amount: refund.refundedAmount, detail: refund.fullRefund ? "full" : "partial" };
          if (refund.fullRefund) {
            await db.update(orders).set({ status: "refunded", paymentStatus: "refunded", updatedAt: new Date() })
              .where(eq(orders.id, dispute.orderId));
          }
          // PSP custody: the platform holds the buyer's money at the PSP — the
          // internal escrow refund above must be matched by a REAL provider
          // refund back to the buyer's payment instrument (verify-v1 #9).
          if (escrowRow.custodyMode === "psp") {
            const { executeProviderRefund } = await import("../services/payments/refunds");
            const providerOutcome = await executeProviderRefund(db, {
              tenantId: escrowRow.tenantId,
              orderId: dispute.orderId,
              amountCents: Math.round(refund.refundedAmount * 100),
              currency: escrowRow.currency ?? "NGN",
              reason: `Dispute ${dispute.id} ${input.resolution}`,
            });
            moneyOutcome.detail = `${moneyOutcome.detail}; provider refund: ${providerOutcome.executed ? providerOutcome.status : `not executed (${providerOutcome.error ?? providerOutcome.status})`}`;
          }
        } else if (input.resolution === "full_release_to_merchant") {
          const settle = await settleEscrowAtomic(db, escrowRow.id, {
            autoConfirmed: false,
            // Dispute resolution releases directly from the disputed state —
            // the dispute itself was the delivery checkpoint escalation.
            allowedFromStates: ["dispute_raised", "dispute_resolved"],
            descriptionPrefix: `Dispute ${dispute.id} resolved in merchant's favour`,
          }).catch(async (settleErr) => {
            if (settleErr instanceof EscrowSettlementError) {
              await compensateEscrowSettlementFailure(db, {
                escrowId: escrowRow.id,
                pendingIds: settleErr.capturedPendingIds,
                reason: settleErr.message,
              }).catch((compErr) => console.error("[escrow.review] compensation failed:", compErr));
            }
            throw settleErr;
          });
          if (!settle.transitioned) {
            throw new TRPCError({ code: "CONFLICT", message: `Dispute release could not be executed from escrow state: ${escrowRow.state}` });
          }
          moneyOutcome = { moved: true, kind: "release", detail: settle.newState };
          await db.update(orders).set({ paymentStatus: "completed", updatedAt: new Date() })
            .where(eq(orders.id, dispute.orderId));
        } else {
          // no_action / replacement: park the escrow in dispute_resolved for
          // a later admin release/refund (bulk or single) — guarded, single
          // transition. Money stays UNTOUCHED on both paths.
          await db.update(escrowTransactions).set({
            state: "dispute_resolved",
            updatedAt: new Date(),
          }).where(and(
            eq(escrowTransactions.id, dispute.escrowTxId),
            eq(escrowTransactions.state, "dispute_raised"),
          ));
          moneyOutcome = { moved: false, kind: "none", detail: input.resolution === "replacement" ? "replacement" : "no_action" };
        }
      }

      // === W54 disputes (DISP-7): replacement resolution → open an RMA ====
      // The money is deliberately untouched (escrow parked dispute_resolved);
      // the remedy is a return/replacement through the W41 RMA rail. Metadata
      // link BOTH ways: rma.metadata.disputeId ↔ dispute.metadata.replacementRmaId.
      if (input.resolution === "replacement") {
        const [orderRow] = await db.select({ customerId: orders.customerId })
          .from(orders).where(eq(orders.id, dispute.orderId)).limit(1);
        const { requestReturn } = await import("../services/rma");
        const { rma } = await requestReturn(db, {
          tenantId: dispute.tenantId,
          orderId: dispute.orderId,
          buyerRef: String(orderRow?.customerId ?? dispute.orderId),
          reason: `Dispute ${dispute.id} replacement resolution${input.resolverNotes ? `: ${input.resolverNotes}` : ""}`,
          requestedVia: "admin",
        });
        replacementRmaId = rma.id;
        // Reverse link on the RMA (additive metadata column, mig 0175).
        await db.update(rmaRequests).set({
          metadata: { disputeId: dispute.id, source: "dispute_replacement" },
          updatedAt: new Date(),
        }).where(eq(rmaRequests.id, rma.id));
        // Forward link on the dispute row.
        const [cur] = await db.select({ metadata: escrowDisputes.metadata })
          .from(escrowDisputes).where(eq(escrowDisputes.id, dispute.id)).limit(1);
        await db.update(escrowDisputes).set({
          metadata: { ...((cur?.metadata as Record<string, unknown>) ?? {}), replacementRmaId: rma.id },
          updatedAt: new Date(),
        }).where(eq(escrowDisputes.id, dispute.id));
        await writeAuditLog({
          actorId: String(ctx.user.id),
          actorRole: ctx.user.role,
          action: "dispute.replacement_rma",
          entityType: "escrow_dispute",
          entityId: dispute.id,
          tenantId: dispute.tenantId,
          summary: `Dispute ${dispute.id} (order ${dispute.orderId}) resolved as replacement: RMA ${rma.id} opened; escrow funds untouched (parked dispute_resolved).`,
          after: { resolution: "replacement", rmaId: rma.id },
        }).catch((e) => console.error("[escrow.review] replacement audit log failed:", e));
      }
      // === END W54 disputes ===

      // === W66 learning (R8b) === dispute outcome → additive risk feature
      // row (idempotent on dispute_id; fail-open — never touches the money
      // outcome computed above). Integer cents only.
      {
        const { recordDisputeOutcome } = await import("../services/disputeOutcomeFeatures");
        const refundCents = moneyOutcome.kind === "refund" && typeof moneyOutcome.amount === "number"
          ? Math.round(moneyOutcome.amount * 100) : null;
        await recordDisputeOutcome(db, {
          tenantId: dispute.tenantId,
          disputeId: dispute.id,
          orderId: dispute.orderId,
          escrowTxId: dispute.escrowTxId,
          raisedBy: dispute.raisedBy,
          reason: dispute.reason,
          resolution: input.resolution,
          outcome: input.resolution.includes("merchant") ? "resolved_merchant" : "resolved_buyer",
          escrowAmountCents: escrowRow?.amount != null ? Math.round(Number(escrowRow.amount) * 100) : null,
          refundAmountCents: refundCents,
          disputeCreatedAt: dispute.createdAt,
          resolvedAt: new Date(),
        }).catch((e: any) => console.warn("[escrow.review] dispute outcome feature failed (fail-open):", e?.message));
      }
      // === END W66 learning ===

      const [updated] = await db.select().from(escrowDisputes).where(eq(escrowDisputes.id, input.disputeId));
      // Fire-and-forget: notify merchant of dispute resolution
      emitNotification({
        id: crypto.randomUUID(), tenantId: dispute.tenantId, type: "dispute_resolved",
        title: "Dispute Resolved",
        body: `Dispute on order ${dispute.orderId} has been resolved. Outcome: ${input.resolution.replace(/_/g, " ")}.${input.resolverNotes ? ` Notes: ${input.resolverNotes}` : ""}`,
        metadata: { orderId: dispute.orderId, disputeId: input.disputeId, resolution: input.resolution },
        read: false, readAt: null, createdAt: new Date(),
      }).catch(() => {});
      // === W54 disputes (DISP-1): buyer WA/TG resolution notification =====
      // Non-optional (no email dependency), channel-parity (sendCustomerText
      // routes telegram-linked buyers via channelSender, WA via the original
      // waSender), localized via MESSAGE_CATALOG, and FAIL-OPEN — a
      // notification failure never blocks or rolls back the resolution.
      {
        const { notifyBuyerDisputeResolution } = await import("../services/disputeNotify");
        const amountLabel = moneyOutcome.amount != null
          ? `₦${moneyOutcome.amount.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
          : null;
        await notifyBuyerDisputeResolution(db, {
          tenantId: dispute.tenantId,
          orderId: dispute.orderId,
          resolution: input.resolution,
          amountLabel,
          resolverNotes: input.resolverNotes ?? null,
          rmaRef: replacementRmaId,
        }).catch((e: any) => console.warn("[escrow.review] buyer resolution notify failed (fail-open):", e?.message));
      }
      // === END W54 disputes ===
      // Fire-and-forget: send buyer email notification if email provided
      // Buyer email is sent only AFTER the money movement above succeeded —
      // and the copy describes what ACTUALLY happened (never "refund issued"
      // when nothing moved). W30 (verify-v1 #7).
      if (input.buyerEmail) {
        const providerNote = moneyOutcome.detail?.includes("provider refund:")
          ? ` (${moneyOutcome.detail.split("provider refund:")[1]?.trim()})`
          : "";
        const outcomeLabel = moneyOutcome.kind === "refund"
          ? (moneyOutcome.detail?.startsWith("full")
              ? `Full refund of ₦${(moneyOutcome.amount ?? 0).toLocaleString()} has been executed${providerNote ? ` — refund to your payment method ${providerNote}` : ""}`
              : `Partial refund of ₦${(moneyOutcome.amount ?? 0).toLocaleString()} has been executed${providerNote ? ` — refund to your payment method ${providerNote}` : ""}`)
          : moneyOutcome.kind === "release"
          ? "Payment released to merchant (no refund)"
          : "No action taken";
        const emailBody = [
          "Dear Customer,",
          "",
          `Your dispute for Order ${dispute.orderId} has been reviewed and resolved.`,
          "",
          `Outcome: ${outcomeLabel}`,
          input.resolverNotes ? `Notes from reviewer: ${input.resolverNotes}` : "",
          "",
          "If you have any questions, please contact our support team.",
          "",
          "Thank you for your patience.",
        ].filter(Boolean).join("\n");
        fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${process.env.RESEND_API_KEY ?? ""}`,
          },
          body: JSON.stringify({
            from: process.env.EMAIL_FROM ?? "disputes@whatsappcommerce.app",
            to: [input.buyerEmail],
            subject: `Dispute Resolution: Order ${dispute.orderId}`,
            text: emailBody,
          }),
        }).catch(() => {});
      }
      return updated!;
    }),
  // Escalate a dispute that has been open too long
  escalate: protectedProcedure
    .input(z.object({ disputeId: z.string(), reason: z.string().optional() }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new Error("DB unavailable");
      const [dispute] = await db.select().from(escrowDisputes).where(eq(escrowDisputes.id, input.disputeId));
      if (!dispute) throw new Error("Dispute not found");
      // Tenant isolation: only the dispute's own tenant (or an admin) may escalate.
      assertTenantAccess(ctx.user, dispute.tenantId);
      if ((dispute.status as string) === "escalated") throw new Error("Dispute is already escalated");
      await db.update(escrowDisputes).set({
        status: "escalated" as any,
        escalatedAt: new Date(),
        updatedAt: new Date(),
      }).where(eq(escrowDisputes.id, input.disputeId));
      const [updated] = await db.select().from(escrowDisputes).where(eq(escrowDisputes.id, input.disputeId));
      // Notify the merchant
      const tpl = NOTIFICATION_TEMPLATES["dispute_escalated"]?.({ orderId: dispute.orderId, reason: input.reason ?? dispute.reason });
      if (tpl) {
        await emitNotification({
          tenantId: dispute.tenantId,
          type: "system",
          title: tpl.title,
          body: tpl.body,
        }).catch(() => {/* non-fatal */});
      }
      // Notify the platform owner (admin alert)
      await notifyOwner({
        title: `Dispute Escalated — Order ${dispute.orderId}`,
        content: `Dispute ID ${dispute.id} on tenant ${dispute.tenantId} has been escalated by ${ctx.user?.name ?? ctx.user?.openId ?? "admin"}. Reason: ${input.reason ?? dispute.reason ?? "unspecified"}.`,
      }).catch(() => {/* non-fatal */});
      return updated!;
    }),


  // Escalation SLA statistics for the admin dashboard (cross-tenant aggregate — admin only)
  escalationSlaStats: adminProcedure.query(async () => {
    const db = await getDb();
    if (!db) return { escalatedCount: 0, avgHoursToEscalation: null as number | null, openEscalatedCount: 0 };
    const disputes = await db.select().from(escrowDisputes);
    const escalated = disputes.filter(d => (d.status as string) === "escalated" || d.escalatedAt != null);
    const openEscalated = escalated.filter(d => (d.status as string) === "escalated");
    const withBoth = escalated.filter(d => d.escalatedAt != null);
    const avgMs = withBoth.length > 0
      ? withBoth.reduce((sum, d) => sum + (d.escalatedAt!.getTime() - d.createdAt.getTime()), 0) / withBoth.length
      : null;
    const avgHoursToEscalation = avgMs != null ? Math.round(avgMs / 3_600_000 * 10) / 10 : null;
    return { escalatedCount: escalated.length, avgHoursToEscalation, openEscalatedCount: openEscalated.length };
  }),

});

// ─── Wallet Router ────────────────────────────────────────────────────────────
export const walletRouter = router({

  getBalance: protectedProcedure
    .input(z.object({ tenantId: z.string() }))
    .query(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) return null;
      assertTenantAccess(ctx.user, input.tenantId);
      const [wallet] = await db.select().from(merchantWallets)
        .where(eq(merchantWallets.tenantId, input.tenantId));
      return wallet ?? null;
    }),

  /** NGN bank list for the withdrawal form's bank picker — not tenant-scoped. */
  listBanks: protectedProcedure.query(async () => {
    const { payoutRail } = await import("../services/payments/payoutRail");
    const rail = payoutRail();
    if (!rail) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Payouts aren't set up yet." });
    return rail.api.listBanks(rail.secretKey);
  }),

  /** Resolves an account number + bank code to the name on file, for the withdrawal form. */
  resolveAccount: protectedProcedure
    .input(z.object({ accountNumber: z.string().length(10), bankCode: z.string().min(1) }))
    .query(async ({ input }) => {
      const { PaystackTransferError } = await import("../services/payments/paystackTransfer");
      const { payoutRail } = await import("../services/payments/payoutRail");
      const rail = payoutRail();
      if (!rail) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Payouts aren't set up yet." });
      try {
        return await rail.api.resolveAccount(rail.secretKey, input.accountNumber, input.bankCode);
      } catch (err) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: err instanceof PaystackTransferError ? err.message : "Could not resolve account",
        });
      }
    }),

  listTransactions: protectedProcedure
    .input(z.object({
      tenantId: z.string(),
      type: z.string().optional(),
      limit: z.number().default(50),
    }))
    .query(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) return [];
      assertTenantAccess(ctx.user, input.tenantId);
      const [wallet] = await db.select().from(merchantWallets)
        .where(eq(merchantWallets.tenantId, input.tenantId));
      if (!wallet) return [];
      const conditions = [eq(walletTransactions.walletId, wallet.id)];
      if (input.type) conditions.push(eq(walletTransactions.type, input.type as any));
      return db.select().from(walletTransactions)
        .where(and(...conditions))
        .orderBy(desc(walletTransactions.createdAt))
        .limit(input.limit);
    }),

  /**
   * W30 (V2#2b): change the payout destination on file. This is a SEPARATE,
   * audited, step-up-gated procedure — it was previously an inline side
   * effect of requestWithdrawal, letting a single compromised session both
   * redirect and drain the wallet in one call. Always requires a fresh
   * step-up OTP to the tenant admin phone (purpose "payout_change").
   */
  updatePayoutBankDetails: moneyProcedure
    .input(z.object({
      tenantId: z.string(),
      bankAccountName: z.string().min(1),
      bankAccountNumber: z.string().min(1),
      bankCode: z.string().min(1),
      stepUpChallengeId: z.string().uuid(),
      stepUpOtp: z.string().length(6),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new Error("DB unavailable");
      const { requireStepUp } = await import("../services/stepUp");
      await requireStepUp(db, {
        required: true,
        tenantId: input.tenantId,
        userId: ctx.user.id,
        purpose: "payout_change",
        stepUpChallengeId: input.stepUpChallengeId,
        stepUpOtp: input.stepUpOtp,
      });
      const wallet = await getOrCreateWallet(db, input.tenantId, "psp");
      await db.update(merchantWallets).set({
        bankAccountName: input.bankAccountName,
        bankAccountNumber: input.bankAccountNumber,
        bankCode: input.bankCode,
        updatedAt: new Date(),
      }).where(eq(merchantWallets.id, wallet.id));
      await writeAuditLog({
        actorId: String(ctx.user.id),
        actorRole: ctx.user.role,
        action: "wallet.payoutDestinationChange",
        entityType: "merchant_wallet",
        entityId: wallet.id,
        tenantId: input.tenantId,
        summary: `Payout destination changed (step-up verified) to account …${input.bankAccountNumber.slice(-4)}`,
        after: { bankAccountName: input.bankAccountName, bankAccountNumber: `…${input.bankAccountNumber.slice(-4)}`, bankCode: input.bankCode },
      }).catch(() => {});
      return { ok: true };
    }),

  requestWithdrawal: moneyProcedure
    .input(z.object({
      tenantId: z.string(),
      amount: z.number().positive(),
      // W30 (V2#2): step-up challenge for withdrawals above the threshold.
      stepUpChallengeId: z.string().uuid().optional(),
      stepUpOtp: z.string().length(6).optional(),
      // Client-supplied idempotency key — retries with the same reference
      // return the existing withdrawal instead of double-debiting.
      reference: z.string().max(128).optional(),
      // === W31 approvals (Coder C) ===
      // Execution leg of an approved withdrawal request: carries the
      // approval id so the gates below know approval + step-up were already
      // satisfied exactly once at decision time.
      approvalId: z.string().uuid().optional(),
      // === END W31 approvals ===
      // === W59 banking-pos === optional explicit payout account; defaults to
      // the active primary merchant_payout_accounts row (legacy wallet
      // columns backfilled), provider column drives the transfer rail.
      payoutAccountId: z.string().uuid().optional(),
      // === END W59 banking-pos ===
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new Error("DB unavailable");
      // W30 (V2#2c): role-aware guard — moneyProcedure already enforced
      // membership role owner|operator (analyst memberships can no longer
      // withdraw); keep the tenant assertion for users.tenantId callers.
      assertTenantAccess(ctx.user, input.tenantId);
      // W30 (V2#1): KYB hard precondition (fail-closed, cached by caller).
      const { requireApprovedKyb } = await import("../services/kycGate");
      await requireApprovedKyb(input.tenantId, db);
      // === W31 approvals (Coder C) ===
      // Threshold-approval gate — checked BEFORE step-up. When the tenant's
      // approval policy covers 'withdrawal' at this amount, the call parks as
      // an approval_requests row and returns an honest `pending_approval`
      // (nothing debited); the approver's decision re-invokes THIS procedure
      // with approvalId (the W31 withdrawal executor in this file). No policy
      // / threshold 0 → requireApprovalIfNeeded is a no-op and every W30
      // behavior below is unchanged. A replay carrying approvalId is
      // validated against the approved row (tenant/kind/amount) and skips the
      // step-up gate because the approver already completed step-up at
      // decision time for above-threshold requests (compose, never bypass).
      let w31ApprovedReplay = false;
      if (!input.approvalId) {
        const { requireApprovalIfNeeded } = await import("../services/approvals");
        const w31Ref = input.reference
          ?? `WD-${Date.now()}-${input.tenantId.slice(0, 6).toUpperCase()}-${crypto.randomUUID().slice(0, 8)}`;
        const gate = await requireApprovalIfNeeded(
          input.tenantId,
          "withdrawal",
          Math.round(input.amount * 100),
          input.tenantId,
          db,
          { requestedBy: String(ctx.user.id), reference: w31Ref },
        );
        if (gate.approvalRequired) {
          return {
            success: true,
            reference: w31Ref,
            amount: input.amount,
            status: "pending_approval",
            approvalId: gate.approvalId,
            duplicate: false,
          };
        }
      } else {
        const { assertApprovedWithdrawalReplay } = await import("../services/approvals");
        await assertApprovedWithdrawalReplay(db, {
          approvalId: input.approvalId,
          tenantId: input.tenantId,
          amountCents: Math.round(input.amount * 100),
        });
        w31ApprovedReplay = true;
      }
      // === END W31 approvals ===
      // W30 (V2#2a): withdrawals above the configured threshold require a
      // fresh step-up OTP to the tenant admin phone.
      const { requireStepUp, withdrawalStepUpThreshold } = await import("../services/stepUp");
      if (!w31ApprovedReplay) {
        await requireStepUp(db, {
          required: input.amount > withdrawalStepUpThreshold(),
          tenantId: input.tenantId,
          userId: ctx.user.id,
          purpose: "withdrawal",
          stepUpChallengeId: input.stepUpChallengeId,
          stepUpOtp: input.stepUpOtp,
        });
      }
      const cfg = await getEscrowConfig(db);
      if (cfg.custodyMode !== "psp") throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Withdrawals are only available under PSP licence mode" });
      const wallet = await getOrCreateWallet(db, input.tenantId, "psp");

      // Idempotency: same reference → return the existing pending withdrawal.
      const ref = input.reference ?? `WD-${Date.now()}-${input.tenantId.slice(0, 6).toUpperCase()}-${crypto.randomUUID().slice(0, 8)}`;
      const [existing] = await db.select().from(walletTransactions)
        .where(and(eq(walletTransactions.walletId, wallet.id), eq(walletTransactions.reference, ref)));
      if (existing) {
        return {
          success: true,
          reference: ref,
          amount: parseFloat(existing.amount),
          status: ((existing.metadata as Record<string, unknown> | null)?.status as string) ?? "pending",
          duplicate: true,
        };
      }

      // W30 (V2#2b): the payout destination on file is used as-is. Changing
      // it is a separate step-up-gated audited procedure
      // (updatePayoutBankDetails) — never an inline side effect of a debit.
      // === W59 banking-pos === destination now resolves through the verified
      // merchant_payout_accounts registry: explicit payoutAccountId, else the
      // active primary (legacy wallet columns backfilled idempotently), else
      // the legacy columns themselves (provider 'paystack'). The account's
      // provider column drives rail selection below.
      const { resolveWithdrawalAccount } = await import("../services/payoutAccounts");
      const payoutAccount = await resolveWithdrawalAccount(db, input.tenantId, wallet, input.payoutAccountId);
      const payoutProvider = payoutAccount.provider;
      const payoutAccountName = payoutAccount.accountName;
      const payoutAccountNumber = payoutAccount.accountNumber;
      const payoutBankCode = payoutAccount.bankCode;
      const { payoutRail } = await import("../services/payments/payoutRail");
      const rail = payoutRail();
      if (!rail) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "No payment provider configured (set FLW_SECRET_KEY). Withdrawals cannot be paid out without a real provider.",
        });
      }
      // === END W59 banking-pos ===

      // A1-03: the reference-existence check above runs OUTSIDE the debit
      // transaction, so two concurrent same-reference calls can both pass it.
      // The durable backstop is the partial unique index
      // wallet_tx_wallet_ref_uniq (0053) on (wallet_id, reference): the
      // loser's insert fails 23505, its transaction (and debit) rolls back,
      // and we translate the violation into an idempotent replay of the
      // original pending withdrawal — exactly one debit per reference.
      const walletTxId = crypto.randomUUID();
      try {
        await db.transaction(async (tx) => {
          // Re-check INSIDE the transaction as well: cheap no-op in the
          // common case, and short-circuits before the debit when the
          // sibling transaction has already committed.
          const [dupInTx] = await tx.select({ id: walletTransactions.id }).from(walletTransactions)
            .where(and(eq(walletTransactions.walletId, wallet.id), eq(walletTransactions.reference, ref)));
          if (dupInTx) throw new WalletWithdrawalDuplicateError();
          // Atomic conditional debit — the balance check and the debit are a
          // single UPDATE, so concurrent withdrawals can never double-spend and
          // the balance can never go negative (no GREATEST masking).
          const debited = await tx.execute(sql`
            UPDATE merchant_wallets
            SET available_balance = available_balance - ${input.amount.toFixed(2)}::numeric,
                total_withdrawn = total_withdrawn + ${input.amount.toFixed(2)}::numeric,
                updated_at = now()
            WHERE id = ${wallet.id}
              AND available_balance >= ${input.amount.toFixed(2)}::numeric
            RETURNING available_balance
          `);
          const row = (debited as unknown as Record<string, unknown>[])[0];
          if (!row) {
            throw new TRPCError({ code: "BAD_REQUEST", message: "INSUFFICIENT_FUNDS: available balance is too low for this withdrawal" });
          }
          const after = parseFloat(String(row.available_balance));
          const before = after + input.amount;
          await tx.insert(walletTransactions).values({
            id: walletTxId,
            walletId: wallet.id,
            tenantId: input.tenantId,
            type: "withdrawal",
            amount: input.amount.toFixed(2),
            balanceBefore: before.toFixed(2),
            balanceAfter: after.toFixed(2),
            currency: wallet.currency,
            description: `Withdrawal to ${payoutAccountNumber} (processing)`,
            reference: ref,
            metadata: {
              status: "processing",
              // Which provider this payout goes through: later checks of this row must ask the same one.
              provider: rail.provider,
              bankAccountName: payoutAccountName,
              bankAccountNumber: payoutAccountNumber,
              bankCode: payoutBankCode,
              // === W59 banking-pos === account provenance. `provider` above stays the rail that really pays
              // (payoutRail — key-based since the Flutterwave cutover); the account's own registry provider is kept
              // separately so a later status check never asks the wrong provider.
              accountProvider: payoutProvider,
              payoutAccountId: payoutAccount.accountId,
            },
            createdAt: new Date(),
          });
        });
      } catch (err: any) {
        if (err instanceof WalletWithdrawalDuplicateError || isWalletRefUniqueViolation(err)) {
          // Idempotent replay: the original request already recorded the
          // withdrawal; return it instead of double-debiting.
          const [existing] = await db.select().from(walletTransactions)
            .where(and(eq(walletTransactions.walletId, wallet.id), eq(walletTransactions.reference, ref)));
          if (existing) {
            return {
              success: true,
              reference: ref,
              amount: parseFloat(existing.amount),
              status: ((existing.metadata as Record<string, unknown> | null)?.status as string) ?? "pending",
              duplicate: true,
            };
          }
        }
        throw err;
      }

      // Balance is debited — now actually move the money via Paystack
      // Transfers. Any failure here must credit the balance back; the debit
      // and the real payout are two separate operations (can't share one DB
      // transaction with an external HTTP call), so this is a compensating
      // action, not a rollback.
      const { PaystackTransferError } = await import("../services/payments/paystackTransfer");
      const { createTransferRecipient, initiateTransfer, verifyTransfer } = rail.api;
      let outcome: { status: "success" | "pending" | "processing" | "otp"; transferCode: string | null; recipientCode: string } | { status: "failed"; error: string };
      let createdRecipientCode: string | null = null;
      try {
        const recipientCode = await createTransferRecipient({
          secretKey: rail.secretKey,
          accountName: payoutAccountName,
          accountNumber: payoutAccountNumber,
          bankCode: payoutBankCode,
          currency: wallet.currency,
        });
        createdRecipientCode = recipientCode;
        const transfer = await initiateTransfer({
          secretKey: rail.secretKey,
          recipientCode,
          amountMajor: input.amount,
          reason: `Wallet withdrawal — ${input.tenantId}`,
          reference: ref,
          currency: wallet.currency,
        });
        outcome = { status: transfer.status, transferCode: transfer.transferCode, recipientCode };
      } catch (err: unknown) {
        outcome = { status: "failed", error: err instanceof PaystackTransferError ? err.message : (err as Error)?.message ?? "Unknown transfer error" };
      }

      if (outcome.status === "failed") {
        // F7 — timeout double-spend guard: a network/timeout failure on
        // /transfer is AMBIGUOUS — Paystack may have received and queued the
        // transfer even though we never saw the response. Refunding here
        // without checking would let the merchant withdraw the same money
        // again while the real payout still lands. Verify the transfer by
        // reference first; only refund when Paystack definitively has no
        // (live) transfer for this reference.
        let verified: { status: string | null; transferCode: string | null; found: boolean } | null = null;
        let verifyError: string | null = null;
        for (let attempt = 0; attempt < 3 && verified === null; attempt++) {
          if (attempt > 0) await new Promise((r) => setTimeout(r, 500 * attempt));
          try {
            verified = await verifyTransfer(rail.secretKey, ref);
          } catch (err: unknown) {
            verifyError = err instanceof Error ? err.message : String(err);
          }
        }

        if (verified && verified.found && verified.status && verified.status !== "failed" && verified.status !== "reversed" && verified.status.toUpperCase() !== "FAILED") {
          // The transfer EXISTS and may still pay out — do NOT refund. Treat
          // it as in-flight; the transfer.success/failed webhook finalizes it.
          const rawLive = verified.status.toUpperCase();
          const liveStatus = (verified.status === "success" || verified.status === "pending"
            || verified.status === "processing" || verified.status === "otp" ? verified.status
            : rawLive === "SUCCESSFUL" ? "success" : "pending") as
            "success" | "pending" | "processing" | "otp";
          outcome = { status: liveStatus, transferCode: verified.transferCode, recipientCode: createdRecipientCode ?? "" };
          console.warn(`[withdrawal] initiateTransfer errored but transfer ${ref} exists at ${rail.provider} (status ${liveStatus}) — NOT refunding; webhook will finalize`);
        } else if (verified === null) {
          // Could not confirm either way — do NOT refund. Leave the debit in
          // place and flag the row for reconciliation; the webhook (or an
          // admin reject after manual verification) finalizes it.
          await db.update(walletTransactions).set({
            description: `Withdrawal to ${payoutAccountNumber} (UNCONFIRMED — needs reconciliation)`,
            metadata: sql`jsonb_set(COALESCE(${walletTransactions.metadata}, '{}'::jsonb), '{status}', '"uncertain"'::jsonb) || ${JSON.stringify({ needsReconciliation: true, initiateError: outcome.error, verifyError })}::jsonb`,
          }).where(eq(walletTransactions.id, walletTxId));
          await writeAuditLog({
            actorId: String(ctx.user.id), actorRole: ctx.user.role, action: "wallet.withdrawal",
            entityType: "merchant_wallet", entityId: wallet.id, tenantId: input.tenantId,
            summary: `Withdrawal of ₦${input.amount.toFixed(2)} UNCONFIRMED (ref ${ref}) — transfer status could not be verified; balance NOT refunded, reconciliation required`,
            after: { amount: input.amount, reference: ref, status: "uncertain", initiateError: outcome.error, verifyError },
          });
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Payout status could not be confirmed with the payment provider. Your balance was NOT refunded yet — the withdrawal is flagged for reconciliation and will resolve via webhook or admin review.",
          });
        }
        // else: verified.found === false or terminal failed/reversed → safe to refund below.
      }

      if (outcome.status === "failed") {
        // Compensating credit + ledger-row update in ONE transaction: the
        // balance can never be refunded without the row being marked failed
        // (or vice versa), and the claim-guarded UPDATE makes a concurrent
        // finalize/reject a no-op instead of a double refund.
        await db.transaction(async (tx) => {
          const claimed = await tx.execute(sql`
            UPDATE wallet_transactions
            SET metadata = jsonb_set(COALESCE(metadata, '{}'::jsonb), '{status}', '"failed"'::jsonb)
                            || ${JSON.stringify({ error: (outcome as { error?: string }).error ?? "transfer failed" })}::jsonb,
                description = ${`Withdrawal to ${payoutAccountNumber} (failed — refunded)`}
            WHERE id = ${walletTxId} AND metadata->>'status' NOT IN ('completed', 'failed')
            RETURNING id
          `);
          if ((claimed as unknown[]).length === 0) return; // already finalized elsewhere — no double refund
          await tx.execute(sql`
            UPDATE merchant_wallets
            SET available_balance = available_balance + ${input.amount.toFixed(2)}::numeric,
                total_withdrawn = total_withdrawn - ${input.amount.toFixed(2)}::numeric,
                updated_at = now()
            WHERE id = ${wallet.id}
          `);
        });
        await writeAuditLog({
          actorId: String(ctx.user.id), actorRole: ctx.user.role, action: "wallet.withdrawal",
          entityType: "merchant_wallet", entityId: wallet.id, tenantId: input.tenantId,
          summary: `Withdrawal of ₦${input.amount.toFixed(2)} FAILED and was refunded (ref ${ref}): ${outcome.error}`,
          after: { amount: input.amount, reference: ref, status: "failed", error: outcome.error },
        });
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: `Payout failed and your balance was refunded: ${outcome.error}` });
      }

      await db.update(walletTransactions).set({
        description: outcome.status === "otp"
          ? `Withdrawal to ${payoutAccountNumber} (needs manual OTP approval in Paystack dashboard)`
          : `Withdrawal to ${payoutAccountNumber} (${outcome.status})`,
        metadata: sql`jsonb_set(jsonb_set(COALESCE(${walletTransactions.metadata}, '{}'::jsonb), '{status}', ${JSON.stringify(outcome.status)}::jsonb), '{transferCode}', ${JSON.stringify(outcome.transferCode)}::jsonb) || ${JSON.stringify({ recipientCode: outcome.recipientCode })}::jsonb`,
      }).where(eq(walletTransactions.id, walletTxId));

      await writeAuditLog({
        actorId: String(ctx.user.id),
        actorRole: ctx.user.role,
        action: "wallet.withdrawal",
        entityType: "merchant_wallet",
        entityId: wallet.id,
        tenantId: input.tenantId,
        summary: `Withdrawal of ₦${input.amount.toFixed(2)} initiated (ref ${ref}, status ${outcome.status})`,
        after: { amount: input.amount, reference: ref, status: outcome.status },
      });

      return { success: true, reference: ref, amount: input.amount, status: outcome.status, duplicate: false };
    }),

  /**
   * R3: reject a PENDING withdrawal and refund the merchant atomically.
   * The pending→rejected claim is a single conditional UPDATE (exactly one
   * rejecter wins); the compensating escrow_refund ledger entry is written
   * at `${reference}:reversal` and is protected by the 0053
   * wallet_tx_wallet_ref_uniq partial unique index — a concurrent or repeated
   * reject hits 23505 and becomes an idempotent no-op. Paid withdrawals are
   * never touched.
   */
  rejectWithdrawal: adminProcedure
    .input(z.object({
      tenantId: z.string(),
      reference: z.string().min(1).max(118),
      reason: z.string().max(500).optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new Error("DB unavailable");
      const [wallet] = await db.select().from(merchantWallets)
        .where(eq(merchantWallets.tenantId, input.tenantId));
      if (!wallet) throw new TRPCError({ code: "NOT_FOUND", message: "Wallet not found" });

      const [wd] = await db.select().from(walletTransactions)
        .where(and(
          eq(walletTransactions.walletId, wallet.id),
          eq(walletTransactions.reference, input.reference),
          eq(walletTransactions.type, "withdrawal"),
        ));
      if (!wd) throw new TRPCError({ code: "NOT_FOUND", message: "Withdrawal not found" });
      const status = ((wd.metadata as Record<string, unknown> | null)?.status as string) ?? "pending";
      if (status === "paid") {
        throw new TRPCError({ code: "CONFLICT", message: "Withdrawal already paid — cannot reject or refund" });
      }
      if (status === "rejected") {
        // Idempotent no-op: funds were already restored exactly once.
        return { success: true, reference: input.reference, status: "rejected" as const, refunded: false, duplicate: true };
      }

      const amount = parseFloat(wd.amount);
      const reversalRef = `${input.reference}:reversal`;
      try {
        await db.transaction(async (tx) => {
          // Atomic pending→rejected claim — only one concurrent reject wins
          // (the status='pending' predicate is part of the WHERE, so the
          // loser's UPDATE matches zero rows even under READ COMMITTED).
          const claimed = await tx
            .update(walletTransactions)
            .set({
              metadata: {
                ...((wd.metadata as Record<string, unknown> | null) ?? {}),
                status: "rejected",
                rejectedBy: String(ctx.user.id),
                rejectedAt: new Date().toISOString(),
                rejectionReason: input.reason ?? null,
              },
            })
            .where(and(
              eq(walletTransactions.id, wd.id),
              eq(walletTransactions.type, "withdrawal"),
              sql`${walletTransactions.metadata}->>'status' = 'pending'`,
            ))
            .returning({ id: walletTransactions.id });
          if (claimed.length === 0) throw new WalletWithdrawalDuplicateError();

          // Compensating refund entry — idempotent via wallet_tx_wallet_ref_uniq.
          const bal = await lockWalletRow(tx, wallet.id);
          await tx.insert(walletTransactions).values({
            id: crypto.randomUUID(),
            walletId: wallet.id,
            tenantId: input.tenantId,
            type: "escrow_refund",
            amount: amount.toFixed(2),
            balanceBefore: bal.availableBalance.toFixed(2),
            balanceAfter: (bal.availableBalance + amount).toFixed(2),
            currency: bal.currency,
            description: `Withdrawal ${input.reference} rejected — funds restored${input.reason ? `: ${input.reason}` : ""}`,
            reference: reversalRef,
            metadata: { status: "reversed", reversalOf: input.reference },
            createdAt: new Date(),
          });
          // Wallet row is locked (FOR UPDATE above) — plain read-modify-write.
          await tx.update(merchantWallets).set({
            availableBalance: (bal.availableBalance + amount).toFixed(2),
            totalWithdrawn: Math.max(0, parseFloat(String(wallet.totalWithdrawn ?? "0")) - amount).toFixed(2),
            updatedAt: new Date(),
          }).where(eq(merchantWallets.id, wallet.id));
        });
      } catch (err: any) {
        if (err instanceof WalletWithdrawalDuplicateError || isWalletRefUniqueViolation(err)) {
          // Lost the race (or replay): the reversal already happened once.
          return { success: true, reference: input.reference, status: "rejected" as const, refunded: false, duplicate: true };
        }
        throw err;
      }

      await writeAuditLog({
        actorId: String(ctx.user.id),
        actorRole: ctx.user.role,
        action: "wallet.withdrawal_rejected",
        entityType: "merchant_wallet",
        entityId: wallet.id,
        tenantId: input.tenantId,
        summary: `Withdrawal ${input.reference} rejected; ₦${amount.toFixed(2)} restored to available balance`,
        after: { reference: input.reference, amount, status: "rejected", reason: input.reason ?? null },
      });

      return { success: true, reference: input.reference, status: "rejected" as const, refunded: true, duplicate: false };
    }),

  // Platform-wide wallet stats (aggregates across ALL tenants — admin only)
  getStats: adminProcedure.query(async () => {
    const db = await getDb();
    if (!db) return null;
    const [stats] = await db.select({
      totalWallets: sql<number>`count(*)::int`,
      totalAvailable: sql<string>`coalesce(sum(available_balance::numeric), 0)::text`,
      totalEscrow: sql<string>`coalesce(sum(escrow_balance::numeric), 0)::text`,
      totalEarned: sql<string>`coalesce(sum(total_earned::numeric), 0)::text`,
    }).from(merchantWallets);
    return stats;
  }),

  /** Export full wallet ledger as CSV string */
  exportLedgerCsv: protectedProcedure
    .input(z.object({
      tenantId: z.string(),
      startDate: z.string().optional(),
      endDate: z.string().optional(),
    }))
    .query(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new Error("DB unavailable");
      assertTenantAccess(ctx.user, input.tenantId);
      const [wallet] = await db.select().from(merchantWallets)
        .where(eq(merchantWallets.tenantId, input.tenantId));
      if (!wallet) return { csv: "", filename: "ledger.csv", rowCount: 0 };

      const conditions: any[] = [eq(walletTransactions.walletId, wallet.id)];
      if (input.startDate) {
        conditions.push(gte(walletTransactions.createdAt, new Date(input.startDate)));
      }
      if (input.endDate) {
        const end = new Date(input.endDate);
        end.setHours(23, 59, 59, 999);
        conditions.push(lte(walletTransactions.createdAt, end));
      }
      const txs = await db.select().from(walletTransactions)
        .where(and(...conditions))
        .orderBy(desc(walletTransactions.createdAt));
      const header = ["Date", "Type", "Amount (NGN)", "Balance After (NGN)", "Reference", "Order ID", "Description"].join(",");
      const rows = txs.map((t) => [
        new Date(t.createdAt).toISOString(),
        t.type,
        t.amount,
        t.balanceAfter ?? "",
        t.reference ?? "",
        t.orderId ?? "",
        `"${(t.description ?? "").replace(/"/g, '""')}"`,
      ].join(","));

      const csv = [header, ...rows].join("\n");
      const dateTag = input.startDate && input.endDate
        ? `${input.startDate}_to_${input.endDate}`
        : new Date().toISOString().slice(0, 10);
      const filename = `wallet_ledger_${input.tenantId.slice(0, 8)}_${dateTag}.csv`;
      return { csv, filename, rowCount: txs.length };
    }),
  // Top up / deposit funds into a merchant wallet.
  // Creates a REAL payment_intent via the configured provider (same pattern as
  // payment.ts initiate). The wallet is NOT credited here — credit only happens
  // after the provider callback confirms the payment (payment intent → completed,
  // reconciled via metadata.type = "wallet_topup" + metadata.walletId).
  topUp: protectedProcedure
    .input(z.object({
      tenantId: z.string(),
      amount: z.number().positive(),
      note: z.string().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      assertTenantAccess(ctx.user, input.tenantId);
      const wallet = await getOrCreateWallet(db, input.tenantId, "psp");

      // A real top-up requires a configured payment provider — never fake success.
      const provider: "paystack" | "flutterwave" | null = ENV.flwSecretKey
        ? "flutterwave"
        : ENV.paystackSecretKey
          ? "paystack"
          : null;
      if (!provider) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message:
            "No payment provider configured (set PAYSTACK_SECRET_KEY or FLW_SECRET_KEY). " +
            "Wallet top-up cannot be initiated without a real provider.",
        });
      }

      const paymentIntentId = crypto.randomUUID();
      // AF-07: timestamp + tenant alone collides for two top-ups in the same
      // millisecond (providerPaymentId is not unique); add the intent id.
      const ref = `TOPUP-${Date.now()}-${input.tenantId.slice(0, 6).toUpperCase()}-${paymentIntentId.slice(0, 8).toUpperCase()}`;
      const baseMetadata: Record<string, unknown> = {
        type: "wallet_topup",
        walletId: wallet.id,
        note: input.note ?? null,
      };

      // payment_intents.orderId / customerId are NOT NULL. A top-up has no order
      // and the merchant funds their own wallet, so we scope by wallet/tenant id.
      await db.insert(paymentIntents).values({
        id: paymentIntentId,
        tenantId: input.tenantId,
        orderId: wallet.id,
        customerId: input.tenantId,
        amount: input.amount.toFixed(2),
        currency: wallet.currency ?? "NGN",
        provider,
        status: "pending",
        providerPaymentId: ref,
        idempotencyKey: `wallet-topup:${ref}`,
        metadata: baseMetadata,
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      // Initialize the transaction with the provider to get a real payment URL.
      let paymentUrl: string | null = null;
      try {
        if (provider === "paystack") {
          const psRes = await fetch("https://api.paystack.co/transaction/initialize", {
            method: "POST",
            headers: { Authorization: `Bearer ${ENV.paystackSecretKey}`, "Content-Type": "application/json" },
            body: JSON.stringify({
              email: `wallet-${input.tenantId.replace(/[^a-zA-Z0-9]/g, "")}@wa-app.newfire.app`,
              amount: Math.round(input.amount * 100),
              currency: wallet.currency ?? "NGN",
              reference: ref,
              metadata: { payment_intent_id: paymentIntentId, tenant_id: input.tenantId, type: "wallet_topup" },
              // No such route as /api/webhooks/paystack/callback exists — that's
              // the server-to-server webhook path, not a browser redirect target.
              // Send the merchant back to their wallet page in the tenant portal;
              // the webhook (above) is what actually credits the balance.
              callback_url: `${ENV.appUrl}/tenant-portal/portal/wallet`,
            }),
            signal: AbortSignal.timeout(10000),
          });
          if (!psRes.ok) throw new Error(`Paystack initialization failed: ${await psRes.text()}`);
          const psData = await psRes.json() as { status: boolean; data: { authorization_url: string } };
          if (!psData.status) throw new Error("Paystack returned status=false");
          paymentUrl = psData.data.authorization_url;
        } else {
          const fwRes = await fetch("https://api.flutterwave.com/v3/payments", {
            method: "POST",
            headers: { Authorization: `Bearer ${ENV.flwSecretKey}`, "Content-Type": "application/json" },
            body: JSON.stringify({
              tx_ref: ref,
              amount: input.amount,
              currency: wallet.currency ?? "NGN",
              // Same fix as the Paystack branch above — no such webhook-path
              // route exists; redirect the merchant to their wallet page.
              redirect_url: `${ENV.appUrl}/tenant-portal/portal/wallet`,
              customer: { email: `wallet-${input.tenantId.replace(/[^a-zA-Z0-9]/g, "")}@wa-app.newfire.app` },
              meta: { payment_intent_id: paymentIntentId, tenant_id: input.tenantId, type: "wallet_topup" },
            }),
            signal: AbortSignal.timeout(10000),
          });
          if (!fwRes.ok) throw new Error(`Flutterwave initialization failed: ${await fwRes.text()}`);
          const fwData = await fwRes.json() as { status: string; data: { link: string } };
          paymentUrl = fwData.data.link;
        }
      } catch (err: any) {
        // Mark the intent failed — never leave a pending intent for a top-up
        // that was never initialized with the provider.
        await db.update(paymentIntents)
          .set({ status: "failed", failureReason: err.message, updatedAt: new Date() })
          .where(eq(paymentIntents.id, paymentIntentId));
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: `Wallet top-up initiation failed: ${err.message}`,
        });
      }

      await db.update(paymentIntents)
        .set({ metadata: { ...baseMetadata, paymentUrl }, updatedAt: new Date() })
        .where(eq(paymentIntents.id, paymentIntentId));

      // Wallet credit remains PENDING until the provider webhook confirms payment.
      return {
        success: true,
        reference: ref,
        amount: input.amount,
        paymentIntentId,
        paymentUrl,
        status: "pending",
      };
    }),

  /**
   * Reconcile wallet top-ups: find completed payment intents with
   * metadata.type = "wallet_topup" that have not been credited yet and credit
   * them. Idempotent (creditWalletTopUp claims each intent atomically via
   * metadata.creditedAt), so it is safe to run on a schedule. Admin/system only.
   */
  reconcileTopUps: adminProcedure
    .input(z.object({ limit: z.number().int().min(1).max(500).default(100) }).optional())
    .mutation(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
      const rows = await db.execute(sql`
        SELECT id FROM payment_intents
        WHERE status = 'completed'
          AND metadata->>'type' = 'wallet_topup'
          AND metadata->>'walletId' IS NOT NULL
          AND metadata->>'creditedAt' IS NULL
        ORDER BY "createdAt" ASC
        LIMIT ${input?.limit ?? 100}
      `);
      const pending = rows as unknown as { id: string }[];
      let credited = 0;
      const errors: { id: string; error: string }[] = [];
      for (const row of pending) {
        try {
          const r = await creditWalletTopUp(db, row.id);
          if (r.credited) credited++;
        } catch (err) {
          errors.push({ id: row.id, error: err instanceof Error ? err.message : String(err) });
        }
      }
      return { scanned: pending.length, credited, errors };
    }),
});

// ─── Timeline Attachments Router ─────────────────────────────────────────────
export const timelineAttachmentRouter = router({

  add: protectedProcedure
    .input(z.object({
      escrowId: z.string(),
      eventId: z.string(),
      attachmentType: z.enum(["document", "note"]).default("note"),
      fileBase64: z.string().optional(),
      filename: z.string().optional(),
      mimeType: z.string().optional(),
      note: z.string().optional(),
      // Accepted for backwards compatibility but IGNORED — the uploader
      // identity is always derived from the authenticated session.
      uploadedBy: z.string().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new Error("DB unavailable");
      // Tenant isolation: attachments may only be added to the caller's own
      // tenant's escrows.
      const [escrow] = await db.select().from(escrowTransactions)
        .where(eq(escrowTransactions.id, input.escrowId));
      if (!escrow) throw new TRPCError({ code: "NOT_FOUND", message: "Escrow not found" });
      assertTenantAccess(ctx.user, escrow.tenantId);
      const uploadedBy = ctx.user.name ?? ctx.user.email ?? String(ctx.user.id);
      let fileUrl: string | undefined;
      let fileKey: string | undefined;
      if (input.attachmentType === "document" && input.fileBase64 && input.filename) {
        const buffer = Buffer.from(input.fileBase64, "base64");
        // Strip any path components from the client-supplied filename so the
        // storage key can never escape its escrow-scoped prefix.
        const safeFilename = input.filename.replace(/[/\\]/g, "_").replace(/^\.+/, "_").slice(0, 255);
        const key = `escrow-attachments/${input.escrowId}/${input.eventId}/${Date.now()}-${safeFilename}`;
        const result = await storagePut(key, buffer, input.mimeType ?? "application/octet-stream");
        fileUrl = result.url;
        fileKey = result.key;
      }
      const id = crypto.randomUUID();
      await db.insert(escrowTimelineAttachments).values({
        id, escrowId: input.escrowId, eventId: input.eventId,
        attachmentType: input.attachmentType,
        fileUrl, fileKey, filename: input.filename, mimeType: input.mimeType,
        note: input.note, uploadedBy, createdAt: new Date(),
      });
      const [created] = await db.select().from(escrowTimelineAttachments)
        .where(eq(escrowTimelineAttachments.id, id));
      return created!;
    }),

  list: protectedProcedure
    .input(z.object({
      escrowId: z.string(),
      eventId: z.string().optional(),
    }))
    .query(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) return [];
      // Tenant isolation: attachments may only be read for the caller's own
      // tenant's escrows.
      const [escrow] = await db.select().from(escrowTransactions)
        .where(eq(escrowTransactions.id, input.escrowId));
      if (!escrow) return [];
      assertTenantAccess(ctx.user, escrow.tenantId);
      const conditions: any[] = [eq(escrowTimelineAttachments.escrowId, input.escrowId)];
      if (input.eventId) conditions.push(eq(escrowTimelineAttachments.eventId, input.eventId));
      return db.select().from(escrowTimelineAttachments)
        .where(and(...conditions))
        .orderBy(escrowTimelineAttachments.createdAt);
    }),
});

// === W30 escrow-lifecycle ===

// === W31 approvals (Coder C) ===
// Withdrawal approval executor: registered with the W31 approvals service so
// approvals.approve of a 'withdrawal' request re-invokes THIS router's
// requestWithdrawal (the existing, locked escrow withdrawal path) as the
// original requester, with the SAME idempotency reference parked in
// approval.metadata.reference. approvalId marks the execution leg: the
// approval + step-up gates were satisfied exactly once at decision time.
// Executor-map contract for the merger — vendor_bill_payment (Coder A) and
// scheduled_payment (Coder B) register their own executors in THEIR owning
// router files under the same pattern; see server/services/approvals.ts.
import { registerApprovalExecutor } from "../services/approvals";

registerApprovalExecutor("withdrawal", async ({ approval, db }) => {
  const meta = (approval.metadata as Record<string, unknown> | null) ?? {};
  const reference = typeof meta.reference === "string"
    ? meta.reference
    : `WD-APR-${approval.id.slice(0, 8).toUpperCase()}`;
  const uid = Number(approval.requestedBy);
  if (!Number.isFinite(uid)) {
    return { ok: false, detail: `requester ${approval.requestedBy} is not a user id` };
  }
  const [u] = await db.select().from(users).where(eq(users.id, uid));
  if (!u) return { ok: false, detail: `requester user ${uid} no longer exists` };
  // Replay as the requester: moneyProcedure re-checks their membership role
  // at execution time — a demoted requester's approved withdrawal fails
  // honestly instead of executing on stale authority.
  const caller = walletRouter.createCaller({
    user: { ...u, tenantId: approval.tenantId },
    req: { protocol: "http", headers: {} },
    res: { clearCookie: () => {} },
  } as any);
  const res = await caller.requestWithdrawal({
    tenantId: approval.tenantId,
    amount: approval.amountCents / 100,
    reference,
    approvalId: approval.id,
  });
  if (!res.success || res.status === "pending_approval") {
    return { ok: false, reference: res.reference, detail: `unexpected withdrawal replay status ${res.status}` };
  }
  return { ok: true, reference: res.reference, detail: `withdrawal ${res.status}` };
});
// === END W31 approvals ===
