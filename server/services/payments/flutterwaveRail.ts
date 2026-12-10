/**
 * Flutterwave Transfers adapter — merchant wallet payouts (2026-11-19 cutover from Paystack).
 *
 * Same shape as paystackTransfer.ts so the withdrawal flow, the stale-transfer sweep and the bank picker work
 * unchanged through payoutRail.ts. Uses the PLATFORM's own Flutterwave account (FLW_SECRET_KEY), never a tenant's.
 *
 * Differences from Paystack, kept inside this file:
 *   - No recipient object: a transfer names the bank and account directly. createTransferRecipient returns a
 *     self-describing "flw:<bankCode>:<accountNumber>" handle that initiateTransfer reads back.
 *   - Amounts are in major units (naira), not kobo.
 *   - Statuses are NEW / PENDING / SUCCESSFUL / FAILED; they are mapped to Paystack's words
 *     (pending / success / failed) because that is what the callers branch on.
 *   - Live transfers need the server's IP allow-listed in the Flutterwave dashboard; until then Flutterwave refuses
 *     them, which the caller treats as a definitive failure (refund) only after verifyTransfer finds no transfer.
 */
import { PaystackTransferError } from "./paystackTransfer";

const FLW_BASE = "https://api.flutterwave.com/v3";

/** Thrown for every Flutterwave transfer error. Extends the Paystack class so existing `instanceof` checks hold. */
export class FlutterwaveTransferError extends PaystackTransferError {
  constructor(message: string, cause?: unknown) {
    super(message, cause);
    this.name = "FlutterwaveTransferError";
  }
}

type FlwBody = { status?: string; message?: string; data?: unknown };

async function flw(path: string, secretKey: string, init: { method?: string; body?: Record<string, unknown> } = {}): Promise<{ httpStatus: number; body: FlwBody }> {
  const res = await fetch(`${FLW_BASE}${path}`, {
    method: init.method ?? (init.body ? "POST" : "GET"),
    headers: { Authorization: `Bearer ${secretKey}`, "Content-Type": "application/json" },
    body: init.body ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(15000),
  }).catch((err: unknown) => {
    throw new FlutterwaveTransferError(`Flutterwave request to ${path} failed: ${(err as Error)?.message ?? "network error"}`, err);
  });
  const raw = await res.text();
  try {
    return { httpStatus: res.status, body: JSON.parse(raw) as FlwBody };
  } catch {
    throw new FlutterwaveTransferError(`Flutterwave ${path} returned a non-JSON response (HTTP ${res.status}): ${raw.slice(0, 200)}`);
  }
}

export interface FlutterwaveBank {
  name: string;
  code: string;
  slug: string;
}

let bankListCache: { fetchedAt: number; banks: FlutterwaveBank[] } | null = null;
const BANK_LIST_TTL_MS = 60 * 60 * 1000;

/** NGN banks and fintechs Flutterwave pays out to, for the withdrawal-form picker. */
export async function listBanks(secretKey: string): Promise<FlutterwaveBank[]> {
  if (bankListCache && Date.now() - bankListCache.fetchedAt < BANK_LIST_TTL_MS) return bankListCache.banks;
  const { httpStatus, body } = await flw("/banks/NG", secretKey);
  if (httpStatus >= 300 || body.status !== "success" || !Array.isArray(body.data)) {
    throw new FlutterwaveTransferError(`Flutterwave /banks/NG failed: ${body.message ?? `HTTP ${httpStatus}`}`);
  }
  const banks = (body.data as Record<string, unknown>[])
    .filter((b) => typeof b.name === "string" && typeof b.code === "string")
    .map((b) => ({ name: b.name as string, code: b.code as string, slug: "" }))
    .sort((a, b) => a.name.localeCompare(b.name));
  bankListCache = { fetchedAt: Date.now(), banks };
  return banks;
}

