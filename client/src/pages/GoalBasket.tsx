// === W68 goal-basket ===
import { useState } from "react";
import { useLocation } from "wouter";
import { trpc } from "@/lib/trpc";
import DashboardLayout from "@/components/DashboardLayout";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Separator } from "@/components/ui/separator";
import { Loader2, ShoppingCart, ChefHat, ShoppingBag, Truck, Plus, Minus, X, Check } from "lucide-react";

interface BasketItem {
  productId: string;
  productName: string;
  quantity: number;
  unitPriceCents: number;
  currency: string;
  merchantId: string;
}

interface AddonItem {
  productId: string;
  name: string;
  unitPriceCents: number;
  currency: string;
  reason: string;
}

export default function GoalBasket() {
  const [, setLocation] = useLocation();
  const [goalText, setGoalText] = useState("");
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [state, setState] = useState<string | null>(null);
  const [matchedItems, setMatchedItems] = useState<BasketItem[]>([]);
  const [unmatchedItems, setUnmatchedItems] = useState<string[]>([]);
  const [addons, setAddons] = useState<AddonItem[]>([]);
  const [services, setServices] = useState({ chef: false, shopper: false, delivery: false });
  const [reply, setReply] = useState("");

  const startMutation = trpc.goalBasket.start.useMutation({
    onSuccess: (data) => {
      setSessionId(data.sessionId);
      setReply(data.reply);
      if (!data.needsClarification) {
        refetchState();
      }
    },
  });

  const { data: sessionData, refetch: refetchState } = trpc.goalBasket.get.useQuery(
    { sessionId: sessionId ?? "" },
    { enabled: !!sessionId },
  );

  const updateItemMutation = trpc.goalBasket.updateItem.useMutation({
    onSuccess: () => refetchState(),
  });

  const toggleAddonMutation = trpc.goalBasket.toggleAddon.useMutation({
    onSuccess: () => refetchState(),
  });

  const toggleServiceMutation = trpc.goalBasket.toggleService.useMutation({
    onSuccess: () => refetchState(),
  });

  const confirmMutation = trpc.goalBasket.confirm.useMutation({
    onSuccess: (data) => {
      setReply(data.reply);
      setState("confirmed");
    },
  });

  const cancelMutation = trpc.goalBasket.cancel.useMutation({
    onSuccess: (data) => {
      setReply(data.reply);
      setState("cancelled");
    },
  });

  // Derive state from query data
  const s = sessionData as any;
  const displayItems: BasketItem[] = s?.matchedItems ?? matchedItems;
  const displayUnmatched: string[] = s?.unmatchedItems ?? unmatchedItems;
  const displayAddons: AddonItem[] = s?.addons ?? addons;
  const displayServices = s?.services ?? services;
  const displayState = s?.state ?? state;

  const totalCents = displayItems.reduce((sum, it) => sum + it.unitPriceCents * it.quantity, 0);
  const merchantCount = new Set(displayItems.map((it) => it.merchantId)).size;

  const handleStart = () => {
    if (!goalText.trim()) return;
    startMutation.mutate({
      tenantId: "demo-tenant",
      waPhoneNumber: "web-user",
      goalText: goalText.trim(),
    });
  };

  const handleUpdateQty = (productId: string, delta: number) => {
    const it = displayItems.find((i) => i.productId === productId);
    if (!it) return;
    const qty = Math.max(1, it.quantity + delta);
    updateItemMutation.mutate({ sessionId: sessionId!, productId, quantity: qty });
  };

  const handleToggleAddon = (productId: string) => {
    toggleAddonMutation.mutate({ sessionId: sessionId!, productId });
  };

  const handleToggleService = (svc: "chef" | "shopper" | "delivery") => {
    toggleServiceMutation.mutate({ sessionId: sessionId!, service: svc });
  };

  const handleConfirm = () => {
    if (!sessionId) return;
    confirmMutation.mutate({ sessionId });
  };

  const handleCancel = () => {
    if (!sessionId) return;
    cancelMutation.mutate({ sessionId });
  };

  return (
    <DashboardLayout>
      <div className="max-w-2xl mx-auto p-4 space-y-4">
        <h1 className="text-2xl font-bold flex items-center gap-2">
          <ShoppingCart className="h-6 w-6" /> Goal-to-Basket
        </h1>

        {!sessionId && (
          <Card>
            <CardHeader>
              <CardTitle>What are you making or buying for?</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              <textarea
                className="w-full h-24 rounded-md border bg-background px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-primary resize-none"
                placeholder="e.g. Jollof rice for 10 people tomorrow evening"
                value={goalText}
                onChange={(e) => setGoalText(e.target.value)}
              />
              <Button onClick={handleStart} disabled={startMutation.isPending} className="w-full">
                {startMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : "Build Basket"}
              </Button>
            </CardContent>
          </Card>
        )}

        {reply && (
          <Card className="bg-muted">
            <CardContent className="pt-4 whitespace-pre-line text-sm">{reply}</CardContent>
          </Card>
        )}

        {displayItems.length > 0 && displayState !== "confirmed" && displayState !== "cancelled" && (
          <Card>
            <CardHeader>
              <CardTitle className="text-lg">Basket Items</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              {displayItems.map((it) => (
                <div key={it.productId} className="flex items-center justify-between">
                  <div>
                    <div className="font-medium">{it.productName}</div>
                    <div className="text-xs text-muted-foreground">
                      {it.currency} {(it.unitPriceCents / 100).toFixed(2)} each
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <Button variant="outline" size="icon" className="h-7 w-7" onClick={() => handleUpdateQty(it.productId, -1)}>
                      <Minus className="h-3 w-3" />
                    </Button>
                    <span className="text-sm w-6 text-center">{it.quantity}</span>
                    <Button variant="outline" size="icon" className="h-7 w-7" onClick={() => handleUpdateQty(it.productId, 1)}>
                      <Plus className="h-3 w-3" />
                    </Button>
                  </div>
                </div>
              ))}
              <Separator />
              <div className="flex justify-between font-semibold">
                <span>Total</span>
                <span>NGN {(totalCents / 100).toFixed(2)}</span>
              </div>
              <div className="text-xs text-muted-foreground">{merchantCount} merchant(s)</div>
            </CardContent>
          </Card>
        )}

        {displayUnmatched.length > 0 && displayState !== "confirmed" && displayState !== "cancelled" && (
          <Card className="border-yellow-200 bg-yellow-50">
            <CardHeader>
              <CardTitle className="text-sm text-yellow-800">Not Found</CardTitle>
            </CardHeader>
            <CardContent>
              {displayUnmatched.map((u) => (
                <div key={u} className="text-sm text-yellow-700">• {u}</div>
              ))}
            </CardContent>
          </Card>
        )}

        {displayAddons.length > 0 && displayState !== "confirmed" && displayState !== "cancelled" && (
          <Card>
            <CardHeader>
              <CardTitle className="text-lg">Suggested Add-ons</CardTitle>
            </CardHeader>
            <CardContent className="space-y-2">
              {displayAddons.map((a) => (
                <div key={a.productId} className="flex items-center justify-between">
                  <div>
                    <div className="text-sm">{a.name}</div>
                    <div className="text-xs text-muted-foreground">{a.reason}</div>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="text-xs">{a.currency} {(a.unitPriceCents / 100).toFixed(2)}</span>
                    <Button variant="ghost" size="icon" className="h-7 w-7" onClick={() => handleToggleAddon(a.productId)}>
                      <Plus className="h-3 w-3" />
                    </Button>
                  </div>
                </div>
              ))}
            </CardContent>
          </Card>
        )}

        {sessionId && displayState !== "confirmed" && displayState !== "cancelled" && (
          <Card>
            <CardHeader>
              <CardTitle className="text-lg">Services</CardTitle>
            </CardHeader>
            <CardContent className="flex gap-3">
              <Button
                variant={displayServices.chef ? "default" : "outline"}
                size="sm"
                onClick={() => handleToggleService("chef")}
                className="flex items-center gap-1"
              >
                <ChefHat className="h-3 w-3" /> Chef
              </Button>
              <Button
                variant={displayServices.shopper ? "default" : "outline"}
                size="sm"
                onClick={() => handleToggleService("shopper")}
                className="flex items-center gap-1"
              >
                <ShoppingBag className="h-3 w-3" /> Shopper
              </Button>
              <Button
                variant={displayServices.delivery ? "default" : "outline"}
                size="sm"
                onClick={() => handleToggleService("delivery")}
                className="flex items-center gap-1"
              >
                <Truck className="h-3 w-3" /> Delivery
              </Button>
            </CardContent>
          </Card>
        )}

        {sessionId && displayState !== "confirmed" && displayState !== "cancelled" && (
          <div className="flex gap-3">
            <Button onClick={handleConfirm} disabled={confirmMutation.isPending || displayItems.length === 0} className="flex-1">
              {confirmMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <><Check className="h-4 w-4 mr-1" /> Confirm</>}
            </Button>
            <Button variant="outline" onClick={handleCancel} disabled={cancelMutation.isPending} className="flex-1">
              <X className="h-4 w-4 mr-1" /> Cancel
            </Button>
          </div>
        )}

        {displayState === "confirmed" && (
          <Badge className="text-base px-3 py-1">✅ Basket Confirmed & Orders Placed</Badge>
        )}
        {displayState === "cancelled" && (
          <Badge variant="destructive" className="text-base px-3 py-1">❌ Basket Cancelled</Badge>
        )}
      </div>
    </DashboardLayout>
  );
}
// === END W68 goal-basket ===
