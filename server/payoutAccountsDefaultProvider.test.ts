/** A merchant only gives a bank and an account number; the account is checked with the provider that pays withdrawals. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const addPayoutAccount = vi.fn(async (_db: unknown, input: any) => ({ account: { accountName: "ADA OBI", ...input }, duplicate: false }));
const payoutRail = vi.fn();
vi.mock("./db", async (orig) => ({ ...(await orig<typeof import("./db")>()), getDb: async () => ({}) }));
vi.mock("./services/payoutAccounts", () => ({ addPayoutAccount }));
vi.mock("./services/payments/payoutRail", () => ({ payoutRail }));

import { payoutAccountsRouter } from "./routers/payoutAccounts";

const caller = () => payoutAccountsRouter.createCaller({ user: { id: 1, role: "admin", tenantId: null }, req: { headers: {} }, res: {} } as any);
const input = { tenantId: "t1", bankCode: "999992", accountNumber: "0123456789" };

describe("payoutAccounts.add without a provider", () => {
  beforeEach(() => { addPayoutAccount.mockClear(); });

  it("uses the provider that pays withdrawals", async () => {
    payoutRail.mockReturnValue({ provider: "flutterwave" });
    await caller().add(input);
    expect(addPayoutAccount.mock.calls[0][1]).toMatchObject({ ...input, provider: "flutterwave" });
  });

  it("saves nothing when payouts aren't set up", async () => {
    payoutRail.mockReturnValue(null);
    await expect(caller().add(input)).rejects.toThrow("Payouts aren't set up yet.");
    expect(addPayoutAccount).not.toHaveBeenCalled();
  });
});
