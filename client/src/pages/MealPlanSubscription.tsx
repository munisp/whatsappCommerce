// === W70 gift-mealplan-group === Feature 5: Meal-Plan Subscription
import { useState } from "react";
import { trpc } from "@/lib/trpc";
import { normalizeCustomerPhone, useShopId, validCustomerPhone } from "@/lib/useShopId";
import DashboardLayout from "@/components/DashboardLayout";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Loader2, Calendar, Check, X } from "lucide-react";

export default function MealPlanSubscription() {
  const [goalText, setGoalText] = useState("");
  const [budgetCents, setBudgetCents] = useState("");
  const [planId, setPlanId] = useState<string | null>(null);
  const [reply, setReply] = useState("");
  const shopId = useShopId();
  const [customerPhone, setCustomerPhone] = useState("");

  const startMutation = trpc.goalBasket.startMealPlan.useMutation({
    onSuccess: (data) => {
      setPlanId(data.planId);
      setReply(data.reply);
    },
  });

  const cancelMutation = trpc.goalBasket.cancelMealPlan.useMutation({
    onSuccess: (data) => setReply(data.reply),
  });

  const handleStart = () => {
    if (!goalText.trim() || !shopId || !validCustomerPhone(customerPhone)) return;
    startMutation.mutate({
      tenantId: shopId,
      customerPhone: normalizeCustomerPhone(customerPhone),
      goalText: goalText.trim(),
      budgetCents: budgetCents ? parseInt(budgetCents) * 100 : undefined,
    });
  };

  const handleCancel = () => {
    if (!planId) return;
    cancelMutation.mutate({ planId });
  };

  return (
    <DashboardLayout>
      <div className="space-y-6">
        <h1 className="text-2xl font-bold flex items-center gap-2">
          <Calendar className="w-6 h-6" /> Meal Plan Subscription
        </h1>
        <Card>
          <CardHeader>
            <CardTitle>Create Weekly Meal Plan</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <Input
              placeholder="Customer's WhatsApp number (e.g. 0803 123 4567)"
              inputMode="tel"
              value={customerPhone}
              onChange={(e) => setCustomerPhone(e.target.value)}
            />
            {customerPhone && !validCustomerPhone(customerPhone) && <p className="text-xs text-destructive">Enter a Nigerian mobile number, e.g. 0803 123 4567.</p>}
            <Input
              placeholder="Describe your meal plan (e.g., 'weekly groceries for family of 4')"
              value={goalText}
              onChange={(e) => setGoalText(e.target.value)}
            />
            <Input
              placeholder="Weekly budget (NGN)"
              type="number"
              value={budgetCents}
              onChange={(e) => setBudgetCents(e.target.value)}
            />
            {startMutation.error && <p className="text-sm text-destructive">{startMutation.error.message}</p>}
            <Button onClick={handleStart} disabled={startMutation.isPending || !shopId || !goalText.trim() || !validCustomerPhone(customerPhone)}>
              {startMutation.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : "Create Meal Plan"}
            </Button>
          </CardContent>
        </Card>

        {reply && (
          <Card>
            <CardContent className="pt-6 whitespace-pre-line">{reply}</CardContent>
          </Card>
        )}

        {planId && (
          <Button onClick={handleCancel} disabled={cancelMutation.isPending} variant="destructive" className="w-full">
            {cancelMutation.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : <><X className="w-4 h-4 mr-2" /> Cancel Meal Plan</>}
          </Button>
        )}
      </div>
    </DashboardLayout>
  );
}
