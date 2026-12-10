import { useActiveTenant } from "@/contexts/TenantContext";
import { Trash2 } from "lucide-react";
import { CategoryPicker } from "@/components/products/CategoryPicker";
import { CurrencySelect } from "@/components/products/CurrencySelect";
import { ProductPhotos } from "@/components/products/ProductPhotos";
import { DEFAULT_PRODUCT_CURRENCY } from "@shared/productOptions";
import { useCapability } from "@/hooks/useCapability";
import DashboardLayout from "@/components/DashboardLayout";
import { CapabilityGuard } from "@/components/CapabilityGuard";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { trpc } from "@/lib/trpc";
import { AlertTriangle, CheckCircle2, Download, ImageIcon, Package, Pencil, Plus, RefreshCw, TrendingUp, Upload, X, XCircle } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { useTableVirtualizer, VirtualTableBody } from "@/components/VirtualTable";

const statusColors: Record<string, string> = {
  active: "bg-green-500/20 text-green-400 border-green-500/30",
  inactive: "bg-yellow-500/20 text-yellow-400 border-yellow-500/30",
  archived: "bg-gray-500/20 text-gray-400 border-gray-500/30",
};

function ProductsInner() {
  const { activeTenantId: DEMO_TENANT } = useActiveTenant();
  const { has: hasCapability } = useCapability();
  const canEditCatalog = hasCapability("catalog");
  const [search, setSearch] = useState("");
  const [open, setOpen] = useState(false);
  // QA follow-up: this form used to omit currency entirely, so every product silently got the server's Zod
  // default (USD) regardless of the merchant's actual country — the "Price (NGN)" label below was a promise the
  // form never kept. Now explicit and editable, defaulting to NGN (this platform's primary market).
  const [form, setForm] = useState({ sku: "", name: "", description: "", category: "", price: "", compareAtPrice: "", currency: DEFAULT_PRODUCT_CURRENCY, stockQuantity: 0, photos: [] as string[] });
  // Found live 2026-09-26 (user: "everything should be naira"): the "NGN" default above was a hardcoded
  // literal, not actually derived from the tenant's own configured currency (Settings → Commerce →
  // Currency, now wired to tenants.defaultCurrency — see tenantConfig.ts's setCommerceConfig). Once a
  // merchant sets their real currency there, new products should default to it, not to a value this file
  // happens to hardcode.
  const { data: myTenant } = trpc.tenant.myTenant.useQuery();
  useEffect(() => {
    // USD is only the database's built-in default, never a choice a shop made here, so it means "not set": naira.
    if (open && myTenant?.currency && myTenant.currency !== "USD") {
      setForm((f) => ({ ...f, currency: myTenant.currency }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, myTenant?.currency]);
  // CSV import state
  const [csvOpen, setCsvOpen] = useState(false);
  const [csvRows, setCsvRows] = useState<Record<string, string>[]>([]);
  const [csvStep, setCsvStep] = useState<"upload" | "preview" | "result">("upload");
  const [importResult, setImportResult] = useState<{ inserted: number; skipped: number; errors: string[] } | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // === W64 intelligence (R3) === photo-first listing: upload photo →
  // catalogAI vision draft (title/desc/category/price band) → prefilled
  // editable form → publish via the EXISTING draft publish path.
  const [photoOpen, setPhotoOpen] = useState(false);
  const [photoDraft, setPhotoDraft] = useState<{
    draftId: string;
    name: string;
    description: string;
    category: string;
    price: string;
  } | null>(null);
  const photoInputRef = useRef<HTMLInputElement>(null);
  const draftFromPhotoMutation = trpc.catalogAI.draftFromPhoto.useMutation({
    onSuccess: (r) => {
      if (r.ok && r.draft) {
        setPhotoDraft({
          draftId: r.draft.id,
          name: r.draft.name ?? "",
          description: r.draft.description ?? "",
          category: r.draft.category ?? "",
          price: r.draft.suggestedPriceCents != null ? (r.draft.suggestedPriceCents / 100).toFixed(2) : "",
        });
        toast.success("Draft ready — review and publish");
      } else {
        toast.error("Could not analyse that photo — try a clearer product shot");
      }
    },
    onError: (e) => toast.error(e.message),
  });
  const publishDraftMutation = trpc.catalogAI.publishDraft.useMutation({
    onSuccess: (r) => {
      if (r.ok) {
        toast.success("Product published");
        setPhotoOpen(false);
        setPhotoDraft(null);
        refetch();
      } else {
        toast.error(`Publish failed: ${r.error}`);
      }
    },
    onError: (e) => toast.error(e.message),
  });
  const rejectDraftMutation = trpc.catalogAI.rejectDraft.useMutation();
  const handlePhotoFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = (ev) => resolve(ev.target?.result as string);
        reader.onerror = reject;
        reader.readAsDataURL(file);
      });
      const base64 = dataUrl.split(",")[1] ?? "";
      draftFromPhotoMutation.mutate({
        tenantId: DEMO_TENANT,
        imageBase64: base64,
        mimeType: (["image/jpeg", "image/png", "image/webp"].includes(file.type) ? file.type : "image/jpeg") as "image/jpeg" | "image/png" | "image/webp",
      });
    } catch {
      toast.error("Could not read that file");
    }
  };
  // === END W64 intelligence (R3) ===

  // The totals refresh with the list after every change (they stayed at 0 after a CSV import).
  const { data: stats, refetch: refetchStats } = trpc.product.stats.useQuery({ tenantId: DEMO_TENANT });
  // Fetch unfiltered list — the server-side filter uses case-sensitive SQL `like`
  // on name only, so searching is done client-side (case-insensitive) instead.
  const { data: productList, refetch } = trpc.product.list.useQuery({ tenantId: DEMO_TENANT });
  // Real category taxonomy (product_taxonomy, seeded Nigerian FMCG data) —
  // QA follow-up: category used to be free text, no consistency at all.
  const { data: taxonomyCategories } = trpc.taxonomy.categories.useQuery();
  const categoryOptions = Array.from(new Set([...(taxonomyCategories ?? []).map((c) => c.category), ...(productList ?? []).map((p) => p.category ?? "").filter(Boolean)]));

  // QA follow-up: there was no way to edit an existing product at all —
  // product.update existed server-side, nothing on this page ever called it.
  const [editingProduct, setEditingProduct] = useState<{
    id: string; compareAtPrice: string; photos: string[]; name: string; category: string; price: string; currency: string; stockQuantity: number; status: "active" | "inactive" | "archived";
  } | null>(null);
  const deleteMutation = trpc.product.delete.useMutation({
    onSuccess: (r) => { toast.success(r.removed === "archived" ? "Product removed. It's kept in past orders' history." : "Product deleted"); refetch(); refetchStats(); },
    onError: (e) => toast.error(e.message),
  });
  const updateMutation = trpc.product.update.useMutation({
    onSuccess: () => { toast.success("Product updated"); setEditingProduct(null); refetch(); refetchStats(); },
    onError: (e) => toast.error(e.message),
  });
  const q = search.trim().toLowerCase();
  const filteredProducts = !q
    ? (productList ?? [])
    : (productList ?? []).filter((p) =>
        p.name.toLowerCase().includes(q) ||
        p.sku.toLowerCase().includes(q) ||
        (p.category ?? "").toLowerCase().includes(q)
      );
  // === W48 perf (PERF-FE-4): virtualized product rows ===
  const { scrollRef, virtualizer } = useTableVirtualizer(filteredProducts.length, 53);
  // === W65 conversational (R10) === smart default: price band from catalogAI
  // comparables for the typed category; edits are captured as learning events.
  const recordPriceCorrection = trpc.smartDefaults.correct.useMutation();
  const { data: priceBand } = trpc.smartDefaults.forContext.useQuery(
    { tenantId: DEMO_TENANT, context: "price_band", category: form.category || undefined },
    { enabled: !!DEMO_TENANT && open && !!form.category.trim() },
  );
  const createMutation = trpc.product.create.useMutation({
    onSuccess: () => { toast.success("Product created"); setOpen(false); refetch(); refetchStats(); },
    onError: (e) => toast.error(e.message),
  });
  // === END W65 conversational ===
  // === W48 perf (PERF-FE-12): validation is a mutation, not a query — the
  // CSV payload is no longer serialized into a query key / refetched.
  const validateCsvMutation = trpc.product.validateCsv.useMutation();
  const importMutation = trpc.product.importCsv.useMutation({
    onSuccess: (result) => {
      setImportResult(result);
      setCsvStep("result");
      refetch(); refetchStats();
      if (result.inserted > 0) toast.success(`Imported ${result.inserted} products`);
    },
    onError: (e) => toast.error(e.message),
  });

  function parseCsvFile(file: File) {
    const reader = new FileReader();
    reader.onload = (e) => {
      const text = e.target?.result as string;
      const lines = text.split(/\r?\n/).filter(l => l.trim());
      if (lines.length < 2) { toast.error("CSV must have a header row and at least one data row"); return; }
      const headers = lines[0].split(",").map(h => h.trim().toLowerCase().replace(/\s+/g, "_"));
      const rows = lines.slice(1).map(line => {
        const vals = line.split(",").map(v => v.trim().replace(/^"|"$/g, ""));
        return Object.fromEntries(headers.map((h, i) => [h, vals[i] ?? ""])) as Record<string, string>;
      });
      setCsvRows(rows);
      validateCsvMutation.mutate({
        rows: rows.map(r => ({ sku: r.sku ?? "", name: r.name ?? "", price: r.price ?? "" })),
      });
      setCsvStep("preview");
    };
    reader.readAsText(file);
  }

  function downloadTemplate() {
    const csv = "sku,name,description,category,price,currency,stock_quantity,low_stock_threshold\nPROD-001,Sample Product,A great product,Electronics,1500.00,NGN,100,10";
    const blob = new Blob([csv], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a"); a.href = url; a.download = "product_import_template.csv"; a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <DashboardLayout>
      <div className="p-6 space-y-6">
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-2xl font-bold text-foreground">Products</h1>
            <p className="text-muted-foreground mt-1">Manage your product catalog</p>
          </div>
          <div className="flex gap-2">
            {/* CSV Import Dialog */}
            <Dialog open={csvOpen} onOpenChange={(v) => { setCsvOpen(v); if (!v) { setCsvStep("upload"); setCsvRows([]); setImportResult(null); validateCsvMutation.reset(); } }}>
              <DialogTrigger asChild>
                <Button
                  variant="outline"
                  className="gap-2 border-border bg-transparent"
                  disabled={!canEditCatalog}
                  title={canEditCatalog ? undefined : "Your role doesn't have the catalog capability — this requires owner, operator or catalog"}
                >
                  <Upload className="w-4 h-4" />Import CSV
                </Button>
              </DialogTrigger>
              <DialogContent className="bg-card border-border max-w-2xl">
                <DialogHeader><DialogTitle>Bulk Import Products</DialogTitle></DialogHeader>

                {csvStep === "upload" && (
                  <div className="space-y-4 mt-2">
                    <p className="text-sm text-muted-foreground">Upload a CSV with columns: <code className="bg-muted px-1 rounded text-xs">sku, name, description, category, price, currency, stock_quantity, low_stock_threshold</code></p>
                    <Button variant="outline" size="sm" className="gap-2 border-border bg-transparent" onClick={downloadTemplate}><Download className="w-3 h-3" />Download Template</Button>
                    <div
                      className="border-2 border-dashed border-border rounded-lg p-8 text-center cursor-pointer hover:border-primary/50 transition-colors"
                      onClick={() => fileInputRef.current?.click()}
                      onDragOver={(e) => e.preventDefault()}
                      onDrop={(e) => { e.preventDefault(); const f = e.dataTransfer.files[0]; if (f) parseCsvFile(f); }}
                    >
                      <Upload className="w-8 h-8 mx-auto text-muted-foreground mb-2" />
                      <p className="text-sm text-muted-foreground">Drag & drop a CSV file here, or click to browse</p>
                      <input ref={fileInputRef} type="file" accept=".csv" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) parseCsvFile(f); }} />
                    </div>
                  </div>
                )}

                {csvStep === "preview" && (
                  <div className="space-y-4 mt-2">
                    <div className="flex items-center justify-between">
                      <p className="text-sm text-muted-foreground">{csvRows.length} rows detected</p>
                      {validateCsvMutation.data && (
                        <Badge variant="outline" className={validateCsvMutation.data.valid ? "text-green-400 border-green-500/30" : "text-red-400 border-red-500/30"}>
                          {validateCsvMutation.data.valid ? <CheckCircle2 className="w-3 h-3 mr-1 inline" /> : <XCircle className="w-3 h-3 mr-1 inline" />}
                          {validateCsvMutation.data.valid ? "All rows valid" : `${validateCsvMutation.data.issues.length} issue(s)`}
                        </Badge>
                      )}
                    </div>
                    {validateCsvMutation.data && !validateCsvMutation.data.valid && (
                      <div className="bg-red-500/10 border border-red-500/20 rounded p-3 max-h-32 overflow-y-auto">
                        {validateCsvMutation.data.issues.slice(0, 10).map((issue, i) => (
                          <p key={i} className="text-xs text-red-400">Row {issue.row} — {issue.field}: {issue.message}</p>
                        ))}
                      </div>
                    )}
                    <div className="max-h-48 overflow-y-auto border border-border rounded">
                      <Table>
                        <TableHeader>
                          <TableRow className="border-border"><TableHead>SKU</TableHead><TableHead>Name</TableHead><TableHead>Price</TableHead><TableHead>Stock</TableHead></TableRow>
                        </TableHeader>
                        <TableBody>
                          {csvRows.slice(0, 20).map((r, i) => (
                            <TableRow key={i} className="border-border text-xs">
                              <TableCell className="font-mono">{r.sku}</TableCell>
                              <TableCell>{r.name}</TableCell>
                              <TableCell className="font-mono">{r.price}</TableCell>
                              <TableCell>{r.stock_quantity ?? "0"}</TableCell>
                            </TableRow>
                          ))}
                          {csvRows.length > 20 && <TableRow><TableCell colSpan={4} className="text-center text-xs text-muted-foreground">…and {csvRows.length - 20} more rows</TableCell></TableRow>}
                        </TableBody>
                      </Table>
                    </div>
                    <div className="flex gap-2 justify-end">
                      <Button variant="outline" className="border-border bg-transparent" onClick={() => setCsvStep("upload")}>Back</Button>
                      <Button
                        className="bg-primary text-primary-foreground"
                        disabled={importMutation.isPending || (validateCsvMutation.data ? !validateCsvMutation.data.valid : false)}
                        onClick={() => importMutation.mutate({
                          tenantId: DEMO_TENANT,
                          rows: csvRows.map(r => ({
                            sku: r.sku ?? "",
                            name: r.name ?? "",
                            description: r.description || undefined,
                            category: r.category || undefined,
                            price: r.price ?? "0",
                            currency: r.currency || "NGN",
                            stockQuantity: parseInt(r.stock_quantity ?? "0") || 0,
                            lowStockThreshold: parseInt(r.low_stock_threshold ?? "10") || 10,
                            imageUrl: r.image_url || undefined,
                          })),
                          skipDuplicates: true,
                        })}
                      >
                        {importMutation.isPending ? "Importing…" : `Import ${csvRows.length} Products`}
                      </Button>
                    </div>
                  </div>
                )}

                {csvStep === "result" && importResult && (
                  <div className="space-y-4 mt-2 text-center py-4">
                    <CheckCircle2 className="w-12 h-12 text-green-400 mx-auto" />
                    <h3 className="text-lg font-semibold">Import Complete</h3>
                    <div className="grid grid-cols-3 gap-3 text-sm">
                      <div className="bg-green-500/10 rounded p-3"><p className="text-2xl font-bold text-green-400">{importResult.inserted}</p><p className="text-muted-foreground">Imported</p></div>
                      <div className="bg-yellow-500/10 rounded p-3"><p className="text-2xl font-bold text-yellow-400">{importResult.skipped}</p><p className="text-muted-foreground">Skipped</p></div>
                      <div className="bg-red-500/10 rounded p-3"><p className="text-2xl font-bold text-red-400">{importResult.errors.length}</p><p className="text-muted-foreground">Errors</p></div>
                    </div>
                    {importResult.errors.length > 0 && (
                      <div className="bg-red-500/10 border border-red-500/20 rounded p-3 text-left max-h-32 overflow-y-auto">
                        {importResult.errors.map((e, i) => <p key={i} className="text-xs text-red-400">{e}</p>)}
                      </div>
                    )}
                    <Button className="bg-primary text-primary-foreground" onClick={() => setCsvOpen(false)}>Done</Button>
                  </div>
                )}
              </DialogContent>
            </Dialog>

            {/* === W64 intelligence (R3): photo-first listing dialog === */}
            <Dialog open={photoOpen} onOpenChange={(v) => { setPhotoOpen(v); if (!v) setPhotoDraft(null); }}>
              <DialogTrigger asChild>
                <Button variant="outline" className="gap-2 border-border bg-transparent"><ImageIcon className="w-4 h-4" />Add via photo</Button>
              </DialogTrigger>
              <DialogContent className="bg-card border-border">
                <DialogHeader><DialogTitle>Add Product via Photo</DialogTitle></DialogHeader>
                <div className="space-y-3 mt-2">
                  {!photoDraft ? (
                    <div
                      className="border-2 border-dashed border-border rounded-lg p-8 text-center cursor-pointer hover:border-primary/50 transition-colors"
                      onClick={() => photoInputRef.current?.click()}
                    >
                      <ImageIcon className="w-8 h-8 mx-auto text-muted-foreground mb-2" />
                      <p className="text-sm text-muted-foreground">
                        {draftFromPhotoMutation.isPending
                          ? "Analysing photo…"
                          : "Tap to upload a product photo — we'll draft the listing for you"}
                      </p>
                      <input
                        ref={photoInputRef}
                        type="file"
                        accept="image/jpeg,image/png,image/webp"
                        className="hidden"
                        onChange={handlePhotoFileChange}
                      />
                    </div>
                  ) : (
                    <>
                      <p className="text-xs text-muted-foreground">AI draft — edit anything, then publish.</p>
                      <div className="space-y-1">
                        <Label>Name</Label>
                        <Input value={photoDraft.name} onChange={(e) => setPhotoDraft({ ...photoDraft, name: e.target.value })} className="bg-input border-border" />
                      </div>
                      <div className="space-y-1">
                        <Label>Description</Label>
                        <Input value={photoDraft.description} onChange={(e) => setPhotoDraft({ ...photoDraft, description: e.target.value })} className="bg-input border-border" />
                      </div>
                      <div className="space-y-1">
                        <Label>Category</Label>
                        <Input value={photoDraft.category} onChange={(e) => setPhotoDraft({ ...photoDraft, category: e.target.value })} className="bg-input border-border" />
                      </div>
                      <div className="space-y-1">
                        <Label>Price (NGN)</Label>
                        <Input value={photoDraft.price} onChange={(e) => setPhotoDraft({ ...photoDraft, price: e.target.value })} className="bg-input border-border" />
                      </div>
                      <div className="flex gap-2 justify-end">
                        <Button
                          variant="outline"
                          className="border-border bg-transparent"
                          onClick={() => {
                            rejectDraftMutation.mutate({ tenantId: DEMO_TENANT, draftId: photoDraft.draftId });
                            setPhotoDraft(null);
                            setPhotoOpen(false);
                          }}
                        >
                          Discard
                        </Button>
                        <Button
                          className="bg-primary text-primary-foreground"
                          disabled={publishDraftMutation.isPending || !photoDraft.name.trim() || !photoDraft.price.trim()}
                          onClick={() => publishDraftMutation.mutate({
                            tenantId: DEMO_TENANT,
                            draftId: photoDraft.draftId,
                            name: photoDraft.name.trim(),
                            description: photoDraft.description,
                            category: photoDraft.category,
                            priceCents: Math.round(parseFloat(photoDraft.price) * 100),
                          })}
                        >
                          {publishDraftMutation.isPending ? "Publishing…" : "Publish"}
                        </Button>
                      </div>
                    </>
                  )}
                </div>
              </DialogContent>
            </Dialog>
            {/* === END W64 intelligence (R3) === */}

            {/* Single product add dialog */}
            <Dialog open={open} onOpenChange={setOpen}>
              <DialogTrigger asChild>
                <Button
                  className="bg-primary text-primary-foreground gap-2"
                  disabled={!canEditCatalog}
                  title={canEditCatalog ? undefined : "Your role doesn't have the catalog capability — this requires owner, operator or catalog"}
                >
                  <Plus className="w-4 h-4" />Add Product
                </Button>
              </DialogTrigger>
              <DialogContent className="bg-card border-border">
                <DialogHeader><DialogTitle>Add Product</DialogTitle></DialogHeader>
                <div className="space-y-3 mt-2">
                  {[
                    { key: "sku", label: "SKU", placeholder: "PROD-001" },
                    { key: "name", label: "Name", placeholder: "Product Name" },
                  ].map((f) => (
                    <div key={f.key} className="space-y-1">
                      <Label>{f.label}</Label>
                      <Input value={(form as any)[f.key]} onChange={(e) => setForm({ ...form, [f.key]: e.target.value })} placeholder={f.placeholder} className="bg-input border-border" />
                    </div>
                  ))}
                  {/* === W65 conversational (R10): price-band suggestion === */}
                  {!!priceBand?.value && (priceBand.value as any).suggestedPriceCents != null && (
                    <div className="flex items-center justify-between rounded-md border border-dashed border-border p-2 text-xs" data-testid="price-band-suggestion">
                      <span className="text-muted-foreground">
                        Suggested {(((priceBand.value as any).suggestedPriceCents) / 100).toFixed(2)} NGN
                        (band {(((priceBand.value as any).bandLowCents ?? 0) / 100).toFixed(2)}–{(((priceBand.value as any).bandHighCents ?? 0) / 100).toFixed(2)})
                        — {(priceBand as any).basis}
                      </span>
                      <Button type="button" variant="outline" size="sm"
                        onClick={() => setForm({ ...form, price: (((priceBand.value as any).suggestedPriceCents) / 100).toFixed(2) })}>
                        Apply
                      </Button>
                    </div>
                  )}
                  {/* === END W65 conversational === */}
                  <div className="space-y-1">
                    <Label>Was price (optional)</Label>
                    <Input value={form.compareAtPrice} onChange={(e) => setForm({ ...form, compareAtPrice: e.target.value })} placeholder="Shows this product as on sale" className="bg-input border-border" />
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <div className="space-y-1">
                      <Label>Price</Label>
                      <Input value={form.price} onChange={(e) => setForm({ ...form, price: e.target.value })} placeholder="1500.00" className="bg-input border-border" />
                    </div>
                    <div className="space-y-1">
                      <Label>Currency</Label>
                      <CurrencySelect value={form.currency} onChange={(currency) => setForm({ ...form, currency })} />
                    </div>
                  </div>
                  <div className="space-y-1">
                    <Label>Category</Label>
                    <CategoryPicker value={form.category} extra={categoryOptions} onChange={(category) => setForm({ ...form, category })} />
                  </div>
                  <div className="space-y-1">
                    <Label>Stock Quantity</Label>
                    <Input type="number" value={form.stockQuantity} onChange={(e) => setForm({ ...form, stockQuantity: parseInt(e.target.value) || 0 })} className="bg-input border-border" />
                  </div>
                  <div className="space-y-1">
                    <Label>Photos</Label>
                    <ProductPhotos tenantId={DEMO_TENANT} value={form.photos} onChange={(photos) => setForm({ ...form, photos })} />
                  </div>
                  <Button
                    className="w-full bg-primary text-primary-foreground"
                    onClick={() => createMutation.mutate({ tenantId: DEMO_TENANT, ...form, compareAtPrice: form.compareAtPrice || null })}
                    disabled={createMutation.isPending || !/^[A-Z]{3}$/.test(form.currency)}
                  >
                    {createMutation.isPending ? "Creating..." : "Create Product"}
                  </Button>
                </div>
              </DialogContent>
            </Dialog>
          </div>
        </div>

        <div className="grid grid-cols-3 gap-4">
          {[
            { label: "Total Products", value: stats?.total ?? 0, icon: Package, color: "text-foreground" },
            { label: "Active", value: stats?.active ?? 0, icon: TrendingUp, color: "text-green-400" },
            { label: "Low Stock", value: stats?.lowStock ?? 0, icon: AlertTriangle, color: "text-yellow-400" },
          ].map((s) => (
            <Card key={s.label} className="bg-card border-border">
              <CardContent className="p-4">
                <div className="flex items-center justify-between">
                  <div>
                    <p className="text-xs text-muted-foreground">{s.label}</p>
                    <p className={`text-2xl font-bold mt-1 ${s.color}`}>{s.value}</p>
                  </div>
                  <s.icon className={`w-8 h-8 ${s.color} opacity-50`} />
                </div>
              </CardContent>
            </Card>
          ))}
        </div>

        <div className="flex gap-3">
          <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search products..." className="max-w-xs bg-card border-border" />
        </div>

        <Card className="bg-card border-border">
          <CardHeader><CardTitle className="text-sm font-medium text-muted-foreground">Product Catalog</CardTitle></CardHeader>
          <CardContent className="p-0">
            <div ref={scrollRef} className="max-h-[560px] overflow-y-auto">
            <Table>
              <TableHeader className="sticky top-0 z-10 bg-card">
                <TableRow className="border-border hover:bg-transparent">
                  <TableHead className="w-12"></TableHead>
                  <TableHead>SKU</TableHead>
                  <TableHead>Name</TableHead>
                  <TableHead>Category</TableHead>
                  <TableHead>Price</TableHead>
                  <TableHead>Stock</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="w-12"></TableHead>
                </TableRow>
              </TableHeader>
              <VirtualTableBody
                rows={filteredProducts}
                virtualizer={virtualizer}
                colSpan={8}
                emptyState={
                  <div className="text-center text-muted-foreground py-8">{q ? `No products match "${search}".` : "No products yet. Add your first product or import via CSV."}</div>
                }
                renderRow={(p) => (
                  <TableRow key={p.id} className="border-border hover:bg-accent/30">
                    <TableCell>
                      {p.imageUrl ? (
                        <img src={p.imageUrl} alt={p.name} width={32} height={32} loading="lazy" decoding="async" className="w-8 h-8 object-contain rounded border border-border bg-muted" />
                      ) : (
                        <div className="w-8 h-8 rounded border border-border bg-muted flex items-center justify-center">
                          <ImageIcon className="w-3.5 h-3.5 text-muted-foreground/40" />
                        </div>
                      )}
                    </TableCell>
                    <TableCell className="font-mono text-xs">{p.sku}</TableCell>
                    <TableCell className="font-medium">{p.name}</TableCell>
                    <TableCell className="text-muted-foreground">{p.category ?? "—"}</TableCell>
                    <TableCell className="font-mono">{p.currency} {Number(p.price).toFixed(2)}</TableCell>
                    <TableCell className={p.stockQuantity <= (p.lowStockThreshold ?? 10) ? "text-yellow-400 font-mono" : "font-mono"}>{p.stockQuantity}</TableCell>
                    <TableCell><Badge variant="outline" className={statusColors[p.status] ?? ""}>{p.status}</Badge></TableCell>
                    <TableCell>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={!canEditCatalog}
                        title={canEditCatalog ? "Edit product" : "Your role doesn't have the catalog capability"}
                        onClick={() => setEditingProduct({
                          id: p.id, name: p.name, category: p.category ?? "", price: String(p.price), compareAtPrice: String(((p.metadata ?? {}) as { compareAtPrice?: unknown }).compareAtPrice ?? ""), photos: [p.imageUrl, ...((((p.metadata ?? {}) as { images?: unknown }).images as string[] | undefined) ?? [])].filter((x): x is string => typeof x === "string" && !!x), currency: p.currency, stockQuantity: p.stockQuantity, status: p.status,
                        })}
                      >
                        <Pencil className="w-4 h-4 text-muted-foreground hover:text-foreground" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={!canEditCatalog || deleteMutation.isPending}
                        aria-label={`Delete ${p.name}`}
                        title={canEditCatalog ? "Delete product" : "Your role doesn't have the catalog capability"}
                        onClick={() => { if (window.confirm(`Delete ${p.name}? Customers will no longer see it. Past orders keep their record of it.`)) deleteMutation.mutate({ tenantId: DEMO_TENANT, id: p.id }); }}
                      >
                        <Trash2 className="w-4 h-4 text-muted-foreground hover:text-destructive" />
                      </Button>
                    </TableCell>
                  </TableRow>
                )}
              />
            </Table>
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Edit product dialog */}
      <Dialog open={!!editingProduct} onOpenChange={(v) => !v && setEditingProduct(null)}>
        <DialogContent className="bg-card border-border">
          <DialogHeader><DialogTitle>Edit Product</DialogTitle></DialogHeader>
          {editingProduct && (
            <div className="space-y-3 mt-2">
              <div className="space-y-1">
                <Label>Name</Label>
                <Input
                  value={editingProduct.name}
                  onChange={(e) => setEditingProduct({ ...editingProduct, name: e.target.value })}
                  className="bg-input border-border"
                />
              </div>
              <div className="space-y-1">
                <Label>Category</Label>
                <CategoryPicker key={editingProduct.id} value={editingProduct.category} extra={categoryOptions} onChange={(category) => setEditingProduct({ ...editingProduct, category })} />
              </div>
              <div className="space-y-1">
                <Label>Photos</Label>
                <ProductPhotos tenantId={DEMO_TENANT} value={editingProduct.photos} onChange={(photos) => setEditingProduct({ ...editingProduct, photos })} />
              </div>
              <div className="space-y-1">
                <Label>Was price (optional)</Label>
                <Input
                  value={editingProduct.compareAtPrice}
                  onChange={(e) => setEditingProduct({ ...editingProduct, compareAtPrice: e.target.value })}
                  placeholder="Shows this product as on sale"
                  className="bg-input border-border"
                />
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div className="space-y-1">
                  <Label>Price</Label>
                  <Input
                    value={editingProduct.price}
                    onChange={(e) => setEditingProduct({ ...editingProduct, price: e.target.value })}
                    className="bg-input border-border"
                  />
                </div>
                <div className="space-y-1">
                  <Label>Currency</Label>
                  <CurrencySelect value={editingProduct.currency} onChange={(currency) => setEditingProduct({ ...editingProduct, currency })} />
                </div>
              </div>
              <div className="space-y-1">
                <Label>Stock Quantity</Label>
                <Input
                  type="number"
                  value={editingProduct.stockQuantity}
                  onChange={(e) => setEditingProduct({ ...editingProduct, stockQuantity: parseInt(e.target.value) || 0 })}
                  className="bg-input border-border"
                />
              </div>
              <div className="space-y-1">
                <Label>Status</Label>
                <Select value={editingProduct.status} onValueChange={(v) => setEditingProduct({ ...editingProduct, status: v as "active" | "inactive" | "archived" })}>
                  <SelectTrigger className="bg-input border-border"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="active">Active</SelectItem>
                    <SelectItem value="inactive">Inactive</SelectItem>
                    <SelectItem value="archived">Archived</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <Button
                className="w-full bg-primary text-primary-foreground"
                disabled={updateMutation.isPending || !/^[A-Z]{3}$/.test(editingProduct.currency)}
                onClick={() => updateMutation.mutate({ tenantId: DEMO_TENANT, ...editingProduct })}
              >
                {updateMutation.isPending ? "Saving..." : "Save Changes"}
              </Button>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </DashboardLayout>
  );
}

export default function Products() {
  return (
    <CapabilityGuard cap="catalog">
      <ProductsInner />
    </CapabilityGuard>
  );
}
