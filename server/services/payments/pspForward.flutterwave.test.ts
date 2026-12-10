import { describe, expect, it } from "vitest";
import { flutterwaveForwardTarget, flutterwaveForwardTargets } from "./pspForward";

const VOS = "http://svc-collections.volumeos.svc.cluster.local/v1/collections/webhooks/flutterwave";
const targets = flutterwaveForwardTargets(JSON.stringify({ "vos-": VOS, "KF-": "ignore", "bad prefix": VOS, "x-": "ftp://nope" }));

describe("Flutterwave webhook forwarding (one account, three platforms)", () => {
  it("keeps only valid prefixes and http(s)/ignore targets", () => {
    expect(targets).toEqual({ "vos-": VOS, "KF-": "ignore" });
    expect(flutterwaveForwardTargets("not json")).toEqual({});
    expect(flutterwaveForwardTargets(undefined)).toEqual({});
  });

  it("routes by the tx_ref prefix of charges and the reference of transfers", () => {
    expect(flutterwaveForwardTarget({ event: "charge.completed", data: { tx_ref: "vos-sub-03-growth-1" } }, targets)).toBe(VOS);
    expect(flutterwaveForwardTarget({ event: "charge.completed", data: { tx_ref: "KF-ESCROW-ab12" } }, targets)).toBe("ignore");
    expect(flutterwaveForwardTarget({ event: "transfer.completed", data: { reference: "KF-PAYOUT-9" } }, targets)).toBe("ignore");
  });

  it("leaves OAK's own payments with OAK", () => {
    expect(flutterwaveForwardTarget({ event: "charge.completed", data: { tx_ref: "TOPUP-1763-ABC-123" } }, targets)).toBeNull();
    expect(flutterwaveForwardTarget({ event: "charge.completed", data: { tx_ref: "INV-PAY-1-2-3" } }, targets)).toBeNull();
    expect(flutterwaveForwardTarget({ event: "charge.completed", data: {} }, targets)).toBeNull();
    expect(flutterwaveForwardTarget({ event: "charge.completed", data: { tx_ref: "vos-x" } }, {})).toBeNull();
  });
});
