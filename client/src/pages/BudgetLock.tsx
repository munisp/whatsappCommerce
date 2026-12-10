// === W71 budget-lock ===
import { useState } from "react";
import { trpc } from "@/lib/trpc";
import DashboardLayout from "@/components/DashboardLayout";
import { normalizeCustomerPhone, useShopId, validCustomerPhone } from "@/lib/useShopId";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Target, Loader2 } from "lucide-react";

export default function BudgetLock() {
  const shopId = useShopId();
  const [phone, setPhone] = useState("");
  const [budget, setBudget] = useState("30000");
  const [period, setPeriod] = useState<"weekly" | "monthly">("monthly");

  const setMutation = trpc.budgetLock.set.useMutation();
  const getQuery = trpc.budgetLock.get.useQuery(
    { tenantId: shopId, customerPhone: normalizeCustomerPhone(phone), period },
    { enabled: !!shopId && validCustomerPhone(phone) },
  );

  const handleSet = () => {
    if (!shopId || !validCustomerPhone(phone)) return;
    setMutation.mutate({
      tenantId: shopId,
      customerPhone: normalizeCustomerPhone(phone),
      budgetCents: Number(budget) * 100,
      period,
      warningThreshold: 80,
    });
  };

  return (
    <DashboardLayout>
    <div className="p-6 max-w-xl mx-auto">
      <h1 className="text-2xl font-bold mb-4 flex items-center gap-2">
        <Target className="w-6 h-6" />
        Budget Lock
      </h1>
      <div className="space-y-4">
        <div>
          <Label>Phone</Label>
          <Input value={phone} onChange={(e) => setPhone(e.target.value)} />
        </div>
        <div>
          <Label>Budget (NGN)</Label>
          <Input type="number" value={budget} onChange={(e) => setBudget(e.target.value)} />
        </div>
        <div>
          <Label>Period</Label>
          <select
            value={period}
            onChange={(e) => setPeriod(e.target.value as "weekly" | "monthly")}
            className="block w-full border rounded-md p-2"
          >
            <option value="weekly">Weekly</option>
            <option value="monthly">Monthly</option>
          </select>
        </div>
        <Button onClick={handleSet} disabled={setMutation.isPending}>
          {setMutation.isPending ? <Loader2 className="animate-spin w-4 h-4 mr-2" /> : null}
          Set Budget Lock
        </Button>
        {setMutation.data && (
          <div className="p-4 bg-green-50 rounded-lg">
            <p className="font-medium">Budget lock {setMutation.data.updated ? "updated" : "set"}!</p>
          </div>
        )}
      </div>
    </div>
    </DashboardLayout>
  );
}
