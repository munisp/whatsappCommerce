//! Ledger Bridge — CANONICAL two-phase financial accounting bridge to TigerBeetle.
//!
//! This is the canonical ledger bridge. `services/ledger-bridge` is a thin
//! compatibility shim that proxies to this service.
//!
//! Architecture:
//!   - Accepts reserve/commit/void/transfer/reverse requests from the platform
//!   - Persists transfer records to PostgreSQL (ledger_transfers table, created
//!     automatically at startup) for idempotent replay and reversals
//!   - Forwards actual accounting to TigerBeetle via a TigerBeetle HTTP sidecar
//!     (TIGERBEETLE_ADDRESS, default tigerbeetle:3000). Native TigerBeetle speaks
//!     a binary protocol; this bridge targets an HTTP sidecar/REST bridge that
//!     fronts the cluster.
//!   - When TigerBeetle is unreachable, requests fail with 503 SERVICE_UNAVAILABLE.
//!     An in-memory ledger exists ONLY for local development and must be enabled
//!     explicitly with LEDGER_ALLOW_INMEMORY=true. It never pre-funds accounts.
//!
//! Money handling:
//!   - All ledger amounts are INTEGER MINOR UNITS (e.g. kobo, cents) end-to-end.
//!   - f64 is accepted only at the JSON edge and converted with explicit
//!     round-half-up (f64::round, which rounds half away from zero and therefore
//!     half-up for the positive amounts accepted here). Truncating casts such as
//!     `(amount * 100.0) as u64` are forbidden on this code path.
//!
//! Account handling:
//!   - Account ids must be explicit TigerBeetle account identifiers: a decimal
//!     u128 string, a 32-character hex string, or a canonical UUID. There is NO
//!     silent fallback account — unknown account ids are rejected with 400.
//!
//! Pending transfers:
//!   - Pending (two-phase) transfers are created with a non-zero timeout
//!     (PENDING_TIMEOUT_SECS, default 900s) so TigerBeetle auto-voids orphaned
//!     reservations instead of locking funds forever.
//!
//! Endpoints:
//!   GET  /health                    — liveness (process alive; always 200)
//!   GET  /health/ready              — readiness (TigerBeetle + Postgres reachable; 503 if not)
//!   GET  /balance/:account_id       — get account balance (integer minor units)
//!   GET  /ledger/balances           — list all balances (dev in-memory only)
//!   POST /transfer                  — canonical 2-phase pending transfer
//!                                     {debit_account_id, credit_account_id,
//!                                      amount (minor units), ledger, code,
//!                                      idempotency_key?} — idempotent on key
//!   POST /ledger/reserve            — reserve funds (pending transfer, major units)
//!   POST /ledger/commit             — commit a pending transfer
//!   POST /ledger/void               — void a pending transfer
//!   POST /ledger/reverse            — compensating reversal of a committed transfer
//!   POST /accounts/provision        — provision a new TigerBeetle account

use anyhow::Result;
use axum::{
    extract::{Path, Request, State},
    http::StatusCode,
    middleware::{self, Next},
    response::{IntoResponse, Json, Response},
    routing::{get, post},
    Router,
};
use chrono::Utc;
use dashmap::DashMap;
use deadpool_postgres::{Config as PgConfig, Pool, Runtime};
use serde::{Deserialize, Serialize};
use std::{env, sync::Arc};
use tokio::signal;
use tracing::{error, info, warn};
use uuid::Uuid;

// ─── Config ───────────────────────────────────────────────────────────────────

struct Config {
    port: u16,
    database_url: String,
    tigerbeetle_address: String,
    tigerbeetle_cluster_id: u32,
    allow_inmemory: bool,
    /// Timeout (seconds) applied to every pending transfer. After this period
    /// TigerBeetle automatically voids the pending transfer, so an abandoned
    /// reservation can never lock funds forever.
    pending_timeout_secs: u32,
    /// Explicit platform escrow account (credit side of /ledger/reserve).
    /// Must be a valid account id (decimal u128 / 32-hex / UUID). Required for
    /// the TigerBeetle path; the dev in-memory ledger does not need it.
    platform_escrow_account: Option<u128>,
    /// QA-038: shared secret every mutating/reading call (not /health, /health/ready) must present via
    /// X-Internal-Api-Key (X-Internal-Token / X-Api-Key also accepted, matching the Go/TS services' header
    /// names). Empty = unauthenticated, same fail-open-with-a-warning posture as server's internalProcedure
    /// and gateway's InternalTokenAuth, so this can be rolled out without an instant outage: deploy this
    /// code with the secret unset, deploy callers that send it, THEN set the secret to start enforcing.
    internal_api_key: String,
    /// QA-039: REQUIRE_INTERNAL_API_KEY=true makes an unset/empty INTERNAL_API_KEY a startup failure instead of an
    /// open service (see `key_posture`). Set in the k8s manifest; left off for dev and the e2e stack.
    require_internal_api_key: bool,
}

/// A secret that is only whitespace is no secret: treat it as unset, so `is_empty()` means the same thing everywhere
/// it is asked (an empty Secret value must not be able to look "configured" to one check and "unset" to another).
fn normalize_key(raw: String) -> String {
    if raw.trim().is_empty() { String::new() } else { raw }
}

/// What the startup check decided about the auth gate.
#[derive(Debug, PartialEq)]
enum KeyPosture {
    Enforced,
    /// Unauthenticated, with a loud warning — only reachable when REQUIRE_INTERNAL_API_KEY is not set (dev, the e2e
    /// stack, or the first stage of a rollout).
    OpenWithWarning,
}

/// QA-039: fail CLOSED. A missing or empty INTERNAL_API_KEY used to mean "serve every ledger route to anyone who can
/// reach the pod"; a Deployment whose Secret was emptied (or whose env entry was dropped in a refactor) would have gone
/// quietly open. With REQUIRE_INTERNAL_API_KEY=true (set in the k8s manifest) that state now refuses to start.
fn key_posture(internal_api_key: &str, require: bool) -> Result<KeyPosture, String> {
    if !internal_api_key.is_empty() {
        Ok(KeyPosture::Enforced)
    } else if require {
        Err("REQUIRE_INTERNAL_API_KEY=true but INTERNAL_API_KEY is unset or empty — refusing to start with the ledger routes unauthenticated".into())
    } else {
        Ok(KeyPosture::OpenWithWarning)
    }
}

impl Config {
    fn from_env() -> Self {
        Self {
            port: env::var("PORT").ok().and_then(|v| v.parse().ok()).unwrap_or(8095),
            database_url: env::var("DATABASE_URL")
                .unwrap_or_else(|_| "postgres://wc_user:wc_secret@localhost:5432/whatsapp_commerce".into()),
            // Address of the TigerBeetle HTTP sidecar fronting the cluster
            // (native TigerBeetle speaks a binary protocol, not HTTP).
            tigerbeetle_address: env::var("TIGERBEETLE_ADDRESS")
                .unwrap_or_else(|_| "tigerbeetle:3000".into()),
            tigerbeetle_cluster_id: env::var("TIGERBEETLE_CLUSTER_ID")
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or(0),
            // Dev-only escape hatch: allow the in-memory ledger fallback.
            // NEVER enable in production — it is not durable and not replicated.
            allow_inmemory: env::var("LEDGER_ALLOW_INMEMORY")
                .map(|v| v == "true")
                .unwrap_or(false),
            pending_timeout_secs: env::var("PENDING_TIMEOUT_SECS")
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or(900),
            platform_escrow_account: env::var("PLATFORM_ESCROW_ACCOUNT_ID")
                .ok()
                .filter(|v| !v.trim().is_empty())
                .and_then(|v| match parse_account_id(&v) {
                    Ok(id) => Some(id),
                    Err(e) => {
                        error!("PLATFORM_ESCROW_ACCOUNT_ID is invalid: {}", e);
                        None
                    }
                }),
            internal_api_key: normalize_key(env::var("INTERNAL_API_KEY").unwrap_or_default()),
            require_internal_api_key: env::var("REQUIRE_INTERNAL_API_KEY").map(|v| v == "true").unwrap_or(false),
        }
    }
}

/// Constant-time byte comparison (no early exit on the first differing byte, which would let an attacker
/// time their way to the secret one byte at a time). No crate in the offline vendor cache does this, and it
/// is short enough to not need one — mirrors what `subtle`/Go's `crypto/subtle.ConstantTimeCompare` do.
fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() || a.is_empty() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// QA-038: ledger-bridge accepted a transfer/commit/void/reverse from ANY caller that could reach it — the
/// NetworkPolicy (QA-026) restricts WHO can reach the pod, this restricts WHAT they may be asked to do.
/// Applied to every route except /health and /health/ready, which kubelet's own probes call with no header.
async fn require_internal_key(State(state): State<AppState>, req: Request, next: Next) -> Response {
    if state.internal_api_key.is_empty() {
        // Warned once at startup (see main()); allowing through here is the "callers not updated yet" stage
        // of the rollout, not a silent permanent hole.
        return next.run(req).await;
    }
    let presented = ["x-internal-api-key", "x-internal-token", "x-api-key"]
        .iter()
        .find_map(|h| req.headers().get(*h))
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if !constant_time_eq(presented.as_bytes(), state.internal_api_key.as_bytes()) {
        // Method and path only — never the presented value. A caller that lost the header otherwise fails with
        // an error on ITS side and leaves no trace here; this is also the signal for probing.
        warn!(method = %req.method(), path = %req.uri().path(), "rejected request: missing or invalid internal API key");
        return (
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({ "error": "invalid_internal_api_key" })),
        )
            .into_response();
    }
    next.run(req).await
}

// ─── Money helpers (integer minor units only) ─────────────────────────────────

/// Convert a major-unit amount (e.g. naira) to integer minor units (e.g. kobo)
/// with explicit round-half-up. `f64::round` rounds half away from zero, which
/// is round-half-up for the strictly-positive amounts accepted here.
fn major_to_minor(amount: f64) -> Result<u64, String> {
    if !amount.is_finite() || amount <= 0.0 {
        return Err("amount must be a positive finite number".into());
    }
    let minor = (amount * 100.0).round();
    if minor <= 0.0 || minor >= u64::MAX as f64 {
        return Err("amount out of range for minor-unit conversion".into());
    }
    Ok(minor as u64)
}

/// Validate an amount that is ALREADY in integer minor units (the /transfer
/// contract). Integer-valued floats are accepted at the edge; fractional values
/// are rounded half-up defensively and anything out of range is rejected.
fn minor_units(amount: f64) -> Result<u64, String> {
    if !amount.is_finite() || amount <= 0.0 {
        return Err("amount must be a positive finite number of minor units".into());
    }
    let minor = amount.round();
    if minor <= 0.0 || minor >= u64::MAX as f64 {
        return Err("amount out of range".into());
    }
    Ok(minor as u64)
}

// ─── Account id resolution (no silent fallbacks) ──────────────────────────────

/// Resolve an explicit account identifier to a TigerBeetle u128 account id.
/// Accepted forms: decimal u128 string, 32-character hex string, or canonical
/// UUID. Anything else is rejected — there is NO silent fallback account.
fn parse_account_id(raw: &str) -> Result<u128, String> {
    let s = raw.trim();
    if s.is_empty() {
        return Err("account id is empty".into());
    }
    if let Ok(v) = s.parse::<u128>() {
        if v > 0 {
            return Ok(v);
        }
    }
    let hex: String = s.chars().filter(|c| *c != '-').collect();
    if hex.len() == 32 && hex.chars().all(|c| c.is_ascii_hexdigit()) {
        if let Ok(v) = u128::from_str_radix(&hex, 16) {
            if v > 0 {
                return Ok(v);
            }
        }
    }
    Err(format!(
        "unknown_account: {:?} is not a valid ledger account id (expected decimal u128, 32-hex, or UUID)",
        raw
    ))
}