/** The name on the account at the bank (NIBSS lookup via Flutterwave). */
export async function resolveAccount(secretKey: string, accountNumber: string, bankCode: string): Promise<{ accountNumber: string; accountName: string }> {
  const { httpStatus, body } = await flw("/accounts/resolve", secretKey, { body: { account_number: accountNumber, account_bank: flutterwaveBankCode(bankCode) } });
  const data = (body.data ?? {}) as Record<string, unknown>;
  if (httpStatus >= 300 || body.status !== "success" || typeof data.account_name !== "string" || !data.account_name) {
    throw new FlutterwaveTransferError(body.message || `Could not resolve account (HTTP ${httpStatus})`);
  }
  return { accountNumber: typeof data.account_number === "string" ? data.account_number : accountNumber, accountName: data.account_name };
}

const HANDLE = /^flw:([A-Za-z0-9]{2,12}):(\d{6,20})$/;

/**
 * Payout accounts saved before the cutover carry Paystack's bank codes. The big banks share CBN codes with
 * Flutterwave, but fintechs don't (checked against Flutterwave's live /banks/NG, 2026-11-19).
 */
const PAYSTACK_TO_FLUTTERWAVE_BANK: Record<string, string> = {
  "999992": "100004", // OPay
  "999991": "100033", // PalmPay
  "50515": "090405", // Moniepoint
  "50211": "090267", // Kuda
};
export function flutterwaveBankCode(code: string): string {
  return PAYSTACK_TO_FLUTTERWAVE_BANK[code] ?? code;
}

/** Flutterwave needs no recipient object; the handle carries the bank and account for initiateTransfer. */
export async function createTransferRecipient(opts: { secretKey: string; accountName: string; accountNumber: string; bankCode: string; currency?: string }): Promise<string> {
  const handle = `flw:${flutterwaveBankCode(opts.bankCode)}:${opts.accountNumber}`;
  if (!HANDLE.test(handle)) throw new FlutterwaveTransferError("Invalid bank code or account number for a Flutterwave transfer");
  return handle;
}

export function flutterwaveTransferStatus(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw) return null;
  const s = raw.toUpperCase();
  if (s === "SUCCESSFUL" || s === "SUCCESS") return "success";
  if (s === "FAILED") return "failed";
  if (s === "NEW" || s === "PENDING") return "pending";
  return raw.toLowerCase();
}

/** Sends money from the platform's Flutterwave balance to the bank account in the handle. */
export async function initiateTransfer(opts: { secretKey: string; recipientCode: string; amountMajor: number; reason: string; reference: string; currency?: string }): Promise<{ status: "success" | "pending" | "processing" | "otp"; transferCode: string | null; reference: string }> {
  const m = HANDLE.exec(opts.recipientCode);
  if (!m) throw new FlutterwaveTransferError("Not a Flutterwave transfer handle");
  const currency = opts.currency ?? "NGN";
  const { httpStatus, body } = await flw("/transfers", opts.secretKey, {
    body: {
      account_bank: m[1],
      account_number: m[2],
      amount: opts.amountMajor,
      narration: opts.reason.slice(0, 100),
      currency,
      debit_currency: currency,
      reference: opts.reference,
    },
  });
  const data = (body.data ?? {}) as Record<string, unknown>;
  if (httpStatus >= 300 || body.status !== "success") {
    throw new FlutterwaveTransferError(`Flutterwave /transfers failed: ${body.message ?? `HTTP ${httpStatus}`}`);
  }
  const status = flutterwaveTransferStatus(data.status);
  return {
    status: status === "success" ? "success" : "pending",
    transferCode: data.id != null ? String(data.id) : null,
    reference: opts.reference,
  };
}

/**
 * Looks a transfer up by our reference. found=false only on a clean, successful lookup that lists nothing —
 * the caller refunds on that, so every error path throws instead.
 */
export async function verifyTransfer(secretKey: string, reference: string): Promise<{ status: string | null; transferCode: string | null; found: boolean }> {
  const { httpStatus, body } = await flw(`/transfers?reference=${encodeURIComponent(reference)}`, secretKey);
  if (httpStatus >= 300 || body.status !== "success" || !Array.isArray(body.data)) {
    throw new FlutterwaveTransferError(`Flutterwave transfer lookup failed: ${body.message ?? `HTTP ${httpStatus}`}`);
  }
  const match = (body.data as Record<string, unknown>[]).find((t) => t.reference === reference);
  if (!match) return { status: null, transferCode: null, found: false };
  return { status: flutterwaveTransferStatus(match.status), transferCode: match.id != null ? String(match.id) : null, found: true };
}
