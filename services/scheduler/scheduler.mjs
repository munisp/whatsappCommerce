#!/usr/bin/env node
/**
 * W30 cron scheduler (V3#3) — invokes the platform's /api/scheduled/* routes
 * on their documented cadences with a locally-signed cron JWT (CRON_JWT).
 *
 * Modes:
 *   node scheduler.mjs                      daemon: ticks every TICK_MS and
 *                                           fires routes whose interval elapsed
 *   node scheduler.mjs --once <path>        invoke a single route and exit
 *                                           (used by k8s CronJob objects)
 *   node scheduler.mjs --list               print the allowlist and exit 0
 *
 * Env:
 *   PLATFORM_URL   default http://platform:3000
 *   CRON_JWT       HS256 shared secret (REQUIRED — process exits non-zero
 *                  without it; the platform rejects cron tokens when unset)
 *   TICK_MS        daemon tick granularity (default 15000; min 1000)
 *
 * The allowlist below is the SINGLE source of truth for route cadences —
 * keep it in sync with server/_core/index.ts (J178 asserts parity).
 */
import { createHmac, randomBytes } from "node:crypto";

// === W34 otel-core ===
// OTel-lite trace injector: each cron fire carries a W3C `traceparent` header
// so the platform's cron route span links back to the scheduler fire. When
// TRACEPARENT is set (k8s CronJob / external tracer), its trace id is reused
// as the parent; otherwise a fresh root traceparent is generated per fire.
// Zero dependencies, fail-open (a malformed TRACEPARENT falls back to fresh).
export function makeTraceparent() {
  const parent = (process.env.TRACEPARENT ?? "").trim();
  const m = /^00-([0-9a-f]{32})-[0-9a-f]{16}-[0-9a-f]{2}$/.exec(parent);
  const traceId = m ? m[1] : randomBytes(16).toString("hex");
  const spanId = randomBytes(8).toString("hex");
  return `00-${traceId}-${spanId}-01`;
}
// === END W34 otel-core ===


const PLATFORM_URL = (process.env.PLATFORM_URL ?? "http://platform:3000").replace(/\/$/, "");
const CRON_JWT = (process.env.CRON_JWT ?? "").trim();
const TICK_MS = Math.max(1000, parseInt(process.env.TICK_MS ?? "15000", 10));

/**
 * Every /api/scheduled/* route registered in server/_core/index.ts, with its
 * cadence in minutes (daily = 1440). Cadences mirror the manus-heartbeat
 * comments in index.ts; undocumented routes get a conservative interval
 * matching their handler semantics (per-minute sweeps stay per-minute).
 */