// ─── Transfer types ───────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum TransferStatus {
    Pending,
    Committed,
    Voided,
    Reversed,
}

impl TransferStatus {
    fn as_str(&self) -> &'static str {
        match self {
            TransferStatus::Pending => "pending",
            TransferStatus::Committed => "committed",
            TransferStatus::Voided => "voided",
            TransferStatus::Reversed => "reversed",
        }
    }
}

/// Dev-only in-memory pending transfer (LEDGER_ALLOW_INMEMORY=true only).
#[derive(Debug, Clone, Serialize, Deserialize)]
struct PendingTransfer {
    id: Uuid,
    account_id: String,
    amount_minor: u64,
    currency: String,
    reference: String,
    status: TransferStatus,
    created_at: String,
    settled_at: Option<String>,
}

/// Durable record of a transfer created through this bridge. Used for
/// idempotent replays and compensating reversals on the TigerBeetle path.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct TransferRecord {
    id: Uuid,
    debit_account_id: u128,
    credit_account_id: u128,
    amount_minor: u64,
    ledger: u32,
    code: u16,
    status: TransferStatus,
    idempotency_key: Option<String>,
    reversal_of: Option<Uuid>,
    created_at: String,
    settled_at: Option<String>,
}

// ─── Request/Response types ───────────────────────────────────────────────────

#[derive(Debug, Deserialize)]
struct ReserveRequest {
    account_id: String,
    /// Major-unit amount (e.g. naira); converted to minor units round-half-up.
    amount: f64,
    currency: String,
    #[serde(rename = "ref")]
    reference: String,
    /// Optional explicit credit-side account. Defaults to the configured
    /// PLATFORM_ESCROW_ACCOUNT_ID.
    credit_account_id: Option<String>,
    /// Optional idempotency key — a replay returns the original reservation.
    idempotency_key: Option<String>,
}

#[derive(Debug, Serialize)]
struct ReserveResponse {
    pending_id: Uuid,
    status: String,
    reserved_amount_minor: u64,
    currency: String,
}

/// Canonical transfer contract (matches the TS payment client):
/// POST /transfer {debit_account_id, credit_account_id, amount, ledger, code,
/// idempotency_key}. Creates a TWO-PHASE PENDING transfer (reserve semantics);
/// settle with /ledger/commit or roll back with /ledger/void.
#[derive(Debug, Deserialize)]
struct TransferRequest {
    debit_account_id: String,
    credit_account_id: String,
    /// Amount in INTEGER MINOR UNITS (e.g. kobo/cents).
    amount: f64,
    #[serde(default = "default_ledger")]
    ledger: u32,
    #[serde(default = "default_code")]
    code: u16,
    idempotency_key: Option<String>,
    /// Post immediately instead of reserving. For legs that are not a hold on someone's money (loan
    /// funding, fee and clearing legs): a pending transfer there would silently expire and void after
    /// `pending_timeout_secs`. Default false keeps the reserve semantics existing callers rely on.
    #[serde(default)]
    single_phase: bool,
}

fn default_ledger() -> u32 { 1 }
fn default_code() -> u16 { 1 }

#[derive(Debug, Deserialize)]
struct CommitRequest {
    pending_id: Uuid,
}

#[derive(Debug, Deserialize)]
struct VoidRequest {
    pending_id: Uuid,
}

#[derive(Debug, Deserialize)]
struct ReverseRequest {
    pending_id: Uuid,
    reason: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ProvisionAccountRequest {
    tenant_id: Option<String>,
    account_type: String, // merchant | escrow | platform_fee | float | suspense
    currency: Option<String>,
}

#[derive(Debug, Serialize)]
struct ProvisionAccountResponse {
    tb_account_id: String,
    account_type: String,
    currency: String,
    ledger_id: i32,
}

// ─── TigerBeetle HTTP client ──────────────────────────────────────────────────

struct TigerBeetleClient {
    address: String,
    cluster_id: u32,
    http: reqwest::Client,
}

impl TigerBeetleClient {
    fn new(address: String, cluster_id: u32) -> Self {
        Self {
            address,
            cluster_id,
            // Fall back to a default client rather than panicking if the
            // customised builder fails (e.g. platform TLS initialisation).
            http: reqwest::Client::builder()
                .timeout(std::time::Duration::from_secs(5))
                .build()
                .unwrap_or_else(|_| reqwest::Client::new()),
        }
    }

    fn base_url(&self) -> String {
        // Native TigerBeetle speaks a binary protocol and has no HTTP API.
        // This client targets a TigerBeetle HTTP sidecar / REST bridge that
        // fronts the cluster. Format: http://<address>/api/v1
        format!("http://{}/api/v1", self.address)
    }

    /// Create an account in TigerBeetle.
    // === W35 otel ===
    #[tracing::instrument(
        name = "tigerbeetle.create_account",
        skip(self),
        fields(db.system = "tigerbeetle", tb.operation = "create_account")
    )]
    // === END W35 otel ===
    async fn create_account(&self, id: u128, ledger: u32, code: u16) -> Result<(), String> {
        let payload = serde_json::json!({
            "cluster_id": self.cluster_id,
            "accounts": [{
                "id": id.to_string(),
                "ledger": ledger,
                "code": code,
                "flags": 0,
                "debits_pending": 0,
                "debits_posted": 0,
                "credits_pending": 0,
                "credits_posted": 0,
            }]
        });
        self.send(self.http.post(format!("{}/accounts", self.base_url())).json(&payload), "create_account").await
    }

    /// Reserve funds (create a pending transfer) with an explicit timeout so
    /// orphaned reservations auto-void instead of locking funds forever.
    #[allow(clippy::too_many_arguments)]
    // === W35 otel ===
    #[tracing::instrument(
        name = "tigerbeetle.create_pending_transfer",
        skip(self),
        fields(db.system = "tigerbeetle", tb.operation = "create_pending_transfer")
    )]
    // === END W35 otel ===
    async fn create_pending_transfer(
        &self, id: u128, debit_account: u128, credit_account: u128,
        amount_minor: u64, ledger: u32, code: u16, timeout_secs: u32,
    ) -> Result<(), String> {
        let payload = serde_json::json!({
            "cluster_id": self.cluster_id,
            "transfers": [{
                "id": id.to_string(),
                "debit_account_id": debit_account.to_string(),
                "credit_account_id": credit_account.to_string(),
                "amount": amount_minor,
                "ledger": ledger,
                "code": code,
                "flags": 4, // pending flag
                "timeout": timeout_secs,
            }]
        });
        self.send(self.http.post(format!("{}/transfers", self.base_url())).json(&payload), "pending transfer").await
    }

    /// Post a pending transfer (commit).
    // === W35 otel ===
    #[tracing::instrument(
        name = "tigerbeetle.post_pending_transfer",
        skip(self),
        fields(db.system = "tigerbeetle", tb.operation = "post_pending_transfer")
    )]
    // === END W35 otel ===
    async fn post_pending_transfer(&self, pending_id: u128, post_id: u128) -> Result<(), String> {
        let payload = serde_json::json!({
            "cluster_id": self.cluster_id,
            "transfers": [{
                "id": post_id.to_string(),
                "pending_id": pending_id.to_string(),
                "flags": 8, // post_pending_transfer flag
                "amount": 0, // 0 = post full amount
            }]
        });
        self.send(self.http.post(format!("{}/transfers", self.base_url())).json(&payload), "post transfer").await
    }

    /// Void a pending transfer.
    // === W35 otel ===
    #[tracing::instrument(
        name = "tigerbeetle.void_pending_transfer",
        skip(self),
        fields(db.system = "tigerbeetle", tb.operation = "void_pending_transfer")
    )]
    // === END W35 otel ===
    async fn void_pending_transfer(&self, pending_id: u128, void_id: u128) -> Result<(), String> {
        let payload = serde_json::json!({
            "cluster_id": self.cluster_id,
            "transfers": [{
                "id": void_id.to_string(),
                "pending_id": pending_id.to_string(),
                "flags": 16, // void_pending_transfer flag
                "amount": 0,
            }]
        });
        self.send(self.http.post(format!("{}/transfers", self.base_url())).json(&payload), "void transfer").await
    }

    /// Single-phase posted transfer (used for compensating reversals).
    // === W35 otel ===
    #[tracing::instrument(
        name = "tigerbeetle.create_posted_transfer",
        skip(self),
        fields(db.system = "tigerbeetle", tb.operation = "create_posted_transfer")
    )]
    // === END W35 otel ===
    async fn create_posted_transfer(
        &self, id: u128, debit_account: u128, credit_account: u128,
        amount_minor: u64, ledger: u32, code: u16,
    ) -> Result<(), String> {
        let payload = serde_json::json!({
            "cluster_id": self.cluster_id,
            "transfers": [{
                "id": id.to_string(),
                "debit_account_id": debit_account.to_string(),
                "credit_account_id": credit_account.to_string(),
                "amount": amount_minor,
                "ledger": ledger,
                "code": code,
                "flags": 0, // posted immediately
                "timeout": 0,
            }]
        });
        self.send(self.http.post(format!("{}/transfers", self.base_url())).json(&payload), "posted transfer").await
    }

    /// Send one prepared adapter request. A 4xx is the ledger REFUSING the operation (an exhausted
    /// balance, an already-posted pending transfer, an unknown pending id...) and is returned as
    /// `TB_REJECTED <status> <code>: ...`; everything else (5xx, no answer) is an outage. Callers must
    /// not confuse the two: an outage is retried, a refusal is a business outcome.
    async fn send(&self, rb: reqwest::RequestBuilder, what: &str) -> Result<(), String> {
        match rb.send().await {
            Ok(r) if r.status().is_success() => Ok(()),
            Ok(r) => {
                let status = r.status();
                if status.is_client_error() {
                    let body = r.text().await.unwrap_or_default();
                    let code = serde_json::from_str::<serde_json::Value>(&body)
                        .ok()
                        .and_then(|v| v["error"].as_str().map(str::to_string))
                        .unwrap_or_else(|| "rejected".into());
                    Err(format!("TB_REJECTED {} {}: {} refused", status.as_u16(), code, what))
                } else {
                    Err(format!("TB {} failed: {}", what, status))
                }
            }
            Err(e) => Err(format!("TB unreachable: {}", e)),
        }
    }

    async fn health(&self) -> bool {
        self.http.get(format!("{}/health", self.base_url()))
            .send()
            .await
            .map(|r| r.status().is_success())
            .unwrap_or(false)
    }
}

// ─── Application state ────────────────────────────────────────────────────────

#[derive(Clone)]
struct AppState {
    // In-memory ledger — DEV ONLY, used solely when allow_inmemory is set.
    // Balances are integer minor units: (reserved_minor, available_minor).
    pending: Arc<DashMap<Uuid, PendingTransfer>>,
    balances: Arc<DashMap<String, (u64, u64)>>,
    // Transfer records for idempotent replay and compensating reversals.
    // === W48 sidecars (PERF-SC-13) === these maps are now a BOUNDED
    // read-through cache over PostgreSQL (the durable store) — previously they
    // grew unboundedly with lifetime transfer count (two copies per transfer:
    // map + idem index) until the pod OOMed. Eviction is FIFO insertion order
    // bounded by cap (LEDGER_MEM_CACHE_CAP, default 10_000) and TTL
    // (LEDGER_MEM_CACHE_TTL_SECS, default 3600).
    records: Arc<DashMap<Uuid, TransferRecord>>,
    idem_index: Arc<DashMap<String, Uuid>>,
    cache_order: Arc<std::sync::Mutex<std::collections::VecDeque<(Uuid, Option<String>, std::time::Instant)>>>,
    cache_cap: usize,
    cache_ttl_secs: u64,
    // PostgreSQL pool for persistence
    pg: Option<Pool>,
    // TigerBeetle client
    tb: Arc<TigerBeetleClient>,
    // LEDGER_ALLOW_INMEMORY=true — dev-mode escape hatch for the in-memory ledger
    allow_inmemory: bool,
    // Timeout applied to every pending transfer (seconds)
    pending_timeout_secs: u32,
    internal_api_key: String,
    // Explicit platform escrow account for /ledger/reserve (TigerBeetle path)
    platform_escrow_account: Option<u128>,
}

