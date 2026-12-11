import { trpc } from "@/lib/trpc";
import { useCapability } from "@/hooks/useCapability";
import DashboardLayout from "@/components/DashboardLayout";
import { CapabilityGuard } from "@/components/CapabilityGuard";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Calendar } from "@/components/ui/calendar";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { toast } from "sonner";
import { useEffect, useState } from "react";
import { Download, CalendarIcon, X, Check, ChevronsUpDown } from "lucide-react";
import { PlusCircle } from "lucide-react";
import { format } from "date-fns";
import type { DateRange } from "react-day-picker";
import { cn } from "@/lib/utils";

// === W58 statements ===
// Plain-language narration per wallet tx type — raw enums NEVER render.
// Portal pages are EN-only today (no client i18n framework in
// client/src/pages/portal); that precedent is kept here intentionally.
const TX_NARRATION: Record<string, string> = {
  escrow_credit: "Payment held in escrow",
  escrow_release: "Payment received",
  escrow_refund: "Refund to buyer",
  float_income: "Interest earned on balance",
  withdrawal: "Withdrawal to bank",
  fee_deduction: "Platform fee",
  loan_disbursement: "Loan disbursement",
  loan_repayment: "Loan repayment",
  wholesale_trade: "Wholesale trade settlement",
  fx_refund: "FX payout reversal",
};

/** True sign from the recorded balances (honest, per-row) with a static
 *  fallback for zero-delta rows. */
function txIsDebit(tx: { type: string; balanceBefore?: unknown; balanceAfter?: unknown }): boolean {
  const before = toNum(tx.balanceBefore as any);
  const after = toNum(tx.balanceAfter as any);
  if (after !== before) return after < before;
  return ["escrow_refund", "fee_deduction", "withdrawal", "loan_repayment"].includes(tx.type);
}

function narrate(tx: { type: string; description?: string | null; orderId?: string | null; reference?: string | null }): string {
  const base = TX_NARRATION[tx.type] ?? "Wallet transaction";
  const ref = tx.reference ?? null;
  return ref ? `${base} — Ref ${ref}` : base;
}
// === END W58 statements ===