export const SCHEDULE = [
  { path: "/api/scheduled/cart-recovery", intervalMin: 10 },
  { path: "/api/scheduled/bookkeeping-digests", intervalMin: 1440 },
  { path: "/api/scheduled/odoo-sync", intervalMin: 1440 },
  { path: "/api/scheduled/credit-loan-repayment", intervalMin: 10 },
  // === W56 credit ===
  { path: "/api/scheduled/credit-score-refresh", intervalMin: 360 },
  { path: "/api/scheduled/bureau-report", intervalMin: 15 },
  // === END W56 credit ===
  { path: "/api/scheduled/wa-send-retry", intervalMin: 5 },
  { path: "/api/scheduled/psp-confirm-retry", intervalMin: 5 },
  // === W61 dataloss === telegram retry invoker (was orphaned), SMS retry
  // sweep, DLQ drain/replay, fluvio_event_log processor sweep.
  { path: "/api/scheduled/telegram-send-retry", intervalMin: 5 },
  { path: "/api/scheduled/sms-retry", intervalMin: 10 },
  { path: "/api/scheduled/dlq-drain", intervalMin: 10 },
  { path: "/api/scheduled/fluvio-event-sweep", intervalMin: 15 },
  // === END W61 dataloss ===
  // === W62 findings === F9 email_outbox retry sweep.
  { path: "/api/scheduled/email-send-retry", intervalMin: 5 },
  // === W64 intelligence === R9 proactive push ops sweep (hourly) + R1
  // nightly co-purchase pair refresh.
  { path: "/api/scheduled/proactive-nudges", intervalMin: 60 },
  { path: "/api/scheduled/recs-refresh", intervalMin: 1440 },
  // === END W64 intelligence ===
  // === W66 learning === R8 incremental lakehouse export (nightly), R6
  // restock/buyer-reorder sweep (daily), R8(d) zero-result demand digest
  // (fires daily; ISO-week claim sends at most one digest per week).
  { path: "/api/scheduled/lakehouse-export", intervalMin: 1440 },
  { path: "/api/scheduled/restock-sweep", intervalMin: 1440 },
  { path: "/api/scheduled/demand-digest", intervalMin: 1440 },
  // === END W66 learning ===
  // F14: the two /api/cron/* platform-ops sweeps are scheduler-invoked too
  // (they verify the same cron JWT). Previously they had NO production
  // invoker at all — no allowlist entry and no k8s CronJob (audit W61
  // backend-notes #14). J178's scheduledRoutes() regex was extended to
  // cover /api/cron/* so parity stays enforced.
  { path: "/api/cron/webhook-dedupe-sweep", intervalMin: 1440 },
  { path: "/api/cron/orphan-tenant-sweep", intervalMin: 1440 },
  // === END W62 findings ===
  { path: "/api/scheduled/inventory-sync", intervalMin: 5 },
  { path: "/api/scheduled/reconciliation-alert", intervalMin: 60 },
  { path: "/api/scheduled/forecast-snapshot", intervalMin: 1440 },
  { path: "/api/scheduled/leaderboard-top3", intervalMin: 1440 },
  { path: "/api/scheduled/escrow-auto-confirm", intervalMin: 10 },
  // === W45 money-intents (Coder B2, PAY-24): stale transfer sweep ===
  { path: "/api/scheduled/transfer-sweep", intervalMin: 10 },
  // === END W45 money-intents ===
  { path: "/api/scheduled/float-income", intervalMin: 1440 },
  { path: "/api/scheduled/sla-scan", intervalMin: 15 },
  { path: "/api/scheduled/broadcast-scheduler", intervalMin: 1 },
  { path: "/api/scheduled/journey-tick", intervalMin: 1 },
  { path: "/api/scheduled/journey-orchestrate-tick", intervalMin: 1 },
  { path: "/api/scheduled/lead-model-tick", intervalMin: 60 },
  { path: "/api/scheduled/pd-model-tick", intervalMin: 60 },
  { path: "/api/scheduled/uplift-model-tick", intervalMin: 60 },
  { path: "/api/scheduled/bandit-reward-tick", intervalMin: 15 },
  { path: "/api/scheduled/broadcast-dispatch", intervalMin: 1 },
  { path: "/api/scheduled/window-expiry-check", intervalMin: 15 },
  { path: "/api/scheduled/wa-quality-refresh", intervalMin: 1440 },
  { path: "/api/scheduled/wa-media-download", intervalMin: 5 },
  { path: "/api/scheduled/wa-webhook-retry", intervalMin: 2 },
  { path: "/api/scheduled/inventory-reservation-sweep", intervalMin: 1 },
  // === W46 inventory-depth (ORD-21): daily batch expiry alert sweep ===
  { path: "/api/scheduled/inventory-expiry-sweep", intervalMin: 1440 },
  // === END W46 inventory-depth ===
  { path: "/api/scheduled/integration-outbox-dispatch", intervalMin: 1 },
  { path: "/api/scheduled/odoo-inventory-sync", intervalMin: 10 },
  { path: "/api/scheduled/medusa-catalog-sync", intervalMin: 30 },
  { path: "/api/scheduled/nightly-finetune", intervalMin: 1440 },
  { path: "/api/scheduled/ab-test-metrics", intervalMin: 30 },
  { path: "/api/scheduled/drift-alert", intervalMin: 360 },
  { path: "/api/scheduled/delivery-summary", intervalMin: 1440 },
  { path: "/api/scheduled/hermes-po-expiry", intervalMin: 60 },
  { path: "/api/scheduled/hermes-health-snapshot", intervalMin: 5 },
  // Monthly subscription invoicing (cron "0 0 1 1 * *" ≈ every 30 days).
  { path: "/api/scheduled/generate-invoices", intervalMin: 43200 },
  // === W31 scheduled payments === claim-before-send execution + T-1 reminders.
  { path: "/api/scheduled/execute-payments", intervalMin: 5 },
  // === END W31 scheduled payments ===
  // === W31 approvals (Coder C) ===
  { path: "/api/scheduled/approvals-expiry", intervalMin: 15 },
  // === END W31 approvals ===
  // === W31 AR reminders === daily overdue sweep + polite WA pay reminders.
  { path: "/api/scheduled/ar-reminders", intervalMin: 1440 },
  // === W32 installment due === daily pay-over-time installment capture +
  // honest overdue dunning (see server/services/payOverTime.ts).
  { path: "/api/scheduled/installment-due", intervalMin: 1440 },
  // === END W32 installment due ===
  // === W45 money-ledger === payment outbox worker (Mojaloop FX + TigerBeetle
  // PoT legs) + FX fulfil/error poller (PAY-16/18; server/services/paymentOutbox.ts).
  { path: "/api/scheduled/payment-outbox", intervalMin: 5 },
  // === END W45 money-ledger ===
  // === W60 persistence === durable Medusa promo outbox sweeper (W60-A #2;
  // server/services/medusaPromoSync.ts sweepMedusaPromoOutbox).
  { path: "/api/scheduled/medusa-promo-outbox", intervalMin: 5 },
  // === END W60 persistence ===
  // === W32 recurring === daily recurring bills / auto-pay sweep.
  { path: "/api/scheduled/recurring-run", intervalMin: 1440 },
  // === END W32 recurring ===
  // === W44 deposits-subs-digital (Coder C) === hourly subscription
  // auto-billing tick (see server/services/subscriptions.ts).
  { path: "/api/scheduled/subscription-billing", intervalMin: 60 },
  // === END W44 deposits-subs-digital ===
  // === W46 privacy-consent (TEN-22) === hourly KYB review-queue SLA sweep
  // (escalation + breach alerts; see server/services/kybSla.ts).
  { path: "/api/scheduled/kyb-sla-sweep", intervalMin: 60 },
  // === END W46 privacy-consent ===
  // === W33 forecast === weekly cash-flow forecast snapshot sweep.
  { path: "/api/scheduled/cashflow-forecast", intervalMin: 10080 },
  // === END W33 forecast ===
  // === W40 Coder B (TEN-5) === retry tombstoned KYC S3 scan deletions (30 min).
  { path: "/api/scheduled/kyc-erasure-sweep", intervalMin: 30 },
  // === END W40 Coder B (TEN-5) ===
  // === W40 Coder B (TEN-8) === daily KYB periodic sanctions re-screen.
  { path: "/api/scheduled/kyb-rescreen", intervalMin: 1440 },
  // === END W40 Coder B (TEN-8) ===
  // === W46 kyc (Coder A, TEN-6) === hourly KYC/KYB expiry sweep + re-verification notify.
  { path: "/api/scheduled/kyc-expiry-sweep", intervalMin: 60 },
  // === END W46 kyc ===
  // === W44 preorders-offers (Coder B) === pre-order availability flip (5 min) + offer expiry (30 min).
  { path: "/api/scheduled/preorders-due", intervalMin: 5 },
  { path: "/api/scheduled/offers-expire", intervalMin: 30 },
  // === END W44 preorders-offers ===
  // === W45 money-scheduled (Coder B1) === PAY-21 dispute merchant-response
  // deadline sweep: escalate past deadline, buyer-favour auto-resolve after grace.
  { path: "/api/scheduled/dispute-deadline-sweep", intervalMin: 15 },
  // === END W45 money-scheduled ===
  // === W46 uc-ux (Coder E) === UC-23 wishlist price-drop sweep (6h).
  { path: "/api/scheduled/wishlist-price-drop-sweep", intervalMin: 360 },
  // === END W46 uc-ux ===
  // === W46 orders-p2 (Coder G) === ORD-19 PO promise-breach alerts (6h).
  { path: "/api/scheduled/po-breach-sweep", intervalMin: 360 },
  // === END W46 orders-p2 ===
  // === W47 merger === ONB-M-18 abandoned-onboarding nudge/churn sweep (daily).
  { path: "/api/scheduled/onboarding-abandoned-sweep", intervalMin: 1440 },
  // === END W47 merger ===
  // === W54 capabilities === Consumer membership expiry sweep (hourly).
  { path: "/api/scheduled/membership-expiry", intervalMin: 60 },
  // === END W54 capabilities ===
  // === W58 statements === Monthly merchant wallet statements (cron "0 0 8 1 * *" ≈ monthly).
  { path: "/api/scheduled/monthly-statements", intervalMin: 43200 },
  // === END W58 statements ===
  // === W59 banking-pos === POS session expiry sweep (cron "0 */5 * * * *").
  { path: "/api/scheduled/pos-expiry", intervalMin: 5 },
  // === END W59 banking-pos ===
];