/// Structured 503 returned when the TigerBeetle ledger cannot serve the request
/// and the dev-only in-memory fallback is disabled.
fn ledger_unavailable(detail: &str) -> (StatusCode, Json<serde_json::Value>) {
    (
        StatusCode::SERVICE_UNAVAILABLE,
        Json(serde_json::json!({
            "error": "ledger_unavailable",
            "message": "TigerBeetle ledger is unreachable; refusing to fabricate a ledger result. \
                        Set LEDGER_ALLOW_INMEMORY=true only in local development to use the in-memory ledger.",
            "detail": detail,
        })),
    )
}

/// Parse the `TB_REJECTED <status> <code>: ...` string produced by TigerBeetleClient::send.
fn tb_rejection(e: &str) -> Option<(u16, &str)> {
    let rest = e.strip_prefix("TB_REJECTED ")?;
    let mut it = rest.splitn(3, ' ');
    let status: u16 = it.next()?.parse().ok()?;
    let code = it.next()?.trim_end_matches(':');
    Some((status, code))
}

/// A ledger error → HTTP answer. The ledger REFUSING an operation is a 4xx the caller has to treat as a
/// business outcome; anything else (unreachable, 5xx) is `ledger_unavailable` and is worth retrying.
fn ledger_error(e: &str) -> (StatusCode, Json<serde_json::Value>) {
    match tb_rejection(e) {
        Some((status, code)) => (
            StatusCode::from_u16(status).unwrap_or(StatusCode::CONFLICT),
            Json(serde_json::json!({ "error": "ledger_rejected", "code": code, "detail": e })),
        ),
        None => ledger_unavailable(e),
    }
}

fn bad_request(code: &str, detail: String) -> (StatusCode, Json<serde_json::Value>) {
    (StatusCode::BAD_REQUEST, Json(serde_json::json!({ "error": code, "detail": detail })))
}

/// Deterministic transfer id derived from an idempotency key, so a retry of
/// the same logical operation targets the same TigerBeetle transfer id.
fn deterministic_id(key: &str) -> Uuid {
    Uuid::new_v5(&Uuid::NAMESPACE_URL, key.as_bytes())
}

impl AppState {
    async fn new(cfg: &Config) -> Self {
        let pg = Self::connect_pg(&cfg.database_url).await;
        let tb = Arc::new(TigerBeetleClient::new(
            cfg.tigerbeetle_address.clone(),
            cfg.tigerbeetle_cluster_id,
        ));
        let state = Self {
            pending: Arc::new(DashMap::new()),
            balances: Arc::new(DashMap::new()),
            records: Arc::new(DashMap::new()),
            idem_index: Arc::new(DashMap::new()),
            cache_order: Arc::new(std::sync::Mutex::new(std::collections::VecDeque::new())),
            cache_cap: std::env::var("LEDGER_MEM_CACHE_CAP").ok().and_then(|v| v.parse().ok()).unwrap_or(10_000),
            cache_ttl_secs: std::env::var("LEDGER_MEM_CACHE_TTL_SECS").ok().and_then(|v| v.parse().ok()).unwrap_or(3600),
            pg,
            tb,
            allow_inmemory: cfg.allow_inmemory,
            pending_timeout_secs: cfg.pending_timeout_secs,
            platform_escrow_account: cfg.platform_escrow_account,
            internal_api_key: cfg.internal_api_key.clone(),
        };
        state.ensure_transfer_table().await;
        state
    }

    async fn connect_pg(url: &str) -> Option<Pool> {
        let mut pg_cfg = PgConfig::new();
        pg_cfg.url = Some(url.to_string());
        match pg_cfg.create_pool(Some(Runtime::Tokio1), tokio_postgres::NoTls) {
            Ok(pool) => {
                match pool.get().await {
                    Ok(_) => {
                        info!("PostgreSQL connected");
                        Some(pool)
                    }
                    Err(e) => {
                        warn!("PostgreSQL pool get failed: {}", e);
                        None
                    }
                }
            }
            Err(e) => {
                warn!("PostgreSQL pool creation failed: {}", e);
                None
            }
        }
    }

    /// Create the transfer-record table if it does not exist. This backs
    /// idempotent replays and compensating reversals across restarts.
    async fn ensure_transfer_table(&self) {
        let Some(ref pool) = self.pg else { return };
        let Ok(client) = pool.get().await else { return };
        if let Err(e) = client.batch_execute(
            r#"CREATE TABLE IF NOT EXISTS ledger_transfers (
                   id UUID PRIMARY KEY,
                   debit_account_id TEXT NOT NULL,
                   credit_account_id TEXT NOT NULL,
                   amount_minor BIGINT NOT NULL,
                   ledger INTEGER NOT NULL,
                   code INTEGER NOT NULL,
                   status TEXT NOT NULL,
                   idempotency_key TEXT UNIQUE,
                   reversal_of UUID,
                   created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                   settled_at TIMESTAMPTZ
               )"#,
        ).await {
            warn!("could not ensure ledger_transfers table: {}", e);
        }
    }

    /// Insert a transfer record into the bounded in-memory cache (PERF-SC-13)
    /// and evict expired/over-cap entries (FIFO order + TTL).
    fn cache_insert(&self, idem_key: Option<String>, rec: TransferRecord) {
        let id = rec.id;
        self.records.insert(id, rec);
        if let Some(k) = &idem_key {
            self.idem_index.insert(k.clone(), id);
        }
        self.cache_order
            .lock()
            .unwrap()
            .push_back((id, idem_key, std::time::Instant::now()));
        self.evict_cache();
    }

    /// Evict cache entries older than the TTL or beyond the cap. PostgreSQL
    /// remains the durable store, so eviction only costs a re-fetch.
    fn evict_cache(&self) {
        let ttl = std::time::Duration::from_secs(self.cache_ttl_secs);
        let now = std::time::Instant::now();
        let mut q = self.cache_order.lock().unwrap();
        while let Some((id, key, ts)) = q.front().cloned() {
            let expired = now.duration_since(ts) > ttl;
            let over_cap = self.records.len() > self.cache_cap;
            if !expired && !over_cap {
                break;
            }
            q.pop_front();
            self.records.remove(&id);
            if let Some(k) = key {
                self.idem_index.remove(&k);
            }
        }
    }

    /// Look up a transfer by idempotency key (memory first, then PostgreSQL).
    async fn find_by_idempotency_key(&self, key: &str) -> Option<TransferRecord> {
        if let Some(id) = self.idem_index.get(key) {
            if let Some(rec) = self.records.get(&id) {
                return Some(rec.clone());
            }
        }
        if let Some(ref pool) = self.pg {
            if let Ok(client) = pool.get().await {
                if let Ok(row) = client.query_one(
                    r#"SELECT id, debit_account_id, credit_account_id, amount_minor,
                              ledger, code, status, idempotency_key, reversal_of,
                              created_at::text, settled_at::text
                       FROM ledger_transfers WHERE idempotency_key = $1"#,
                    &[&key],
                ).await {
                    let id: Uuid = row.get(0);
                    let debit: String = row.get(1);
                    let credit: String = row.get(2);
                    let amount_minor: i64 = row.get(3);
                    let ledger: i32 = row.get(4);
                    let code: i32 = row.get(5);
                    let status: String = row.get(6);
                    let reversal_of: Option<Uuid> = row.get(8);
                    let created_at: String = row.get(9);
                    let settled_at: Option<String> = row.get(10);
                    let rec = TransferRecord {
                        id,
                        debit_account_id: debit.parse().unwrap_or(0),
                        credit_account_id: credit.parse().unwrap_or(0),
                        amount_minor: amount_minor as u64,
                        ledger: ledger as u32,
                        code: code as u16,
                        status: match status.as_str() {
                            "committed" => TransferStatus::Committed,
                            "voided" => TransferStatus::Voided,
                            "reversed" => TransferStatus::Reversed,
                            _ => TransferStatus::Pending,
                        },
                        idempotency_key: Some(key.to_string()),
                        reversal_of,
                        created_at,
                        settled_at,
                    };
                    self.cache_insert(Some(key.to_string()), rec.clone());
                    return Some(rec);
                }
            }
        }
        None
    }

    /// Fetch a transfer record by id (memory first, then PostgreSQL).
    async fn find_record(&self, id: &Uuid) -> Option<TransferRecord> {
        if let Some(rec) = self.records.get(id) {
            return Some(rec.clone());
        }
        if let Some(ref pool) = self.pg {
            if let Ok(client) = pool.get().await {
                if let Ok(row) = client.query_one(
                    r#"SELECT id, debit_account_id, credit_account_id, amount_minor,
                              ledger, code, status, idempotency_key, reversal_of,
                              created_at::text, settled_at::text
                       FROM ledger_transfers WHERE id = $1"#,
                    &[id],
                ).await {
                    let debit: String = row.get(1);
                    let credit: String = row.get(2);
                    let amount_minor: i64 = row.get(3);
                    let ledger: i32 = row.get(4);
                    let code: i32 = row.get(5);
                    let status: String = row.get(6);
                    let rec = TransferRecord {
                        id: row.get(0),
                        debit_account_id: debit.parse().unwrap_or(0),
                        credit_account_id: credit.parse().unwrap_or(0),
                        amount_minor: amount_minor as u64,
                        ledger: ledger as u32,
                        code: code as u16,
                        status: match status.as_str() {
                            "committed" => TransferStatus::Committed,
                            "voided" => TransferStatus::Voided,
                            "reversed" => TransferStatus::Reversed,
                            _ => TransferStatus::Pending,
                        },
                        idempotency_key: row.get(7),
                        reversal_of: row.get(8),
                        created_at: row.get(9),
                        settled_at: row.get(10),
                    };
                    self.cache_insert(rec.idempotency_key.clone(), rec.clone());
                    return Some(rec);
                }
            }
        }
        None
    }

    /// Persist (upsert) a transfer record to memory and PostgreSQL.
    async fn save_record(&self, rec: &TransferRecord) {
        self.cache_insert(rec.idempotency_key.clone(), rec.clone());
        if let Some(ref pool) = self.pg {
            if let Ok(client) = pool.get().await {
                if let Err(e) = client.execute(
                    r#"INSERT INTO ledger_transfers
                       (id, debit_account_id, credit_account_id, amount_minor, ledger, code,
                        status, idempotency_key, reversal_of, created_at, settled_at)
                       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NOW(),NULL)
                       ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status,
                           settled_at = CASE WHEN EXCLUDED.status IN ('committed','voided','reversed')
                                             THEN NOW() ELSE ledger_transfers.settled_at END"#,
                    &[
                        &rec.id,
                        &rec.debit_account_id.to_string(),
                        &rec.credit_account_id.to_string(),
                        &(rec.amount_minor as i64),
                        &(rec.ledger as i32),
                        &(rec.code as i32),
                        &rec.status.as_str(),
                        &rec.idempotency_key,
                        &rec.reversal_of,
                    ],
                ).await {
                    warn!("failed to persist ledger transfer {}: {}", rec.id, e);
                }
            }
        }
    }

    /// Update the status of a recorded transfer (memory + PostgreSQL).
    async fn mark_record_status(&self, id: &Uuid, status: TransferStatus) {
        if let Some(mut rec) = self.records.get_mut(id) {
            rec.status = status.clone();
            rec.settled_at = Some(Utc::now().to_rfc3339());
        }
        if let Some(ref pool) = self.pg {
            if let Ok(client) = pool.get().await {
                let _ = client.execute(
                    "UPDATE ledger_transfers SET status = $1, settled_at = NOW() WHERE id = $2",
                    &[&status.as_str(), id],
                ).await;
            }
        }
    }

    /// Reserve funds in the dev-only in-memory ledger. Accounts start at zero —
    /// no synthetic pre-funding. Only reachable when LEDGER_ALLOW_INMEMORY=true.
    fn reserve_local(&self, account_id: &str, amount_minor: u64, currency: &str, reference: &str, pending_id: Uuid) -> Result<ReserveResponse, String> {
        let mut entry = self.balances
            .entry(account_id.to_string())
            .or_insert((0, 0));
        if entry.1 < amount_minor {
            return Err(format!("insufficient funds: available_minor={}", entry.1));
        }
        entry.0 += amount_minor;
        entry.1 -= amount_minor;
        drop(entry);
        self.pending.insert(pending_id, PendingTransfer {
            id: pending_id,
            account_id: account_id.to_string(),
            amount_minor,
            currency: currency.to_string(),
            reference: reference.to_string(),
            status: TransferStatus::Pending,
            created_at: Utc::now().to_rfc3339(),
            settled_at: None,
        });
        info!(pending_id = %pending_id, amount_minor = amount_minor, "funds reserved (local)");
        Ok(ReserveResponse {
            pending_id,
            status: "reserved".into(),
            reserved_amount_minor: amount_minor,
            currency: currency.to_string(),
        })
    }

    fn commit_local(&self, pending_id: Uuid) -> Result<(), String> {
        let mut t = self.pending.get_mut(&pending_id)
            .ok_or_else(|| format!("not found: {}", pending_id))?;
        if t.status != TransferStatus::Pending {
            return Err(format!("not pending: {:?}", t.status));
        }
        if let Some(mut bal) = self.balances.get_mut(&t.account_id) {
            bal.0 = bal.0.saturating_sub(t.amount_minor);
        }
        t.status = TransferStatus::Committed;
        t.settled_at = Some(Utc::now().to_rfc3339());
        info!(pending_id = %pending_id, "transfer committed (local)");
        Ok(())
    }

    fn void_local(&self, pending_id: Uuid) -> Result<(), String> {
        let mut t = self.pending.get_mut(&pending_id)
            .ok_or_else(|| format!("not found: {}", pending_id))?;
        if t.status != TransferStatus::Pending {
            return Err(format!("not pending: {:?}", t.status));
        }
        if let Some(mut bal) = self.balances.get_mut(&t.account_id) {
            bal.0 = bal.0.saturating_sub(t.amount_minor);
            bal.1 += t.amount_minor;
        }
        t.status = TransferStatus::Voided;
        t.settled_at = Some(Utc::now().to_rfc3339());
        warn!(pending_id = %pending_id, "transfer voided (local)");
        Ok(())
    }

    /// Persist a TigerBeetle account record to PostgreSQL.
    async fn persist_account(&self, tb_account_id: &str, tenant_id: Option<&str>, account_type: &str, currency: &str) {
        let Some(ref pool) = self.pg else { return };
        let Ok(client) = pool.get().await else { return };
        let _ = client.execute(
            r#"INSERT INTO tigerbeetle_accounts
               (id, tb_account_id, tenant_id, account_type, currency, ledger_id, code, created_at, updated_at)
               VALUES (gen_random_uuid(), $1, $2, $3::tigerbeetle_account_type, $4, 700, 1000, NOW(), NOW())
               ON CONFLICT (tb_account_id) DO UPDATE SET updated_at = NOW()"#,
            &[&tb_account_id, &tenant_id, &account_type, &currency],
        ).await;
    }

    /// Sync balance from TigerBeetle to PostgreSQL.
    async fn sync_balance_to_pg(&self, tb_account_id: &str, debits_pending: i64, debits_posted: i64, credits_pending: i64, credits_posted: i64) {
        let Some(ref pool) = self.pg else { return };
        let Ok(client) = pool.get().await else { return };
        let _ = client.execute(
            r#"UPDATE tigerbeetle_accounts SET
               debits_pending = $1, debits_posted = $2,
               credits_pending = $3, credits_posted = $4,
               last_synced_at = NOW(), updated_at = NOW()
               WHERE tb_account_id = $5"#,
            &[&debits_pending, &debits_posted, &credits_pending, &credits_posted, &tb_account_id],
        ).await;
    }
}