// Coerce any backend amount (string/number/null/undefined/garbage) to a finite
// number so the page can never render NaN or crash on malformed data.
function toNum(val: string | number | null | undefined): number {
  const n = typeof val === "string" ? parseFloat(val) : (val ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function formatNGN(val: string | number | null | undefined) {
  return `₦${toNum(val).toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function toISODate(d: Date) {
  return d.toISOString().slice(0, 10);
}

// QA follow-up: "no tenant admin phone on file" used to be a dead-end toast
// on both the explicit payout-change step-up and a large withdrawal's own
// server-side step-up gate — nothing on this page (or anywhere a regular
// user could find) linked to where that's actually fixed.
function showStepUpError(e: any) {
  if (e?.data?.code === "PRECONDITION_FAILED" && /admin phone/i.test(e?.message ?? "")) {
    toast.error(e.message, {
      action: { label: "Register phone", onClick: () => { window.location.href = "/phone-auth"; } },
    });
  } else {
    toast.error(e?.message ?? "Step-up verification failed");
  }
}

type Bank = { code: string; name: string };

/** Search-and-pick a bank by name; the code it is paid through stays out of sight. */
function BankPicker({ id, banks, loading, code, label, onSelect }: {
  id?: string;
  banks: Bank[] | undefined;
  loading: boolean;
  code: string;
  label?: string;
  onSelect: (bank: Bank) => void;
}) {
  const [open, setOpen] = useState(false);
  const shown = label || banks?.find((b) => b.code === code)?.name;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          id={id}
          type="button"
          variant="outline"
          role="combobox"
          aria-expanded={open}
          disabled={loading}
          className="w-full justify-between font-normal"
        >
          <span className="truncate">{shown || (loading ? "Loading banks…" : "Select bank…")}</span>
          <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-[--radix-popover-trigger-width] p-0">
        <Command>
          <CommandInput placeholder="Search bank…" />
          <CommandList>
            <CommandEmpty>No match found.</CommandEmpty>
            <CommandGroup>
              {(banks ?? []).map((b) => (
                <CommandItem key={b.code} value={b.name} onSelect={() => { onSelect(b); setOpen(false); }}>
                  <Check className={cn("mr-2 h-4 w-4", code === b.code ? "opacity-100" : "opacity-0")} />
                  {b.name}
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

function MerchantWalletInner() {
  // Sourced from the session-derived tenant record (not the localStorage-backed
  // TenantContext switcher) — this page moves real money, so tenantId must
  // never be a stale/placeholder client-side value. See PortalDashboard.tsx
  // for the same fix.
  const { data: myTenant } = trpc.tenantPortal.getMyTenant.useQuery();
  const tenantId = myTenant?.id ?? "";
  const { has: hasCapability } = useCapability(tenantId);
  const canWithdraw = hasCapability("finance");
  const [withdrawOpen, setWithdrawOpen] = useState(false);
  const [withdrawAmount, setWithdrawAmount] = useState("");
  const [bankAccount, setBankAccount] = useState("");
  const [bankCode, setBankCode] = useState("");
  // === W65 conversational (R10) === smart default: prefill the W59 primary
  // payout account into the withdrawal dialog; edits are learning events.
  const { data: payoutDefault } = trpc.smartDefaults.forContext.useQuery(
    { tenantId, context: "payout_account" },
    { enabled: !!tenantId && withdrawOpen },
  );
  const recordPayoutCorrection = trpc.smartDefaults.correct.useMutation();
  useEffect(() => {
    const v = payoutDefault?.value as any;
    if (withdrawOpen && v && !bankAccount) {
      setBankAccount(v.accountNumber ?? "");
      setBankCode(v.bankCode ?? "");
      setSelectedBankLabel(v.accountName ?? "");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [payoutDefault, withdrawOpen]);
  // === END W65 conversational ===
  const [selectedBankLabel, setSelectedBankLabel] = useState("");
  const [csvLoading, setCsvLoading] = useState(false);
  // Date range picker state
  const [dateRangeOpen, setDateRangeOpen] = useState(false);
  const [dateRange, setDateRange] = useState<DateRange | undefined>(undefined);
  const [topUpOpen, setTopUpOpen] = useState(false);
  const [topUpAmount, setTopUpAmount] = useState("");
  const [topUpNote, setTopUpNote] = useState("");

  const { data: wallet, isLoading: walletLoading, refetch } = trpc.wallet.getBalance.useQuery({ tenantId }, { enabled: !!tenantId });
  const { data: txs, isLoading: txLoading } = trpc.wallet.listTransactions.useQuery({ tenantId, limit: 50 }, { enabled: !!tenantId });
  // === W58 statements === type filter chips + statement generate/download ===
  const [typeFilter, setTypeFilter] = useState<string>("all");
  const [statementMonth, setStatementMonth] = useState(""); // YYYY-MM
  const { data: statements, refetch: refetchStatements } = trpc.walletStatements.listStatements.useQuery({ tenantId }, { enabled: !!tenantId });
  const generateStatement = trpc.walletStatements.generateStatement.useMutation({
    onSuccess: () => { toast.success("Statement generated."); refetchStatements(); },
    onError: (e) => toast.error(e.message),
  });
  const downloadStatement = trpc.walletStatements.getStatementDownload.useMutation({
    onSuccess: (d) => window.open(d.url, "_blank", "noopener"),
    onError: (e) => toast.error(e.message),
  });
  const filteredTxs = (txs ?? []).filter((t) => typeFilter === "all" || t.type === typeFilter);
  const presentTypes = Array.from(new Set((txs ?? []).map((t) => t.type)));
  // === END W58 statements ===
  const { data: config } = trpc.escrow.getConfig.useQuery();
  // Bank list barely ever changes — cache it for the whole session rather
  // than refetching every time the withdrawal dialog opens.
  const { data: banks, isLoading: banksLoading, error: banksError } = trpc.wallet.listBanks.useQuery(undefined, { staleTime: Infinity });
  // The account holder's name is resolved from the bank (NIBSS lookup via
  // Paystack) once both fields are complete, rather than trusted as free
  // text — a typo or mismatch here would send real money to the wrong name.
  const {
    data: resolvedAccount,
    isFetching: resolvingAccount,
    error: resolveError,
  } = trpc.wallet.resolveAccount.useQuery(
    { accountNumber: bankAccount, bankCode },
    { enabled: bankAccount.length === 10 && !!bankCode, retry: false },
  );
  const utils = trpc.useUtils();

  const stepUpRequest = trpc.phoneAuth.stepUpRequest.useMutation();
  const updateBankDetails = trpc.wallet.updatePayoutBankDetails.useMutation();
  const withdraw = trpc.wallet.requestWithdrawal.useMutation({
    onSuccess: (data) => {
      toast.success(`Withdrawal of ${formatNGN(data.amount)} initiated. Ref: ${data.reference}`);
      setWithdrawOpen(false);
      refetch();
    },
    onError: showStepUpError,
  });

  // === W59 banking-pos === Payout Accounts card: verified multi-account
  // registry (fail-closed name enquiry server-side), setPrimary/disable.
  const { data: payoutAccounts, refetch: refetchPayoutAccounts } = trpc.payoutAccounts.list.useQuery(
    { tenantId }, { enabled: !!tenantId },
  );
  const [newAccountNumber, setNewAccountNumber] = useState("");
  const [newBankCode, setNewBankCode] = useState("");
  const newAccountReady = newAccountNumber.length === 10 && !!newBankCode;
  // Show whose account it is before it is saved.
  const newAccountName = trpc.wallet.resolveAccount.useQuery(
    { accountNumber: newAccountNumber, bankCode: newBankCode },
    { enabled: newAccountReady, retry: false },
  );
  const addPayoutAccount = trpc.payoutAccounts.add.useMutation({
    onSuccess: (r) => {
      toast.success(r.duplicate ? "That account is already saved." : `${r.account.accountName}'s account is saved.`);
      setNewAccountNumber("");
      setNewBankCode("");
      refetchPayoutAccounts();
    },
    onError: (e) => toast.error(e.message),
  });
  const setPrimaryAccount = trpc.payoutAccounts.setPrimary.useMutation({
    onSuccess: () => { toast.success("Primary account updated."); refetchPayoutAccounts(); },
    onError: (e) => toast.error(e.message),
  });
  const disableAccount = trpc.payoutAccounts.disable.useMutation({
    onSuccess: () => { toast.success("Account disabled."); refetchPayoutAccounts(); },
    onError: (e) => toast.error(e.message),
  });
  // === END W59 banking-pos ===
  const topUp = trpc.wallet.topUp.useMutation({
    onSuccess: (data: any) => {
      // topUp always returns a real provider checkout link (Paystack/
      // Flutterwave) — the wallet is only ever credited later, via webhook,
      // once the merchant actually completes payment there. Redirect rather
      // than just toasting, or the merchant has no way to actually pay.
      if (data?.paymentUrl) {
        window.location.href = data.paymentUrl;
        return;
      }
      toast.info(`Deposit of ${formatNGN(data.amount)} initiated (Ref: ${data.reference}). It will be credited once your payment provider confirms it.`);
      setTopUpOpen(false);
      setTopUpAmount("");
      setTopUpNote("");
      refetch();
    },
    onError: (e) => toast.error(e.message),
  });

  const isPspMode = config?.custodyMode === "psp";

  async function handleExportCsv(startDate?: string, endDate?: string) {
    setCsvLoading(true);
    try {
      const result = await utils.wallet.exportLedgerCsv.fetch({ tenantId, startDate, endDate });
      if (!result?.csv) { toast.info("No transactions found for the selected period."); return; }
      const blob = new Blob([result.csv], { type: "text/csv;charset=utf-8;" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url; a.download = result.filename;
      document.body.appendChild(a); a.click();
      document.body.removeChild(a); URL.revokeObjectURL(url);
      const rowMsg = result.rowCount != null ? ` (${result.rowCount} rows)` : "";
      toast.success(`Ledger exported${rowMsg}.`);
      setDateRangeOpen(false);
    } catch (e: any) {
      toast.error(e.message ?? "Export failed");
    } finally {
      setCsvLoading(false);
    }
  }

  function handleDateRangeExport() {
    if (dateRange?.from && dateRange?.to) {
      handleExportCsv(toISODate(dateRange.from), toISODate(dateRange.to));
    } else if (dateRange?.from) {
      handleExportCsv(toISODate(dateRange.from), undefined);
    } else {
      handleExportCsv();
    }
  }

  const dateRangeLabel = dateRange?.from
    ? dateRange.to
      ? `${format(dateRange.from, "MMM d, yyyy")} – ${format(dateRange.to, "MMM d, yyyy")}`
      : format(dateRange.from, "MMM d, yyyy")
    : "All time";

  return (
    <DashboardLayout>
    <div className="p-6 space-y-6">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <div>
          <h2 className="text-xl font-bold">Merchant Wallet</h2>
          <p className="text-sm text-muted-foreground mt-1">
            Custody mode:{" "}
            <Badge variant={isPspMode ? "default" : "secondary"} className="ml-1">
              {config?.custodyMode?.toUpperCase() ?? "—"}
            </Badge>
            {!isPspMode && (
              <span className="ml-2 text-xs text-muted-foreground">
                Wallet balances are tracked for reference. Withdrawals require PSP licence.
              </span>
            )}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {isPspMode && (
            <Button
              onClick={() => setWithdrawOpen(true)}
              disabled={!wallet || toNum(wallet.availableBalance) <= 0 || !canWithdraw}
              title={canWithdraw ? undefined : "Your role doesn't have the finance capability — withdrawals require owner, operator or finance"}
            >
              Request Withdrawal
            </Button>
          )}
          {isPspMode && (
            <Button variant="outline" onClick={() => setTopUpOpen(true)}>
              <PlusCircle className="h-4 w-4 mr-2" />
              Top Up
            </Button>
          )}
          <Button variant="outline" size="sm" onClick={() => setDateRangeOpen(true)}>
            <Download className="h-4 w-4 mr-2" />
            Export CSV
          </Button>
        </div>
      </div>

      {/* Balance Cards */}
      {walletLoading ? (
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
          {[...Array(4)].map((_, i) => <Skeleton key={i} className="h-24" />)}
        </div>
      ) : wallet ? (
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
          <Card>
            <CardContent className="pt-6">
              <p className="text-sm text-muted-foreground">Available Balance</p>
              <p className="text-2xl font-bold text-green-600">{formatNGN(wallet.availableBalance)}</p>
            </CardContent>
          </Card>
          <Card>
            <CardContent className="pt-6">
              <p className="text-sm text-muted-foreground">In Escrow</p>
              <p className="text-2xl font-bold text-yellow-600">{formatNGN(wallet.escrowBalance)}</p>
            </CardContent>
          </Card>
          <Card>
            <CardContent className="pt-6">
              <p className="text-sm text-muted-foreground">Total Earned</p>
              <p className="text-2xl font-bold">{formatNGN(wallet.totalEarned)}</p>
            </CardContent>
          </Card>
          <Card>
            <CardContent className="pt-6">
              <p className="text-sm text-muted-foreground">Total Withdrawn</p>
              <p className="text-2xl font-bold text-muted-foreground">{formatNGN(wallet.totalWithdrawn)}</p>
            </CardContent>
          </Card>
        </div>
      ) : (
        <Card>
          <CardContent className="pt-6 text-center text-muted-foreground py-12">
            No wallet found. A wallet will be created automatically when your first order is processed.
          </CardContent>
        </Card>
      )}

      {/* Transaction History */}
      <Card>
        <CardHeader>
          <div className="flex items-center justify-between">
            <CardTitle className="text-base">Transaction History</CardTitle>
            <Button variant="ghost" size="sm" onClick={() => setDateRangeOpen(true)} className="text-xs text-muted-foreground">
              <Download className="h-3.5 w-3.5 mr-1" />
              Export CSV
            </Button>
          </div>
        </CardHeader>
        <CardContent>
          {txLoading ? (
            <div className="space-y-2">{[...Array(5)].map((_, i) => <Skeleton key={i} className="h-12" />)}</div>
          ) : (txs ?? []).length === 0 ? (
            <p className="text-center text-muted-foreground py-8">No transactions yet</p>
          ) : (
            <div>
              {/* === W58 statements === type filter chips === */}
              <div className="flex flex-wrap gap-1.5 pb-3">
                {["all", ...presentTypes].map((t) => (
                  <button
                    key={t}
                    type="button"
                    onClick={() => setTypeFilter(t)}
                    className={cn(
                      "px-2.5 py-1 rounded-full text-xs border transition-colors",
                      typeFilter === t
                        ? "bg-primary text-primary-foreground border-primary"
                        : "bg-muted/40 text-muted-foreground hover:bg-muted",
                    )}
                  >
                    {t === "all" ? "All" : (TX_NARRATION[t] ?? "Transaction")}
                  </button>
                ))}
              </div>
              {/* header row: running balance column (statement-style) === */}
              <div className="hidden sm:flex items-center justify-between text-xs text-muted-foreground border-b pb-1.5">
                <span>Transaction</span>
                <span className="flex gap-6">
                  <span className="w-24 text-right">Amount</span>
                  <span className="w-24 text-right">Balance</span>
                </span>
              </div>
              <div className="space-y-0">
                {filteredTxs.map((tx, idx) => {
                  const debit = txIsDebit(tx);
                  return (
                    <div key={tx.id ?? idx} className="flex items-center justify-between py-3 border-b last:border-0">
                      <div className="min-w-0">
                        <p className="text-sm font-medium truncate">{narrate(tx)}</p>
                        <p className="text-xs text-muted-foreground">
                          {tx.createdAt ? new Date(tx.createdAt).toLocaleString() : "—"}
                          {tx.orderId ? "" : tx.reference ? "" : ""}
                        </p>
                      </div>
                      <div className="flex gap-6 items-center shrink-0">
                        <p className={cn("font-semibold w-24 text-right", debit ? "text-red-600" : "text-green-600")}>
                          {debit ? "−" : "+"}{formatNGN(tx.amount)}
                        </p>
                        <p className="text-xs text-muted-foreground w-24 text-right">{formatNGN(tx.balanceAfter)}</p>
                      </div>
                    </div>
                  );
                })}
                {filteredTxs.length === 0 && (
                  <p className="text-center text-muted-foreground py-6 text-sm">No transactions of this type</p>
                )}
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      {/* === W58 statements === bank-style PDF statements === */}
      <Card>
        <CardHeader>
          <div className="flex items-center justify-between">
            <CardTitle className="text-base">Statements</CardTitle>
            <div className="flex items-center gap-2">
              <Input
                type="month"
                value={statementMonth}
                onChange={(e) => setStatementMonth(e.target.value)}
                className="h-8 w-40 text-xs"
              />
              <Button
                variant="outline"
                size="sm"
                disabled={!statementMonth || generateStatement.isPending}
                onClick={() => generateStatement.mutate({ tenantId, month: statementMonth })}
              >
                {generateStatement.isPending ? "Generating…" : "Generate"}
              </Button>
            </div>
          </div>
        </CardHeader>
        <CardContent>
          {(statements ?? []).length === 0 ? (
            <p className="text-center text-muted-foreground py-6 text-sm">
              No statements yet — pick a month above, or ask for one in chat with STATEMENT.
            </p>
          ) : (
            <div className="space-y-0">
              {(statements ?? []).map((st) => (
                <div key={st.id} className="flex items-center justify-between py-2.5 border-b last:border-0">
                  <div>
                    <p className="text-sm font-medium">{st.periodStart} – {st.periodEnd}</p>
                    <p className="text-xs text-muted-foreground">
                      {st.txCount} transaction{st.txCount === 1 ? "" : "s"} · Closing {formatNGN(st.closingCents / 100)}
                    </p>
                  </div>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={downloadStatement.isPending}
                    onClick={() => downloadStatement.mutate({ tenantId, statementId: st.id })}
                  >
                    <Download className="h-3.5 w-3.5 mr-1" />
                    PDF
                  </Button>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
      {/* === END W58 statements === */}

      {/* Date Range Export Dialog */}
      <Dialog open={dateRangeOpen} onOpenChange={setDateRangeOpen}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <CalendarIcon className="h-4 w-4" />
              Export Ledger
            </DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            <p className="text-sm text-muted-foreground">
              Select a date range to export a filtered ledger, or export all transactions.
            </p>
            <div className="flex justify-center">
              <Calendar
                mode="range"
                selected={dateRange}
                onSelect={setDateRange}
                numberOfMonths={1}
                className="rounded-md border"
              />
            </div>
            {dateRange?.from && (
              <div className="flex items-center justify-between text-sm bg-muted rounded-md px-3 py-2">
                <span className="text-muted-foreground">Selected:</span>
                <span className="font-medium">{dateRangeLabel}</span>
                <Button variant="ghost" size="icon" className="h-5 w-5" onClick={() => setDateRange(undefined)}>
                  <X className="h-3 w-3" />
                </Button>
              </div>
            )}
          </div>
          <DialogFooter className="gap-2">
            <Button variant="outline" onClick={() => { setDateRange(undefined); handleExportCsv(); }} disabled={csvLoading}>
              Export All
            </Button>
            <Button onClick={handleDateRangeExport} disabled={csvLoading}>
              <Download className="h-4 w-4 mr-2" />
              {csvLoading ? "Exporting…" : dateRange?.from ? "Export Range" : "Export All"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Top-Up Dialog */}
      <Dialog open={topUpOpen} onOpenChange={setTopUpOpen}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <PlusCircle className="h-4 w-4 text-green-600" />
              Top Up Wallet
            </DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            <p className="text-sm text-muted-foreground">Deposit funds into your merchant wallet. Deposits are processed via your payment provider and credited on confirmation.</p>
            <div className="space-y-1">
              <Label>Amount (NGN)</Label>
              <Input type="number" value={topUpAmount} onChange={(e) => setTopUpAmount(e.target.value)} placeholder="e.g. 50000" min={1} />
            </div>
            <div className="space-y-1">
              <Label>Note (optional)</Label>
              <Input value={topUpNote} onChange={(e) => setTopUpNote(e.target.value)} placeholder="e.g. Initial deposit" />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setTopUpOpen(false)}>Cancel</Button>
            <Button
              className="bg-green-600 hover:bg-green-700 text-white"
              disabled={topUp.isPending || !topUpAmount || toNum(topUpAmount) <= 0}
              onClick={() => topUp.mutate({ tenantId, amount: toNum(topUpAmount), note: topUpNote || undefined })}
            >
              {topUp.isPending ? "Processing…" : "Confirm Top-Up"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Withdrawal Dialog */}
      <Dialog open={withdrawOpen} onOpenChange={setWithdrawOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Request Withdrawal</DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-1">
              <Label>Amount (NGN)</Label>
              <Input type="number" value={withdrawAmount} onChange={(e) => setWithdrawAmount(e.target.value)}
                placeholder="Enter amount" max={toNum(wallet?.availableBalance)} />
              <p className="text-xs text-muted-foreground">Available: {formatNGN(wallet?.availableBalance)}</p>
            </div>
            <div className="space-y-1">
              <Label>Bank Account Number</Label>
              <Input value={bankAccount} onChange={(e) => setBankAccount(e.target.value)} placeholder="0123456789" />
            </div>
            <div className="space-y-1">
              <Label>Bank</Label>
              <BankPicker
                banks={banks}
                loading={banksLoading}
                code={bankCode}
                label={selectedBankLabel}
                onSelect={(b) => { setBankCode(b.code); setSelectedBankLabel(b.name); }}
              />
            </div>
            <div className="space-y-1">
              <Label>Account Name</Label>
              <div className="flex items-center h-10 px-3 rounded-md border bg-muted/40 text-sm">
                {bankAccount.length !== 10 || !bankCode ? (
                  <span className="text-muted-foreground">Enter account number and bank to resolve</span>
                ) : resolvingAccount ? (
                  <span className="text-muted-foreground">Resolving…</span>
                ) : resolveError ? (
                  <span className="text-red-500">{resolveError.message}</span>
                ) : resolvedAccount ? (
                  <span className="font-medium">{resolvedAccount.accountName}</span>
                ) : (
                  <span className="text-muted-foreground">—</span>
                )}
              </div>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setWithdrawOpen(false)}>Cancel</Button>
            <Button
              disabled={withdraw.isPending || !withdrawAmount || toNum(withdrawAmount) <= 0 || (!resolvedAccount && !wallet?.bankAccountNumber)}
              onClick={async () => {
                try {
                  // Changing the payout destination is a separate, audited,
                  // step-up-gated action (W30) — an OTP is sent to the tenant
                  // admin phone before the new bank details are saved.
                  // === W65 conversational (R10): correction learning event ===
                  const suggested = (payoutDefault?.value as any)?.accountNumber;
                  if (suggested && bankAccount && bankAccount !== suggested) {
                    recordPayoutCorrection.mutate({
                      tenantId, app: "tenant-portal", context: "payout_account",
                      suggested: payoutDefault?.value, actual: { accountNumber: bankAccount, bankCode },
                    });
                  }
                  // === END W65 conversational ===
                  if (bankAccount && bankCode && resolvedAccount) {
                    const challenge = await stepUpRequest.mutateAsync({ tenantId, purpose: "payout_change" });
                    const otp = window.prompt(
                      `Enter the 6-digit verification code sent to the tenant admin phone (${challenge.phoneHint})`
                    );
                    if (!otp) return;
                    await updateBankDetails.mutateAsync({
                      tenantId,
                      bankAccountName: resolvedAccount.accountName,
                      bankAccountNumber: bankAccount,
                      bankCode,
                      stepUpChallengeId: challenge.challengeId,
                      stepUpOtp: otp,
                    });
                    toast.success("Payout bank details updated.");
                  }
                  withdraw.mutate({ tenantId, amount: toNum(withdrawAmount) });
                } catch (e: any) {
                  showStepUpError(e);
                }
              }}>
              {withdraw.isPending ? "Processing…" : "Submit Withdrawal"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {/* === W59 banking-pos === Payout Accounts card === */}
      <Card className="mt-4">
        <CardHeader><CardTitle>Bank account</CardTitle></CardHeader>
        <CardContent className="space-y-3">
          {(payoutAccounts ?? []).map((a: any) => (
            <div key={a.id} className="flex items-center justify-between gap-2 border-b pb-2">
              <div>
                <span className="font-medium">{a.accountName}</span>{" "}
                <span className="text-muted-foreground">{[banks?.find((b) => b.code === a.bankCode)?.name, `…${a.accountNumber.slice(-4)}`].filter(Boolean).join(" · ")}</span>
                {a.isPrimary && <Badge className="ml-2">Primary</Badge>}
                {a.status !== "active" && <Badge variant="outline" className="ml-2">{a.status}</Badge>}
              </div>
              <div className="flex gap-2">
                {!a.isPrimary && a.status === "active" && (
                  <Button size="sm" variant="outline" onClick={() => setPrimaryAccount.mutate({ tenantId, accountId: a.id })}>Set primary</Button>
                )}
                {a.status === "active" && (
                  <Button size="sm" variant="ghost" onClick={() => disableAccount.mutate({ tenantId, accountId: a.id })}>Disable</Button>
                )}
              </div>
            </div>
          ))}
          <div className="max-w-md space-y-4 pt-2">
            <div className="space-y-1">
              <Label htmlFor="payout-bank">Bank</Label>
              <BankPicker id="payout-bank" banks={banks} loading={banksLoading} code={newBankCode} onSelect={(b) => setNewBankCode(b.code)} />
              {banksError && <p className="text-sm text-red-600">We couldn't load the list of banks. Please refresh the page.</p>}
            </div>
            <div className="space-y-1">
              <Label htmlFor="payout-account">Account number</Label>
              <Input
                id="payout-account"
                inputMode="numeric"
                autoComplete="off"
                value={newAccountNumber}
                onChange={(e) => setNewAccountNumber(e.target.value.replace(/\D/g, "").slice(0, 10))}
                placeholder="10-digit account number"
              />
            </div>
            <div aria-live="polite" className="min-h-5 text-sm">
              {!newAccountReady ? null : newAccountName.isFetching ? (
                <span className="text-muted-foreground">Checking account…</span>
              ) : newAccountName.error ? (
                <span className="text-red-600">We couldn't find that account. Check the number and the bank.</span>
              ) : newAccountName.data ? (
                <span className="font-medium">{newAccountName.data.accountName}</span>
              ) : null}
            </div>
            <Button
              className="w-full"
              disabled={!newAccountReady || !newAccountName.data || newAccountName.isFetching || addPayoutAccount.isPending}
              onClick={() => addPayoutAccount.mutate({ tenantId, accountNumber: newAccountNumber, bankCode: newBankCode })}
            >{addPayoutAccount.isPending ? "Saving…" : "Save account"}</Button>
          </div>
        </CardContent>
      </Card>
      {/* === END W59 banking-pos === */}
    </div>
    </DashboardLayout>
  );
}

export default function MerchantWallet() {
  return (
    <CapabilityGuard cap="finance">
      <MerchantWalletInner />
    </CapabilityGuard>
  );
}