function b64url(buf) {
  return Buffer.from(buf).toString("base64url");
}

/**
 * Sign an HS256 cron JWT the platform accepts (server/_core/sdk.ts local
 * path). W42 (PLT-13): the token now carries a per-route `scope` claim (the
 * exact /api/scheduled/* path this token may invoke — the verifier rejects
 * it for any other route) and a unique `jti` for replay protection (the
 * platform remembers consumed jtis until exp). Lifetime stays short (300s).
 */
export function signCronToken(secret, routePath) {
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = b64url(JSON.stringify({
    openId: "cron_scheduler",
    appId: "wacommerce",
    name: "Cron Scheduler",
    task_uid: `scheduler:${routePath}`,
    scope: routePath,
    jti: randomBytes(16).toString("hex"),
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 300,
  }));
  const sig = createHmac("sha256", secret).update(`${header}.${payload}`).digest();
  return `${header}.${payload}.${b64url(sig)}`;
}

/** Invoke one scheduled route with cron auth. Returns {status, body}. */
export async function invokeRoute(path, { platformUrl = PLATFORM_URL, secret = CRON_JWT, fetchImpl = fetch } = {}) {
  if (!SCHEDULE.some((r) => r.path === path)) {
    throw new Error(`route not in scheduler allowlist: ${path}`);
  }
  if (!secret) throw new Error("CRON_JWT is not set — refusing to invoke scheduled routes unauthenticated");
  const token = signCronToken(secret, path);
  const res = await fetchImpl(`${platformUrl}${path}`, {
    method: "POST",
    // === W34 otel-core === traceparent propagation per cron fire.
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, traceparent: makeTraceparent() },
    body: "{}",
    signal: AbortSignal.timeout(120_000),
  });
  const body = await res.text();
  return { status: res.status, body };
}