// ─── HTTP Handlers ────────────────────────────────────────────────────────────

async fn health_handler(State(state): State<AppState>) -> Json<serde_json::Value> {
    let tb_healthy = state.tb.health().await;
    let pg_healthy = state.pg.as_ref()
        .map(|p| p.status().available > 0)
        .unwrap_or(false);
    Json(serde_json::json!({
        "status": "ok",
        "service": "ledger-bridge",
        "ts": Utc::now().to_rfc3339(),
        "tigerbeetle": { "healthy": tb_healthy, "address": state.tb.address },
        "postgres": { "healthy": pg_healthy },
        "pending_transfers": state.pending.len(),
        "pending_timeout_secs": state.pending_timeout_secs,
    }))
}

/// Deep readiness probe (opt-in). /health above is deliberately shallow
/// (process alive, always 200) so K8s liveness can't restart-loop this pod
/// over a transient TigerBeetle or Postgres blip. This endpoint does the real
/// dependency check and returns 503 when either is unreachable.
///
/// It is NOT wired into the default k8s readinessProbe: the platform's design
/// is graceful degradation (docs/RESILIENCE.md) — with TigerBeetle down this
/// service should keep answering a fast, honest 503 ledger_unavailable rather
/// than drop out of its Service (and the live dev cluster runs with neither
/// TigerBeetle nor Postgres reachable, where a deep readinessProbe would never
/// go Ready). Use it where routing around a replica that lost TigerBeetle
/// actually helps: a healthy TigerBeetle and multiple bridge replicas — and
/// for smoke tests / operators, which want the truthful answer.
/// Gates on BOTH dependencies: Postgres is the durable idempotency-key store
/// (find_by_idempotency_key falls back to it once the in-memory index is
/// gone, e.g. after a restart).
async fn ready_handler(State(state): State<AppState>) -> (StatusCode, Json<serde_json::Value>) {
    let tb_healthy = state.tb.health().await;
    let pg_healthy = state.pg.as_ref()
        .map(|p| p.status().available > 0)
        .unwrap_or(false);
    let ready = tb_healthy && pg_healthy;
    let code = if ready { StatusCode::OK } else { StatusCode::SERVICE_UNAVAILABLE };
    (code, Json(serde_json::json!({
        "status": if ready { "ready" } else { "not_ready" },
        "service": "ledger-bridge",
        "ts": Utc::now().to_rfc3339(),
        "tigerbeetle": { "healthy": tb_healthy, "address": state.tb.address },
        "postgres": { "healthy": pg_healthy },
    })))
}

async fn get_balance_handler(
    State(state): State<AppState>,
    Path(account_id): Path<String>,
) -> (StatusCode, Json<serde_json::Value>) {
    // All balances are reported in INTEGER MINOR UNITS.
    let tb_healthy = state.tb.health().await;
    if tb_healthy {
        // Query via TB HTTP sidecar API (if available)
        let tb_url = format!("{}/accounts/{}", state.tb.base_url(), account_id);
        if let Ok(resp) = state.tb.http.get(&tb_url).send().await {
            if resp.status().is_success() {
                if let Ok(data) = resp.json::<serde_json::Value>().await {
                    let debits_pending = data["debits_pending"].as_i64().unwrap_or(0);
                    let debits_posted = data["debits_posted"].as_i64().unwrap_or(0);
                    let credits_posted = data["credits_posted"].as_i64().unwrap_or(0);
                    let credits_pending = data["credits_pending"].as_i64().unwrap_or(0);
                    // Sync to PG
                    state.sync_balance_to_pg(&account_id, debits_pending, debits_posted, credits_pending, credits_posted).await;
                    let balance_minor = credits_posted - debits_posted;
                    let reserved_minor = debits_pending;
                    return (StatusCode::OK, Json(serde_json::json!({
                        "account_id": account_id,
                        "balance_minor": balance_minor,
                        "reserved_minor": reserved_minor,
                        "available_minor": balance_minor - reserved_minor,
                        "unit": "minor",
                        "currency": "NGN",
                        "source": "tigerbeetle",
                    })));
                }
            }
        }
    }

    // TigerBeetle could not serve the balance.
    if !state.allow_inmemory {
        if tb_healthy {
            // TB is up but the account query failed — that is a lookup failure,
            // not an outage.
            return (StatusCode::NOT_FOUND, Json(serde_json::json!({
                "error": "account_not_found",
                "account_id": account_id,
            })));
        }
        return ledger_unavailable("tigerbeetle health check failed");
    }
    warn!(account_id = %account_id, "DEV MODE: serving balance from in-memory ledger");
    let entry = state.balances.get(&account_id);
    let (reserved, available) = entry.map(|e| *e).unwrap_or((0, 0));
    (StatusCode::OK, Json(serde_json::json!({
        "account_id": account_id,
        "balance_minor": reserved + available,
        "reserved_minor": reserved,
        "available_minor": available,
        "unit": "minor",
        "currency": "NGN",
        "source": "in_memory_dev",
    })))
}

/// Shared reserve implementation used by both POST /transfer (canonical,
/// minor units, explicit accounts) and POST /ledger/reserve (legacy,
/// major units, escrow credit side).
#[allow(clippy::too_many_arguments)]
async fn do_reserve(
    state: &AppState,
    debit_account: u128,
    credit_account: u128,
    amount_minor: u64,
    ledger: u32,
    code: u16,
    currency: &str,
    reference: &str,
    idempotency_key: Option<String>,
    local_account_key: &str,
) -> (StatusCode, Json<serde_json::Value>) {
    // Idempotent replay: a previously processed key returns the original
    // reservation instead of creating a duplicate pending transfer.
    if let Some(ref key) = idempotency_key {
        if let Some(existing) = state.find_by_idempotency_key(key).await {
            return (StatusCode::OK, Json(serde_json::json!({
                "pending_id": existing.id,
                "status": existing.status.as_str(),
                "reserved_amount_minor": existing.amount_minor,
                "currency": currency,
                "replayed": true,
            })));
        }
    }

    let pending_id = idempotency_key
        .as_deref()
        .map(deterministic_id)
        .unwrap_or_else(Uuid::new_v4);

    // Try TigerBeetle first
    if state.tb.health().await {
        match state.tb.create_pending_transfer(
            pending_id.as_u128(), debit_account, credit_account,
            amount_minor, ledger, code, state.pending_timeout_secs,
        ).await {
            Ok(_) => {
                state.save_record(&TransferRecord {
                    id: pending_id,
                    debit_account_id: debit_account,
                    credit_account_id: credit_account,
                    amount_minor,
                    ledger,
                    code,
                    status: TransferStatus::Pending,
                    idempotency_key: idempotency_key.clone(),
                    reversal_of: None,
                    created_at: Utc::now().to_rfc3339(),
                    settled_at: None,
                }).await;
                info!(pending_id = %pending_id, amount_minor = amount_minor, "funds reserved (tigerbeetle)");
                return (StatusCode::CREATED, Json(serde_json::json!({
                    "pending_id": pending_id,
                    "status": "reserved",
                    "reserved_amount_minor": amount_minor,
                    "currency": currency,
                    "timeout_secs": state.pending_timeout_secs,
                    "source": "tigerbeetle",
                })));
            }
            Err(e) => {
                if !state.allow_inmemory {
                    error!("TB reserve failed and in-memory fallback is disabled: {}", e);
                    return ledger_error(&e);
                }
                warn!("TB reserve failed; DEV MODE in-memory fallback: {}", e);
            }
        }
    } else if !state.allow_inmemory {
        return ledger_unavailable("tigerbeetle health check failed");
    } else {
        warn!("TigerBeetle unreachable; DEV MODE in-memory fallback (LEDGER_ALLOW_INMEMORY=true)");
    }

    // Dev-only local fallback
    match state.reserve_local(local_account_key, amount_minor, currency, reference, pending_id) {
        Ok(r) => {
            // Persist the transfer record (not just the idem index). Without
            // this, find_by_idempotency_key resolves the key to an id whose
            // record was never saved, falls through to None, and a replay of
            // the same idempotency key reserves AGAIN (double-reservation).
            state.save_record(&TransferRecord {
                id: pending_id,
                debit_account_id: debit_account,
                credit_account_id: credit_account,
                amount_minor,
                ledger,
                code,
                status: TransferStatus::Pending,
                idempotency_key: idempotency_key.clone(),
                reversal_of: None,
                created_at: Utc::now().to_rfc3339(),
                settled_at: None,
            }).await;
            match serde_json::to_value(r) {
                Ok(mut v) => {
                    v["source"] = serde_json::Value::String("in_memory_dev".into());
                    (StatusCode::CREATED, Json(v))
                }
                Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(serde_json::json!({
                    "error": "serialization_failed", "detail": e.to_string(),
                }))),
            }
        }
        Err(e) => bad_request("reserve_failed", e),
    }
}

