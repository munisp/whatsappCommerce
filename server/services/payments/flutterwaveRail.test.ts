import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createTransferRecipient, flutterwaveBankCode, flutterwaveTransferStatus, initiateTransfer, verifyTransfer, FlutterwaveTransferError,
} from "./flutterwaveRail";
import { PaystackTransferError } from "./paystackTransfer";
import { withdrawalProvider } from "./payoutRail";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

afterEach(() => vi.unstubAllGlobals());

describe("Flutterwave payouts", () => {
  it("maps Paystack fintech codes saved before the cutover", () => {
    expect(flutterwaveBankCode("999992")).toBe("100004"); // OPay
    expect(flutterwaveBankCode("058")).toBe("058"); // GTBank is the same everywhere
  });

  it("builds a handle and sends the transfer in naira with our reference", async () => {
    const calls: { url: string; body: any }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: any) => {
      calls.push({ url, body: JSON.parse(init.body) });
      return json(200, { status: "success", data: { id: 4242, status: "NEW", reference: "WD-1" } });
    }));
    const handle = await createTransferRecipient({ secretKey: "k", accountName: "A", accountNumber: "0123456789", bankCode: "999992" });
    expect(handle).toBe("flw:100004:0123456789");
    const out = await initiateTransfer({ secretKey: "k", recipientCode: handle, amountMajor: 150.5, reason: "Wallet withdrawal", reference: "WD-1", currency: "NGN" });
    expect(out).toEqual({ status: "pending", transferCode: "4242", reference: "WD-1" });
    expect(calls[0].url).toBe("https://api.flutterwave.com/v3/transfers");
    expect(calls[0].body).toMatchObject({ account_bank: "100004", account_number: "0123456789", amount: 150.5, reference: "WD-1", currency: "NGN" });
  });

  it("a refused transfer throws an error the withdrawal flow already understands", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json(400, { status: "error", message: "IP not whitelisted" })));
    const err = await initiateTransfer({ secretKey: "k", recipientCode: "flw:058:0123456789", amountMajor: 1, reason: "r", reference: "WD-2" }).catch((e) => e);
    expect(err).toBeInstanceOf(FlutterwaveTransferError);
    expect(err).toBeInstanceOf(PaystackTransferError);
  });

  it("verify: found / not found / errors never read as not found", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json(200, { status: "success", data: [{ id: 7, reference: "WD-3", status: "SUCCESSFUL" }] })));
    expect(await verifyTransfer("k", "WD-3")).toEqual({ status: "success", transferCode: "7", found: true });
    vi.stubGlobal("fetch", vi.fn(async () => json(200, { status: "success", data: [] })));
    expect(await verifyTransfer("k", "WD-4")).toEqual({ status: null, transferCode: null, found: false });
    vi.stubGlobal("fetch", vi.fn(async () => json(500, { status: "error", message: "down" })));
    await expect(verifyTransfer("k", "WD-5")).rejects.toBeInstanceOf(FlutterwaveTransferError);
  });

  it("statuses map to the words the callers branch on", () => {
    expect(flutterwaveTransferStatus("SUCCESSFUL")).toBe("success");
    expect(flutterwaveTransferStatus("FAILED")).toBe("failed");
    expect(flutterwaveTransferStatus("NEW")).toBe("pending");
    expect(flutterwaveTransferStatus("PENDING")).toBe("pending");
  });

  it("rows from before the cutover are Paystack's", () => {
    expect(withdrawalProvider({ status: "pending" })).toBe("paystack");
    expect(withdrawalProvider(null)).toBe("paystack");
    expect(withdrawalProvider({ provider: "flutterwave" })).toBe("flutterwave");
  });
});
