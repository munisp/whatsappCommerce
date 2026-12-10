// === W71 merchant-goal-mode ===
import { useState } from "react";
import { trpc } from "@/lib/trpc";
import DashboardLayout from "@/components/DashboardLayout";
import { useShopId } from "@/lib/useShopId";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Target, Loader2 } from "lucide-react";

export default function MerchantGoalMode() {
  const shopId = useShopId();
  const { data: products } = trpc.product.list.useQuery({ tenantId: shopId, limit: 200 }, { enabled: !!shopId });
  const [productId, setProductId] = useState("");
  const [targetUnits, setTargetUnits] = useState("200");
  const [discountBps, setDiscountBps] = useState("500");

  const draftMutation = trpc.merchantGoal.draft.useMutation();
  const listQuery = trpc.merchantGoal.list.useQuery(
    { tenantId: shopId },
    { enabled: !!shopId },
  );

  const handleDraft = () => {
    if (!shopId || !productId) return;
    draftMutation.mutate({
      tenantId: shopId,
      productId,
      targetUnits: Number(targetUnits),
      discountBps: Number(discountBps),
    });
  };

  return (
    <DashboardLayout>
    <div className="p-6 max-w-xl mx-auto">
      <h1 className="text-2xl font-bold mb-4 flex items-center gap-2">
        <Target className="w-6 h-6" />
        Merchant Goal Mode
      </h1>
      <div className="space-y-4">
        <div>
          <Label>Product</Label>
          <select className="w-full rounded-md border bg-background px-3 py-2 text-sm" value={productId} onChange={(e) => setProductId(e.target.value)}>
            <option value="">Choose one of your products</option>
            {(products ?? []).map((p: { id: string; name: string }) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </div>
        <div>
          <Label>Target Units</Label>
          <Input type="number" value={targetUnits} onChange={(e) => setTargetUnits(e.target.value)} />
        </div>
        <div>
          <Label>Discount (basis points, 500 = 5%)</Label>
          <Input type="number" value={discountBps} onChange={(e) => setDiscountBps(e.target.value)} />
        </div>
        {draftMutation.error && <p className="text-sm text-destructive">{draftMutation.error.message}</p>}
        <Button onClick={handleDraft} disabled={draftMutation.isPending || !shopId || !productId}>
          {draftMutation.isPending ? <Loader2 className="animate-spin w-4 h-4 mr-2" /> : null}
          Draft Promo Campaign
        </Button>
        {draftMutation.data && (
          <div className="p-4 bg-green-50 rounded-lg">
            <p className="font-medium">Draft ready: {draftMutation.data.title}</p>
            <p className="text-sm text-muted-foreground">Target buyers: {draftMutation.data.targetBuyers}</p>
          </div>
        )}
      </div>
    </div>
    </DashboardLayout>
  );
}