/// Single-phase implementation behind POST /transfer {"single_phase": true}: the transfer is POSTED
/// atomically — no pending state to commit, expire or forget — and journalled as committed, so it can
/// be reversed like any other committed transfer. Idempotent on the idempotency key.
#[allow(clippy::too_many_arguments)]
async fn do_post_direct(
    state: &AppState,
    debit_account: u128,
    credit_account: u128,
    amount_minor: u64,
    ledger: u32,
    code: u16,
    reference: &str,
    idempotency_key: Option<String>,
    local_account_key: &str,
) -> (StatusCode, Json<serde_json::Value>) {
    if let Some(ref key) = idempotency_key {
        if let Some(existing) = state.find_by_idempotency_key(key).await {
            return (StatusCode::OK, Json(serde_json::json!({
                "transfer_id": existing.id,
                "pending_id": existing.id,
                "status": existing.status.as_str(),
                "amount_minor": existing.amount_minor,
                "replayed": true,
            })));
        }
    }
    let id = idempotency_key.as_deref().map(deterministic_id).unwrap_or_else(Uuid::new_v4);
    let record = |status: TransferStatus| TransferRecord {
        id,
        debit_account_id: debit_account,
        credit_account_id: credit_account,
        amount_minor,
        ledger,
        code,
        status,
        idempotency_key: idempotency_key.clone(),
        reversal_of: None,
        created_at: Utc::now().to_rfc3339(),
        settled_at: None,
    };

    let mut source = "tigerbeetle";
    if state.tb.health().await {
        match state.tb.create_posted_transfer(id.as_u128(), debit_account, credit_account, amount_minor, ledger, code).await {
            Ok(_) => {}
            Err(e) => {
                if !state.allow_inmemory {
                    error!("TB posted transfer failed and in-memory fallback is disabled: {}", e);
                    return ledger_error(&e);
                }
                warn!("TB posted transfer failed; DEV MODE in-memory fallback: {}", e);
                source = "in_memory_dev";
            }
        }
    } else if !state.allow_inmemory {
        return ledger_unavailable("tigerbeetle health check failed");
    } else {
        source = "in_memory_dev";
    }

    if source == "in_memory_dev" {
        if let Err(e) = state.reserve_local(local_account_key, amount_minor, "NGN", reference, id) {
            return bad_request("post_failed", e);
        }
        if let Err(e) = state.commit_local(id) {
            return bad_request("post_failed", e);
        }
    }
    state.save_record(&record(TransferStatus::Committed)).await;
    state.mark_record_status(&id, TransferStatus::Committed).await;
    info!(transfer_id = %id, amount_minor = amount_minor, source = source, "single-phase transfer posted");
    (StatusCode::CREATED, Json(serde_json::json!({
        "transfer_id": id,
        "pending_id": id,
        "status": "committed",
        "amount_minor": amount_minor,
        "source": source,
    })))
}

/// POST /transfer — canonical 2-phase pending transfer (reserve semantics).
/// Amount is in INTEGER MINOR UNITS. Idempotent on idempotency_key.
async fn transfer_handler(
    State(state): State<AppState>,
    Json(req): Json<TransferRequest>,
) -> (StatusCode, Json<serde_json::Value>) {
    let amount_minor = match minor_units(req.amount) {
        Ok(v) => v,
        Err(e) => return bad_request("invalid_amount", e),
    };
    let debit = match parse_account_id(&req.debit_account_id) {
        Ok(v) => v,
        Err(e) => return bad_request("invalid_debit_account", e),
    };
    let credit = match parse_account_id(&req.credit_account_id) {
        Ok(v) => v,
        Err(e) => return bad_request("invalid_credit_account", e),
    };
    if debit == credit {
        return bad_request("invalid_accounts", "debit and credit accounts must differ".into());
    }
    let idempotency_key = req.idempotency_key.filter(|k| !k.trim().is_empty());
    let reference = idempotency_key.clone().unwrap_or_default();
    if req.single_phase {
        return do_post_direct(
            &state, debit, credit, amount_minor, req.ledger, req.code,
            &reference, idempotency_key, &req.debit_account_id,
        ).await;
    }
    do_reserve(
        &state, debit, credit, amount_minor, req.ledger, req.code,
        "NGN", &reference, idempotency_key, &req.debit_account_id,
    ).await
}

async fn reserve_handler(
    State(state): State<AppState>,
    Json(req): Json<ReserveRequest>,
) -> (StatusCode, Json<serde_json::Value>) {
    let amount_minor = match major_to_minor(req.amount) {
        Ok(v) => v,
        Err(e) => return bad_request("invalid_amount", e),
    };
    let debit = match parse_account_id(&req.account_id) {
        Ok(v) => v,
        Err(e) => return bad_request("invalid_account", e),
    };
    // Credit side: explicit per-request account, else the configured platform
    // escrow account. No hardcoded fallback account.
    let credit = match req.credit_account_id.as_deref() {
        Some(raw) => match parse_account_id(raw) {
            Ok(v) => v,
            Err(e) => return bad_request("invalid_credit_account", e),
        },
        None => match state.platform_escrow_account {
            Some(v) => v,
            None if state.allow_inmemory => 0, // dev in-memory ledger does not use credit side
            None => {
                error!("PLATFORM_ESCROW_ACCOUNT_ID is not configured");
                return (StatusCode::INTERNAL_SERVER_ERROR, Json(serde_json::json!({
                    "error": "ledger_misconfigured",
                    "message": "PLATFORM_ESCROW_ACCOUNT_ID is not configured; refusing to guess an escrow account",
                })));
            }
        },
    };
    let idempotency_key = req.idempotency_key.filter(|k| !k.trim().is_empty());
    do_reserve(
        &state, debit, credit, amount_minor, 700, 1,
        &req.currency, &req.reference, idempotency_key, &req.account_id,
    ).await
}

async fn commit_handler(
    State(state): State<AppState>,
    Json(req): Json<CommitRequest>,
) -> (StatusCode, Json<serde_json::Value>) {
    let pending_id = req.pending_id;

    // Try TigerBeetle
    if state.tb.health().await {
        // Deterministic, so a retried commit is recognised by TigerBeetle as the SAME transfer (`exists`).
        let post_id = deterministic_id(&format!("commit:{}", pending_id)).as_u128();
        let pending_u128 = pending_id.as_u128();
        match state.tb.post_pending_transfer(pending_u128, post_id).await {
            Ok(_) => {
                state.mark_record_status(&pending_id, TransferStatus::Committed).await;
                info!(pending_id = %pending_id, "transfer committed (tigerbeetle)");
                return (StatusCode::OK, Json(serde_json::json!({
                    "status": "committed",
                    "pending_id": pending_id,
                    "source": "tigerbeetle",
                })));
            }
            Err(e) => {
                // Already posted (e.g. committed earlier under another id): a retry, not a failure.
                if matches!(tb_rejection(&e), Some((_, "pending_transfer_already_posted"))) {
                    state.mark_record_status(&pending_id, TransferStatus::Committed).await;
                    return (StatusCode::OK, Json(serde_json::json!({
                        "status": "committed", "pending_id": pending_id, "source": "tigerbeetle", "replayed": true,
                    })));
                }
                if !state.allow_inmemory {
                    error!("TB commit failed and in-memory fallback is disabled: {}", e);
                    return ledger_error(&e);
                }
                warn!("TB commit failed; DEV MODE in-memory fallback: {}", e);
            }
        }
    } else if !state.allow_inmemory {
        return ledger_unavailable("tigerbeetle health check failed");
    }

    match state.commit_local(pending_id) {
        Ok(_) => {
            state.mark_record_status(&pending_id, TransferStatus::Committed).await;
            (StatusCode::OK, Json(serde_json::json!({ "status": "committed", "pending_id": pending_id })))
        }
        Err(e) => {
            // Same idempotency as the TigerBeetle path: committing something already committed is a retry.
            if matches!(state.pending.get(&pending_id).map(|t| t.status.clone()), Some(TransferStatus::Committed)) {
                return (StatusCode::OK, Json(serde_json::json!({
                    "status": "committed", "pending_id": pending_id, "replayed": true,
                })));
            }
            bad_request("commit_failed", e)
        }
    }
}

async fn void_handler(
    State(state): State<AppState>,
    Json(req): Json<VoidRequest>,
) -> (StatusCode, Json<serde_json::Value>) {
    let pending_id = req.pending_id;

    // Try TigerBeetle
    if state.tb.health().await {
        let void_id = deterministic_id(&format!("void:{}", pending_id)).as_u128();
        let pending_u128 = pending_id.as_u128();
        match state.tb.void_pending_transfer(pending_u128, void_id).await {
            Ok(_) => {
                state.mark_record_status(&pending_id, TransferStatus::Voided).await;
                warn!(pending_id = %pending_id, "transfer voided (tigerbeetle)");
                return (StatusCode::OK, Json(serde_json::json!({
                    "status": "voided",
                    "pending_id": pending_id,
                    "source": "tigerbeetle",
                })));
            }
            Err(e) => {
                // Already voided, or the hold expired and TigerBeetle released it itself: the funds are
                // free either way, so a void retry is success.
                if matches!(tb_rejection(&e), Some((_, "pending_transfer_already_voided" | "pending_transfer_expired"))) {
                    state.mark_record_status(&pending_id, TransferStatus::Voided).await;
                    return (StatusCode::OK, Json(serde_json::json!({
                        "status": "voided", "pending_id": pending_id, "source": "tigerbeetle", "replayed": true,
                    })));
                }
                if !state.allow_inmemory {
                    error!("TB void failed and in-memory fallback is disabled: {}", e);
                    return ledger_error(&e);
                }
                warn!("TB void failed; DEV MODE in-memory fallback: {}", e);
            }
        }
    } else if !state.allow_inmemory {
        return ledger_unavailable("tigerbeetle health check failed");
    }

    match state.void_local(pending_id) {
        Ok(_) => {
            state.mark_record_status(&pending_id, TransferStatus::Voided).await;
            (StatusCode::OK, Json(serde_json::json!({ "status": "voided", "pending_id": pending_id })))
        }
        Err(e) => {
            if matches!(state.pending.get(&pending_id).map(|t| t.status.clone()), Some(TransferStatus::Voided)) {
                return (StatusCode::OK, Json(serde_json::json!({
                    "status": "voided", "pending_id": pending_id, "replayed": true,
                })));
            }
            bad_request("void_failed", e)
        }
    }
}

