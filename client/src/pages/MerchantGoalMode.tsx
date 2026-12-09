// === W71 merchant-goal-mode ===
import { useState } from "react";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Target, Loader2 } from "lucide-react";

export default function MerchantGoalMode() {
  const [productId, setProductId] = useState("");
  const [targetUnits, setTargetUnits] = useState("200");
  const [discountBps, setDiscountBps] = useState("500");

  const draftMutation = trpc.merchantGoal.draft.useMutation();
  const listQuery = trpc.merchantGoal.list.useQuery(
    { tenantId: "demo" },
    { enabled: false },
  );

  const handleDraft = () => {
    draftMutation.mutate({
      tenantId: "demo",
      productId: productId || "demo-product",
      targetUnits: Number(targetUnits),
      discountBps: Number(discountBps),
    });
  };

  return (
    <div className="p-6 max-w-xl mx-auto">
      <h1 className="text-2xl font-bold mb-4 flex items-center gap-2">
        <Target className="w-6 h-6" />
        Merchant Goal Mode
      </h1>
      <div className="space-y-4">
        <div>
          <Label>Product ID</Label>
          <Input value={productId} onChange={(e) => setProductId(e.target.value)} placeholder="demo-product" />
        </div>
        <div>
          <Label>Target Units</Label>
          <Input type="number" value={targetUnits} onChange={(e) => setTargetUnits(e.target.value)} />
        </div>
        <div>
          <Label>Discount (basis points, 500 = 5%)</Label>
          <Input type="number" value={discountBps} onChange={(e) => setDiscountBps(e.target.value)} />
        </div>
        <Button onClick={handleDraft} disabled={draftMutation.isPending}>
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
  );
}