async function main() {
  const args = process.argv.slice(2);
  if (args[0] === "--list") {
    for (const r of SCHEDULE) console.log(`${r.intervalMin}\t${r.path}`);
    return;
  }
  if (!CRON_JWT) {
    console.error("[scheduler] FATAL: CRON_JWT is unset — scheduled routes require cron auth. Set CRON_JWT (matching the platform) before starting.");
    process.exit(1);
  }
  if (args[0] === "--print-token") {
    // Mint a short-lived cron JWT for manual/authenticated curl invocations:
    //   curl -H "Authorization: Bearer $(node scheduler.mjs --print-token /api/scheduled/x)" ...
    const path = args[1];
    if (!SCHEDULE.some((r) => r.path === path)) {
      console.error(`[scheduler] route not in allowlist: ${path}`);
      process.exit(1);
    }
    process.stdout.write(signCronToken(CRON_JWT, path));
    return;
  }
  if (args[0] === "--once") {
    const path = args[1];
    const { status, body } = await invokeRoute(path);
    console.log(`[scheduler] ${path} → ${status} ${body.slice(0, 300)}`);
    process.exit(status >= 200 && status < 300 ? 0 : 1);
  }
  // Daemon mode
  // ONLY_ROUTES (comma-separated paths or route names) runs just those jobs —
  // for switching jobs on deliberately, a few at a time. Unset = every route.
  const only = (process.env.ONLY_ROUTES ?? "").split(",").map((x) => x.trim()).filter(Boolean)
    .map((x) => (x.startsWith("/") ? x : `/api/scheduled/${x}`));
  const unknown = only.filter((x) => !SCHEDULE.some((r) => r.path === x));
  if (unknown.length) { console.error(`[scheduler] ONLY_ROUTES names unknown routes: ${unknown.join(", ")}`); process.exit(1); }
  const active = only.length ? SCHEDULE.filter((r) => only.includes(r.path)) : SCHEDULE;
  console.log(`[scheduler] starting; ${active.length} of ${SCHEDULE.length} routes, tick=${TICK_MS}ms, target=${PLATFORM_URL}`);
  for (const r of active) console.log(`[scheduler]   every ${r.intervalMin} min  ${r.path}`);
  const lastRun = new Map();
  const tick = async () => {
    const now = Date.now();
    for (const r of active) {
      const due = now - (lastRun.get(r.path) ?? 0) >= r.intervalMin * 60_000;
      if (!due) continue;
      lastRun.set(r.path, now);
      try {
        const { status, body } = await invokeRoute(r.path);
        if (status >= 400) console.warn(`[scheduler] ${r.path} → ${status} ${body.slice(0, 200)}`);
        else console.log(`[scheduler] ${r.path} → ${status}`);
      } catch (e) {
        console.warn(`[scheduler] ${r.path} failed: ${e?.message ?? e}`);
      }
    }
  };
  await tick();
  setInterval(tick, TICK_MS).unref?.();
  // Keep alive
  setInterval(() => {}, 1 << 30);
}

const isMain = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (isMain) main().catch((e) => { console.error("[scheduler] fatal:", e); process.exit(1); });