/// POST /ledger/reverse — compensating transfer that reverses a COMMITTED
/// transfer (used by refunds). Idempotent: reversing the same pending_id twice
/// returns the original reversal.
async fn reverse_handler(
    State(state): State<AppState>,
    Json(req): Json<ReverseRequest>,
) -> (StatusCode, Json<serde_json::Value>) {
    let pending_id = req.pending_id;
    let reason = req.reason.unwrap_or_else(|| "refund".into());
    info!(pending_id = %pending_id, reason = %reason, "reversal requested");
    let reverse_key = format!("reverse:{}", pending_id);

    // Idempotent replay of a previous reversal.
    if let Some(existing) = state.find_by_idempotency_key(&reverse_key).await {
        return (StatusCode::OK, Json(serde_json::json!({
            "status": "reversed",
            "pending_id": pending_id,
            "reversal_id": existing.id,
            "replayed": true,
        })));
    }

    // Dev-only in-memory path: refund the reserved funds to the local account.
    if !state.tb.health().await {
        if !state.allow_inmemory {
            return ledger_unavailable("tigerbeetle health check failed");
        }
        let t = match state.pending.get(&pending_id) {
            Some(t) => t.clone(),
            None => return (StatusCode::NOT_FOUND, Json(serde_json::json!({
                "error": "not_found", "pending_id": pending_id,
            }))),
        };
        if t.status != TransferStatus::Committed {
            return (StatusCode::CONFLICT, Json(serde_json::json!({
                "error": "not_committed",
                "message": "only committed transfers can be reversed; void pending transfers instead",
                "status": t.status.as_str(),
            })));
        }
        if let Some(mut bal) = state.balances.get_mut(&t.account_id) {
            bal.1 += t.amount_minor;
        }
        if let Some(mut t) = state.pending.get_mut(&pending_id) {
            t.status = TransferStatus::Reversed;
            t.settled_at = Some(Utc::now().to_rfc3339());
        }
        let reversal_id = deterministic_id(&reverse_key);
        state.idem_index.insert(reverse_key, reversal_id);
        warn!(pending_id = %pending_id, "transfer reversed (local)");
        return (StatusCode::OK, Json(serde_json::json!({
            "status": "reversed",
            "pending_id": pending_id,
            "reversal_id": reversal_id,
            "source": "in_memory_dev",
        })));
    }

    // TigerBeetle path: need the original transfer's accounts.
    let original = match state.find_record(&pending_id).await {
        Some(rec) => rec,
        None => return (StatusCode::NOT_FOUND, Json(serde_json::json!({
            "error": "not_found",
            "message": "no transfer record for pending_id; cannot reverse without the original accounts",
            "pending_id": pending_id,
        }))),
    };
    match original.status {
        TransferStatus::Committed => {}
        TransferStatus::Reversed => {
            // Already reversed but index was lost (e.g. restart) — report success.
            return (StatusCode::OK, Json(serde_json::json!({
                "status": "reversed",
                "pending_id": pending_id,
                "replayed": true,
            })));
        }
        other => {
            return (StatusCode::CONFLICT, Json(serde_json::json!({
                "error": "not_committed",
                "message": "only committed transfers can be reversed; void pending transfers instead",
                "status": other.as_str(),
            })));
        }
    }

    let reversal_id = deterministic_id(&reverse_key);
    match state.tb.create_posted_transfer(
        reversal_id.as_u128(),
        original.credit_account_id, // reversed direction
        original.debit_account_id,
        original.amount_minor,
        original.ledger,
        original.code,
    ).await {
        Ok(_) => {
            state.mark_record_status(&pending_id, TransferStatus::Reversed).await;
            state.save_record(&TransferRecord {
                id: reversal_id,
                debit_account_id: original.credit_account_id,
                credit_account_id: original.debit_account_id,
                amount_minor: original.amount_minor,
                ledger: original.ledger,
                code: original.code,
                status: TransferStatus::Committed,
                idempotency_key: Some(reverse_key),
                reversal_of: Some(pending_id),
                created_at: Utc::now().to_rfc3339(),
                settled_at: Some(Utc::now().to_rfc3339()),
            }).await;
            warn!(pending_id = %pending_id, reversal_id = %reversal_id, "transfer reversed (tigerbeetle)");
            (StatusCode::OK, Json(serde_json::json!({
                "status": "reversed",
                "pending_id": pending_id,
                "reversal_id": reversal_id,
                "amount_minor": original.amount_minor,
                "source": "tigerbeetle",
            })))
        }
        Err(e) => {
            error!("TB reversal failed: {}", e);
            ledger_error(&e)
        }
    }
}

async fn balances_handler(State(state): State<AppState>) -> (StatusCode, Json<serde_json::Value>) {
    if !state.allow_inmemory {
        // The in-memory map is empty unless the dev fallback served traffic;
        // never present it as a real ledger view.
        return ledger_unavailable("in-memory balance listing is only available with LEDGER_ALLOW_INMEMORY=true");
    }
    let b: std::collections::HashMap<String, serde_json::Value> = state.balances.iter()
        .map(|e| (e.key().clone(), serde_json::json!({
            "reserved_minor": e.0,
            "available_minor": e.1,
        })))
        .collect();
    (StatusCode::OK, Json(serde_json::json!({
        "balances": b,
        "unit": "minor",
        "pending_count": state.pending.len(),
        "source": "in_memory_dev",
    })))
}

async fn provision_account_handler(
    State(state): State<AppState>,
    Json(req): Json<ProvisionAccountRequest>,
) -> (StatusCode, Json<serde_json::Value>) {
    let tb_account_id = Uuid::new_v4().to_string().replace("-", "");
    let currency = req.currency.unwrap_or_else(|| "NGN".into());
    let ledger_id = 700i32; // NGN ledger

    // Create in TigerBeetle first — a Postgres mirror without a real ledger
    // account is a lie, so fail loudly unless the dev fallback is enabled.
    let mut source = "tigerbeetle";
    if state.tb.health().await {
        let id_u128 = u128::from_str_radix(&tb_account_id.chars().take(32).collect::<String>(), 16)
            .unwrap_or_else(|_| rand_u128());
        if let Err(e) = state.tb.create_account(id_u128, ledger_id as u32, 1000).await {
            if !state.allow_inmemory {
                error!("TB create_account failed and in-memory fallback is disabled: {}", e);
                return ledger_error(&e);
            }
            warn!("TB create_account failed; DEV MODE continues with PG-only record: {}", e);
            source = "in_memory_dev";
        }
    } else if !state.allow_inmemory {
        return ledger_unavailable("tigerbeetle health check failed");
    } else {
        warn!("TigerBeetle unreachable; DEV MODE provisions PG-only account (LEDGER_ALLOW_INMEMORY=true)");
        source = "in_memory_dev";
    }

    // Persist to PostgreSQL
    state.persist_account(&tb_account_id, req.tenant_id.as_deref(), &req.account_type, &currency).await;

    info!(tb_account_id = %tb_account_id, account_type = %req.account_type, source = source, "account provisioned");
    let resp = ProvisionAccountResponse {
        tb_account_id,
        account_type: req.account_type,
        currency,
        ledger_id,
    };
    match serde_json::to_value(&resp) {
        Ok(mut v) => {
            v["source"] = serde_json::Value::String(source.into());
            (StatusCode::CREATED, Json(v))
        }
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(serde_json::json!({
            "error": "serialization_failed", "detail": e.to_string(),
        }))),
    }
}

fn rand_u128() -> u128 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0)
}

// ─── Main ─────────────────────────────────────────────────────────────────────


// === W35 otel ===
/// Fail-open OTel init (SPEC_W35 Coder B). OTEL_ENABLED (default false) gates
/// instrumentation; OTEL_EXPORTER_OTLP_ENDPOINT defaults to
/// http://otel-collector:4318. Exporter build failure -> warn + fmt-only.
/// Returns true when the OTLP tracer layer was installed.
fn init_telemetry(service_name: &str, default_directive: Option<&str>) -> bool {
    opentelemetry::global::set_text_map_propagator(
        opentelemetry_sdk::propagation::TraceContextPropagator::new(),
    );
    let enabled = std::env::var("OTEL_ENABLED")
        .map(|v| v == "true" || v == "1")
        .unwrap_or(false);
    if !enabled {
        let sub = tracing_subscriber::fmt().json();
        if let Some(d) = default_directive {
            sub.with_env_filter(
                tracing_subscriber::EnvFilter::from_default_env()
                    .add_directive(d.parse().expect("valid directive")),
            )
            .init();
        } else {
            sub.init();
        }
        return false;
    }
    let endpoint = std::env::var("OTEL_EXPORTER_OTLP_ENDPOINT")
        .unwrap_or_else(|_| "http://otel-collector:4318".to_string());
    match build_otel_tracer(&endpoint, service_name) {
        Ok(tracer) => {
            use tracing_subscriber::prelude::*;
            let mut filter = tracing_subscriber::EnvFilter::from_default_env();
            if let Some(d) = default_directive {
                filter = filter.add_directive(d.parse().expect("valid directive"));
            }
            tracing_subscriber::registry()
                .with(filter)
                .with(tracing_subscriber::fmt::layer().json())
                .with(tracing_opentelemetry::layer().with_tracer(tracer))
                .init();
            true
        }
        Err(e) => {
            tracing_subscriber::fmt().json().init();
            tracing::warn!(error = %e, "W35 otel: exporter setup failed; continuing uninstrumented");
            false
        }
    }
}

/// Build an OTLP/tonic span exporter and provider. Errors bubble up to
/// init_telemetry, which falls back to fmt-only logging (fail-open).
fn build_otel_tracer(
    endpoint: &str,
    service_name: &str,
) -> Result<opentelemetry_sdk::trace::SdkTracer, opentelemetry_otlp::ExporterBuildError> {
    use opentelemetry::trace::TracerProvider;
    use opentelemetry_otlp::WithExportConfig;
    let exporter = opentelemetry_otlp::SpanExporter::builder()
        .with_tonic()
        .with_endpoint(endpoint.to_string())
        .build()?;
    let provider = opentelemetry_sdk::trace::SdkTracerProvider::builder()
        .with_batch_exporter(exporter)
        .with_resource(
            opentelemetry_sdk::Resource::builder()
                .with_service_name(service_name.to_string())
                .build(),
        )
        .build();
    opentelemetry::global::set_tracer_provider(provider.clone());
    Ok(provider.tracer(service_name.to_string()))
}
// === END W35 otel ===

/// The real, single definition of the app's routing (which routes require the internal key, which don't) —
/// main() and the tests below both call this, so a mistake here (a route added to the wrong group) is
/// something the tests can actually catch, not just something a hand-duplicated test router would miss.
fn build_router(state: AppState) -> Router {
    let protected = Router::new()
        .route("/balance/:account_id", get(get_balance_handler))
        .route("/transfer", post(transfer_handler))
        .route("/ledger/reserve", post(reserve_handler))
        .route("/ledger/commit", post(commit_handler))
        .route("/ledger/void", post(void_handler))
        .route("/ledger/reverse", post(reverse_handler))
        .route("/ledger/balances", get(balances_handler))
        .route("/accounts/provision", post(provision_account_handler))
        .route_layer(middleware::from_fn_with_state(state.clone(), require_internal_key));
    Router::new()
        .route("/health", get(health_handler))
        .route("/health/ready", get(ready_handler))
        .merge(protected)
        .with_state(state)
}


