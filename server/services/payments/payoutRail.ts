/**
 * Which provider moves merchant payouts. Flutterwave since the 2026-11-19 cutover; Paystack only where it is the
 * sole platform key. A withdrawal records its provider (wallet_transactions.metadata.provider), and anything that
 * later checks that withdrawal must ask THAT provider — asking the other one finds nothing, and "nothing found"
 * leads to a refund, which for a transfer that did land would pay the merchant twice.
 */
import { ENV } from "../../_core/env";
import * as paystack from "./paystackTransfer";
import * as flutterwave from "./flutterwaveRail";

export type PayoutProvider = "flutterwave" | "paystack";

export interface PayoutRail {
  provider: PayoutProvider;
  secretKey: string;
  api: Pick<typeof paystack, "listBanks" | "resolveAccount" | "createTransferRecipient" | "initiateTransfer" | "verifyTransfer">;
}

/** The rail for new payouts (no argument), or for a recorded provider; null when that provider has no key. */
export function payoutRail(provider?: PayoutProvider): PayoutRail | null {
  const want = provider ?? (ENV.flwSecretKey ? "flutterwave" : ENV.paystackSecretKey ? "paystack" : null);
  if (want === "flutterwave" && ENV.flwSecretKey) return { provider: "flutterwave", secretKey: ENV.flwSecretKey, api: flutterwave };
  if (want === "paystack" && ENV.paystackSecretKey) return { provider: "paystack", secretKey: ENV.paystackSecretKey, api: paystack };
  return null;
}

/** The provider a withdrawal row was paid through. Rows from before the cutover carry none and were Paystack's. */
export function withdrawalProvider(metadata: unknown): PayoutProvider {
  const p = (metadata as Record<string, unknown> | null)?.provider;
  return p === "flutterwave" ? "flutterwave" : "paystack";
}