/// Resolves when the process is asked to stop: SIGTERM (what Kubernetes sends on EVERY pod deletion — a rollout, a
/// drain, a scale-down, an eviction) or SIGINT (Ctrl-C).
///
/// QA-042: this used to wait for SIGINT only. As PID 1 in a container, a signal with no handler installed is IGNORED
/// (the kernel does not apply default actions to PID 1), so on every pod deletion the process simply kept running until
/// SIGKILL at the end of the grace period. For ledger-bridge that was a 30-second outage per pod termination: its
/// `tb-adapter` sidecar (Node) DOES handle SIGTERM and exits within ~3 s, leaving a live bridge answering
/// `503 ledger_unavailable` to every client whose keep-alive connection was pinned to it — measured: 150 failed reserves
/// in exactly 30.0 s at 5/s, from deleting ONE of two healthy replicas.
async fn shutdown_signal() {
    let ctrl_c = async { signal::ctrl_c().await.expect("install SIGINT handler") };
    #[cfg(unix)]
    let terminate = async {
        signal::unix::signal(signal::unix::SignalKind::terminate())
            .expect("install SIGTERM handler")
            .recv()
            .await;
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
    info!("shutdown signal received — draining and exiting");
}

// === W60 persistence ===
/// The in-memory ledger (pending/balances DashMaps) is DEV/SIM ONLY: a restart
/// loses all balances/reservations — money loss. It is permitted solely when
/// ENV (or APP_ENV) is EXPLICITLY a dev/sim value AND LEDGER_ALLOW_INMEMORY
/// is set. Anything else (including ENV unset or ENV=production) refuses to
/// start with the in-memory ledger.
fn is_dev_or_sim_env(env_name: &str) -> bool {
    matches!(
        env_name.trim().to_ascii_lowercase().as_str(),
        "dev" | "development" | "sim" | "simulation" | "local"
    )
}

#[tokio::main]
async fn main() -> Result<()> {
    // === W35 otel ===
    let otel_enabled = init_telemetry("ledger-bridge", None);
    info!(otel_enabled, "telemetry initialized");
    // === END W35 otel ===
    let cfg = Config::from_env();

    // Fail loudly on a malformed TigerBeetle sidecar address — silently
    // starting against a bad address would turn every ledger call into a 503
    // (or worse, dev-mode in-memory results) with no obvious cause.
    if !cfg.tigerbeetle_address.contains(':') {
        error!(
            tigerbeetle = %cfg.tigerbeetle_address,
            "TIGERBEETLE_ADDRESS must be host:port of the TigerBeetle HTTP sidecar (e.g. tigerbeetle:3000)"
        );
        std::process::exit(1);
    }
    // === W60 persistence ===
    // HARDENED: the in-memory ledger requires BOTH LEDGER_ALLOW_INMEMORY=true
    // AND an explicit dev/sim ENV. Previously the flag alone enabled it —
    // a stray env var in prod would have run the money ledger from pod memory.
    let env_name = env::var("ENV").or_else(|_| env::var("APP_ENV")).unwrap_or_default();
    if cfg.allow_inmemory {
        if !is_dev_or_sim_env(&env_name) {
            error!(
                env = %env_name,
                "FATAL: LEDGER_ALLOW_INMEMORY=true but ENV/APP_ENV is not explicitly dev/sim — \
                 the in-memory ledger is not durable (restart loses all balances/reservations). \
                 Refusing to start. Set ENV=dev (or sim) for local development only."
            );
            std::process::exit(1);
        }
        warn!(env = %env_name, "LEDGER_ALLOW_INMEMORY=true + dev/sim ENV — DEV MODE: in-memory ledger fallback ENABLED. NEVER in production.");
    }
    info!(
        ledger_mode = if cfg.allow_inmemory { "in-memory-dev-only" } else { "tigerbeetle-durable" },
        env = %env_name,
        "ledger persistence mode"
    );
    if cfg.platform_escrow_account.is_none() && !cfg.allow_inmemory {
        warn!("PLATFORM_ESCROW_ACCOUNT_ID is not set — /ledger/reserve without an explicit credit_account_id will fail");
    }
    match key_posture(&cfg.internal_api_key, cfg.require_internal_api_key) {
        Ok(KeyPosture::Enforced) => info!("internal API key gate: ENFORCED on every route except /health and /health/ready"),
        Ok(KeyPosture::OpenWithWarning) => warn!("INTERNAL_API_KEY is not set — every route except /health(/ready) is UNAUTHENTICATED (dev / rollout stage; set REQUIRE_INTERNAL_API_KEY=true in any real deployment)"),
        Err(e) => {
            error!("{}", e);
            std::process::exit(1);
        }
    }

    let state = AppState::new(&cfg).await;

    info!(
        port = cfg.port,
        tigerbeetle = %cfg.tigerbeetle_address,
        allow_inmemory = cfg.allow_inmemory,
        pending_timeout_secs = cfg.pending_timeout_secs,
        "Ledger Bridge starting"
    );

    let app = build_router(state);

    let addr = format!("0.0.0.0:{}", cfg.port);
    let listener = tokio::net::TcpListener::bind(&addr).await?;
    info!(addr = %addr, "Ledger Bridge listening");

    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await?;
    Ok(())
}


// ─── Tests ────────────────────────────────────────────────────────────────────
#[cfg(test)]
mod tests {
    use super::*;

    /// Dev-only in-memory AppState: TigerBeetle pointed at an unreachable
    /// address (health() == false), no PostgreSQL, in-memory fallback enabled.
    // === W60 persistence === in-memory ledger is gated to explicit dev/sim ENV.
    #[test]
    fn test_inmemory_env_gate() {
        for ok in ["dev", "development", "sim", "simulation", "local", "DEV", " Sim "] {
            assert!(is_dev_or_sim_env(ok), "{ok} should be allowed");
        }
        for no in ["", "production", "prod", "staging", "qa"] {
            assert!(!is_dev_or_sim_env(no), "{no} must be refused");
        }
    }

    fn dev_state() -> AppState {
        AppState {
            pending: Arc::new(DashMap::new()),
            balances: Arc::new(DashMap::new()),
            records: Arc::new(DashMap::new()),
            idem_index: Arc::new(DashMap::new()),
            cache_order: Arc::new(std::sync::Mutex::new(std::collections::VecDeque::new())),
            cache_cap: 10_000,
            cache_ttl_secs: 3600,
            pg: None,
            tb: Arc::new(TigerBeetleClient::new("127.0.0.1:1".into(), 0)),
            allow_inmemory: true,
            pending_timeout_secs: 300,
            platform_escrow_account: None,
            internal_api_key: String::new(),
        }
    }

    /// Same as dev_state() but with an internal API key configured (enforcing).
    fn dev_state_with_key(key: &str) -> AppState {
        AppState { internal_api_key: key.to_string(), ..dev_state() }
    }

    /// The real router, built the same way main() builds it, so this tests the ACTUAL wiring (which routes
    /// got the middleware, which didn't) rather than the middleware function in isolation.
    /// Not a duplicate of build_router — calls it, so a mistake in the real wiring is something these tests
    /// can catch (a hand-copied second router here would test only itself).
    fn app(state: AppState) -> Router {
        build_router(state)
    }

    /// Regression: the dev in-memory fallback previously never saved the
    /// TransferRecord, so a /transfer replay with the same idempotency key
    /// reserved AGAIN (double-reservation). The replay must return the same
    /// pending_id with replayed=true and exactly ONE reservation.
    #[tokio::test]
    async fn dev_inmemory_transfer_replay_is_idempotent() {
        let state = dev_state();
        // Pre-fund the debit account (accounts start at zero by design).
        let debit = "11111111-1111-1111-1111-111111111111";
        let credit = "22222222-2222-2222-2222-222222222222";
        state.balances.insert(debit.to_string(), (0u64, 1_000_000u64));

        let key = Some("payment:tenant-1:order-1".to_string());

        let (status1, body1) = do_reserve(
            &state, 1, 2, 50_000, 1, 1, "NGN", "payment:tenant-1:order-1",
            key.clone(), debit,
        ).await;
        assert_eq!(status1, StatusCode::CREATED, "first reserve must succeed: {:?}", body1);
        let pending_id_1 = body1["pending_id"].as_str().unwrap().to_string();
        assert_eq!(body1["source"].as_str(), Some("in_memory_dev"));

        // Replay: same idempotency key.
        let (status2, body2) = do_reserve(
            &state, 1, 2, 50_000, 1, 1, "NGN", "payment:tenant-1:order-1",
            key.clone(), debit,
        ).await;
        assert_eq!(status2, StatusCode::OK, "replay returns the original reservation: {:?}", body2);
        assert_eq!(body2["pending_id"].as_str().unwrap(), pending_id_1, "replay must return the SAME pending_id");
        assert_eq!(body2["replayed"].as_bool(), Some(true));

        // Exactly ONE reservation exists and only 50_000 minor units are held.
        assert_eq!(state.pending.len(), 1, "replay must not create a second pending transfer");
        let bal = state.balances.get(debit).unwrap();
        assert_eq!(bal.0, 50_000, "reserved must reflect exactly one reservation, got {}", bal.0);
        assert_eq!(bal.1, 950_000, "available must reflect exactly one reservation");

        // The saved record is what makes the replay work.
        let pid = Uuid::parse_str(&pending_id_1).unwrap();
        let rec = state.find_record(&pid).await.expect("transfer record must be saved");
        assert_eq!(rec.idempotency_key, key);
        assert!(matches!(rec.status, TransferStatus::Pending));
        let _ = credit;
    }

    /// POST /transfer with single_phase POSTS the transfer: nothing is left pending (a pending transfer
    /// would silently expire and void), it is journalled as committed, and a replay does not debit twice.
    #[tokio::test]
    async fn single_phase_transfer_posts_immediately_and_replays_idempotently() {
        let state = dev_state();
        let debit = "44444444-4444-4444-4444-444444444444";
        state.balances.insert(debit.to_string(), (0u64, 1_000_000u64));
        let key = Some("loanfund:loan-1".to_string());

        let (s1, b1) = do_post_direct(&state, 1, 2, 250_000, 1, 1, "loanfund:loan-1", key.clone(), debit).await;
        assert_eq!(s1, StatusCode::CREATED, "{:?}", b1);
        assert_eq!(b1["status"].as_str(), Some("committed"));
        {
            let bal = state.balances.get(debit).unwrap();
            assert_eq!((bal.0, bal.1), (0, 750_000), "posted, not held: nothing reserved, the debit is final");
        }
        let id = Uuid::parse_str(b1["transfer_id"].as_str().unwrap()).unwrap();
        let rec = state.find_record(&id).await.expect("journalled");
        assert!(matches!(rec.status, TransferStatus::Committed));
        assert_eq!(rec.idempotency_key, key);

        let (s2, b2) = do_post_direct(&state, 1, 2, 250_000, 1, 1, "loanfund:loan-1", key.clone(), debit).await;
        assert_eq!(s2, StatusCode::OK);
        assert_eq!(b2["replayed"].as_bool(), Some(true));
        assert_eq!(b2["transfer_id"], b1["transfer_id"]);
        assert_eq!(state.balances.get(debit).unwrap().1, 750_000, "a replay must not debit twice");
    }

    /// The ledger REFUSING something (4xx from the adapter) is a business outcome, not an outage.
    #[test]
    fn ledger_error_tells_a_refusal_from_an_outage() {
        let (s, b) = ledger_error("TB_REJECTED 409 exceeds_credits: pending transfer refused");
        assert_eq!(s, StatusCode::CONFLICT);
        assert_eq!(b["error"].as_str(), Some("ledger_rejected"));
        assert_eq!(b["code"].as_str(), Some("exceeds_credits"));
        let (s, _) = ledger_error("TB_REJECTED 404 pending_transfer_not_found: commit refused");
        assert_eq!(s, StatusCode::NOT_FOUND);
        for outage in ["TB unreachable: connection refused", "TB pending transfer failed: 502 Bad Gateway"] {
            let (s, b) = ledger_error(outage);
            assert_eq!(s, StatusCode::SERVICE_UNAVAILABLE, "{}", outage);
            assert_eq!(b["error"].as_str(), Some("ledger_unavailable"));
        }
        assert_eq!(tb_rejection("TB_REJECTED 409 id_already_failed: x"), Some((409, "id_already_failed")));
        assert_eq!(tb_rejection("nonsense"), None);
    }

    /// A retried commit or void must not turn into a failure (the dev path mirrors the TigerBeetle path,
    /// where the deterministic commit:/void: ids make the retry an `exists`).
    #[tokio::test]
    async fn commit_and_void_retries_are_idempotent() {
        let state = dev_state();
        let debit = "55555555-5555-5555-5555-555555555555";
        state.balances.insert(debit.to_string(), (0u64, 1_000_000u64));

        let (_, r) = do_reserve(&state, 1, 2, 10_000, 1, 1, "NGN", "c1", Some("c1".into()), debit).await;
        let pid = Uuid::parse_str(r["pending_id"].as_str().unwrap()).unwrap();
        let (s1, _) = commit_handler(State(state.clone()), Json(CommitRequest { pending_id: pid })).await;
        let (s2, b2) = commit_handler(State(state.clone()), Json(CommitRequest { pending_id: pid })).await;
        assert_eq!(s1, StatusCode::OK);
        assert_eq!(s2, StatusCode::OK, "a second commit is a retry, not an error: {:?}", b2);
        assert_eq!(b2["replayed"].as_bool(), Some(true));

        let (_, r) = do_reserve(&state, 1, 2, 10_000, 1, 1, "NGN", "v1", Some("v1".into()), debit).await;
        let pid = Uuid::parse_str(r["pending_id"].as_str().unwrap()).unwrap();
        let (s1, _) = void_handler(State(state.clone()), Json(VoidRequest { pending_id: pid })).await;
        let (s2, _) = void_handler(State(state.clone()), Json(VoidRequest { pending_id: pid })).await;
        assert_eq!((s1, s2), (StatusCode::OK, StatusCode::OK));

        // ...but a commit AFTER a void is a real conflict and must stay an error.
        let (s3, _) = commit_handler(State(state.clone()), Json(CommitRequest { pending_id: pid })).await;
        assert_eq!(s3, StatusCode::BAD_REQUEST);
    }

    /// Retried commit/void must reuse the SAME TigerBeetle transfer id, or the retry is a new transfer.
    #[test]
    fn commit_and_void_ids_are_deterministic_and_distinct() {
        let p = Uuid::parse_str("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee").unwrap();
        let commit = deterministic_id(&format!("commit:{}", p));
        assert_eq!(commit, deterministic_id(&format!("commit:{}", p)));
        assert_ne!(commit, deterministic_id(&format!("void:{}", p)));
        assert_ne!(commit, p);
    }

    /// A different idempotency key MUST create a distinct reservation.
    #[tokio::test]
    async fn dev_inmemory_distinct_keys_reserve_separately() {
        let state = dev_state();
        let debit = "33333333-3333-3333-3333-333333333333";
        state.balances.insert(debit.to_string(), (0u64, 1_000_000u64));

        let (s1, b1) = do_reserve(&state, 1, 2, 10_000, 1, 1, "NGN", "k1", Some("k1".into()), debit).await;
        let (s2, b2) = do_reserve(&state, 1, 2, 10_000, 1, 1, "NGN", "k2", Some("k2".into()), debit).await;
        assert_eq!(s1, StatusCode::CREATED);
        assert_eq!(s2, StatusCode::CREATED);
        assert_ne!(b1["pending_id"], b2["pending_id"]);
        assert_eq!(state.pending.len(), 2);
    }

    /// deterministic_id must be uuid5(NAMESPACE_URL, key) — the TB dedup contract.
    #[test]
    fn deterministic_id_is_uuid5_url_namespace() {
        let a = deterministic_id("payment:tenant:order");
        let b = deterministic_id("payment:tenant:order");
        let c = deterministic_id("payment:tenant:other");
        assert_eq!(a, b, "same key → same id (dedup)");
        assert_ne!(a, c, "different key → different id");
        assert_eq!(a.get_version(), Some(uuid::Version::Sha1), "must be v5 (SHA-1 name-based)");
    }

    /// /health must stay shallow (always 200) even when every dependency is
    /// down — it backs K8s liveness, and flipping it non-200 here would
    /// restart-loop an otherwise-healthy process during a TigerBeetle/
    /// Postgres outage instead of just draining traffic via readiness.
    #[tokio::test]
    async fn health_is_always_200_even_with_dependencies_down() {
        let state = dev_state(); // tb unreachable, pg: None
        let body = health_handler(State(state)).await;
        assert_eq!(body["tigerbeetle"]["healthy"].as_bool(), Some(false));
        assert_eq!(body["postgres"]["healthy"].as_bool(), Some(false));
        // (no status code to assert — Json<_> alone is always 200)
    }

    /// /health/ready is the opposite: it must fail closed. This is the
    /// endpoint K8s readinessProbe (and server's own checkTigerBeetle())
    /// actually gates traffic on, so a down dependency must produce 503, not
    /// the flat 200 /health always returns.
    #[tokio::test]
    async fn ready_returns_503_when_tigerbeetle_unreachable() {
        let state = dev_state(); // tb points at 127.0.0.1:1 — unreachable
        let (status, body) = ready_handler(State(state)).await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(body["status"].as_str(), Some("not_ready"));
        assert_eq!(body["tigerbeetle"]["healthy"].as_bool(), Some(false));
    }

    // ── QA-038: internal API key gate ───────────────────────────────────────────────────────────────────

    #[test]
    fn constant_time_eq_is_a_real_equality_check() {
        assert!(constant_time_eq(b"same-secret", b"same-secret"));
        assert!(!constant_time_eq(b"same-secret", b"different!!!"));
        assert!(!constant_time_eq(b"short", b"a-longer-secret")); // different length
        assert!(!constant_time_eq(b"", b"")); // empty never matches anything, including itself — no free pass
        assert!(!constant_time_eq(b"secret", b""));
    }

    fn req(method: &str, path: &str, key: Option<&str>) -> axum::http::Request<axum::body::Body> {
        let mut b = axum::http::Request::builder().method(method).uri(path);
        if let Some(k) = key { b = b.header("x-internal-api-key", k); }
        b.body(axum::body::Body::empty()).unwrap()
    }

    #[tokio::test]
    async fn when_no_key_is_configured_every_route_is_open_dash_this_is_the_deploy_before_callers_send_it_stage() {
        use tower::ServiceExt;
        let router = app(dev_state()); // internal_api_key: "" (dev_state default)
        let res = router.oneshot(req("GET", "/balance/11111111-1111-1111-1111-111111111111", None)).await.unwrap();
        assert_ne!(res.status(), StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn once_configured_a_protected_route_refuses_a_request_with_no_key() {
        use tower::ServiceExt;
        let router = app(dev_state_with_key("s3cret"));
        let res = router.oneshot(req("GET", "/balance/11111111-1111-1111-1111-111111111111", None)).await.unwrap();
        assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn once_configured_a_protected_route_refuses_the_wrong_key() {
        use tower::ServiceExt;
        let router = app(dev_state_with_key("s3cret"));
        let res = router.oneshot(req("GET", "/balance/11111111-1111-1111-1111-111111111111", Some("wrong"))).await.unwrap();
        assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn once_configured_a_protected_route_accepts_the_right_key() {
        use tower::ServiceExt;
        let router = app(dev_state_with_key("s3cret"));
        let res = router.oneshot(req("GET", "/balance/11111111-1111-1111-1111-111111111111", Some("s3cret"))).await.unwrap();
        assert_ne!(res.status(), StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn once_configured_transfer_and_void_are_also_protected_not_just_balance() {
        use tower::ServiceExt;
        for (method, path) in [("POST", "/transfer"), ("POST", "/ledger/void")] {
            let router = app(dev_state_with_key("s3cret"));
            let res = router.oneshot(req(method, path, None)).await.unwrap();
            assert_eq!(res.status(), StatusCode::UNAUTHORIZED, "{method} {path} must require the key");
        }
    }

    #[tokio::test]
    async fn health_and_health_ready_never_require_the_key_dash_kubelet_cannot_send_one() {
        use tower::ServiceExt;
        for path in ["/health", "/health/ready"] {
            let router = app(dev_state_with_key("s3cret"));
            let res = router.oneshot(req("GET", path, None)).await.unwrap();
            assert_ne!(res.status(), StatusCode::UNAUTHORIZED, "{path} must stay open for kubelet probes");
        }
    }

    #[tokio::test]
    async fn the_other_two_accepted_header_names_also_work_dash_x_internal_token_and_x_api_key() {
        use tower::ServiceExt;
        for header in ["x-internal-token", "x-api-key"] {
            let router = app(dev_state_with_key("s3cret"));
            let r = axum::http::Request::builder()
                .method("GET").uri("/balance/11111111-1111-1111-1111-111111111111")
                .header(header, "s3cret").body(axum::body::Body::empty()).unwrap();
            let res = router.oneshot(r).await.unwrap();
            assert_ne!(res.status(), StatusCode::UNAUTHORIZED, "{header} should have been accepted");
        }
    }

    #[tokio::test]
    async fn a_401_from_the_gate_is_json_shaped_like_every_other_error_here() {
        use tower::ServiceExt;
        let router = app(dev_state_with_key("s3cret"));
        let res = router.oneshot(req("GET", "/balance/11111111-1111-1111-1111-111111111111", None)).await.unwrap();
        let body = axum::body::to_bytes(res.into_body(), usize::MAX).await.unwrap();
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["error"], "invalid_internal_api_key");
    }

    // ── QA-039: fail closed ────────────────────────────────────────────────────────────────────────────

    #[test]
    fn a_whitespace_only_secret_is_treated_as_unset() {
        assert_eq!(normalize_key("   \n".into()), "");
        assert_eq!(normalize_key("".into()), "");
        assert_eq!(normalize_key("real-secret".into()), "real-secret");
    }

    #[test]
    fn key_posture_enforces_when_a_key_is_set_whatever_the_require_flag_says() {
        assert_eq!(key_posture("k", false), Ok(KeyPosture::Enforced));
        assert_eq!(key_posture("k", true), Ok(KeyPosture::Enforced));
    }

    #[test]
    fn key_posture_refuses_to_start_open_when_required() {
        let e = key_posture("", true).unwrap_err();
        assert!(e.contains("INTERNAL_API_KEY") && e.contains("refusing to start"), "{e}");
    }

    #[test]
    fn key_posture_only_allows_open_when_not_required() {
        assert_eq!(key_posture("", false), Ok(KeyPosture::OpenWithWarning));
    }

    // ── QA-042: SIGTERM must stop the process ───────────────────────────────────────────────────────────

    /// Sends a REAL SIGTERM to this test process. If `shutdown_signal` did not install a SIGTERM handler, the signal
    /// would terminate the whole test binary (a failed run), which is exactly the production bug: nothing here
    /// registers a handler except the function under test.
    #[tokio::test]
    async fn sigterm_resolves_shutdown_signal() {
        let task = tokio::spawn(shutdown_signal());
        tokio::time::sleep(std::time::Duration::from_millis(300)).await; // let it install its handlers
        assert!(!task.is_finished(), "shutdown_signal must not resolve on its own");
        let status = std::process::Command::new("kill").args(["-TERM", &std::process::id().to_string()]).status().unwrap();
        assert!(status.success());
        tokio::time::timeout(std::time::Duration::from_secs(3), task)
            .await
            .expect("shutdown_signal did not resolve after SIGTERM")
            .unwrap();
    }

    #[test]
    fn the_server_is_wired_to_shutdown_signal_not_to_ctrl_c_alone() {
        // Only the PRODUCTION half of the file: this test module contains these very strings, so searching the whole
        // file would make the positive assertion vacuously true and the negative one impossible.
        let prod = include_str!("main.rs").split("#[cfg(test)]").next().unwrap();
        assert!(prod.contains(".with_graceful_shutdown(shutdown_signal())"), "axum::serve must use shutdown_signal()");
        assert!(!prod.contains("signal::ctrl_c().await.expect(\"ctrl_c\")"), "SIGINT-only shutdown is the QA-042 bug");
    }
}
