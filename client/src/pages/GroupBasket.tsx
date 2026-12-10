// === W70 gift-mealplan-group === Feature 6: Group/Co-op Basket
import { useState } from "react";
import { trpc } from "@/lib/trpc";
import { normalizeCustomerPhone, useShopId, validCustomerPhone } from "@/lib/useShopId";
import DashboardLayout from "@/components/DashboardLayout";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Loader2, Users, Check, X, Plus } from "lucide-react";

export default function GroupBasket() {
  const [groupName, setGroupName] = useState("");
  const [adminPhone, setAdminPhone] = useState("");
  const [memberPhones, setMemberPhones] = useState("");
  const [groupBasketId, setGroupBasketId] = useState<string | null>(null);
  const [reply, setReply] = useState("");
  const shopId = useShopId();

  const createMutation = trpc.groupBasket.create.useMutation({
    onSuccess: (data) => {
      setGroupBasketId(data.groupBasketId);
      setReply(data.reply);
    },
  });

  const getQuery = trpc.groupBasket.get.useQuery(
    { groupBasketId: groupBasketId ?? "" },
    { enabled: !!groupBasketId },
  );

  const confirmMutation = trpc.groupBasket.confirm.useMutation({
    onSuccess: (data) => setReply(data.reply),
  });

  const cancelMutation = trpc.groupBasket.cancel.useMutation({
    onSuccess: (data) => setReply(data.reply),
  });

  const handleCreate = () => {
    if (!groupName.trim() || !shopId || !validCustomerPhone(adminPhone)) return;
    const members = memberPhones.split(",").map((p) => normalizeCustomerPhone(p)).filter(Boolean);
    createMutation.mutate({
      tenantId: shopId,
      adminPhone: normalizeCustomerPhone(adminPhone),
      groupName: groupName.trim(),
      memberPhones: members.length > 0 ? members : undefined,
    });
  };

  const handleConfirm = () => {
    if (!groupBasketId) return;
    confirmMutation.mutate({ groupBasketId });
  };

  const handleCancel = () => {
    if (!groupBasketId) return;
    cancelMutation.mutate({ groupBasketId });
  };

  const basket = getQuery.data as any;

  return (
    <DashboardLayout>
      <div className="space-y-6">
        <h1 className="text-2xl font-bold flex items-center gap-2">
          <Users className="w-6 h-6" /> Group Basket
        </h1>
        <Card>
          <CardHeader>
            <CardTitle>Start a Group Order</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <Input placeholder="Group name" value={groupName} onChange={(e) => setGroupName(e.target.value)} />
            <Input placeholder="Admin phone" value={adminPhone} onChange={(e) => setAdminPhone(e.target.value)} />
            <Input
              placeholder="Member phones (comma-separated)"
              value={memberPhones}
              onChange={(e) => setMemberPhones(e.target.value)}
            />
            <Button onClick={handleCreate} disabled={createMutation.isPending}>
              {createMutation.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : <><Plus className="w-4 h-4 mr-2" /> Create Group Basket</>}
            </Button>
          </CardContent>
        </Card>

        {reply && (
          <Card>
            <CardContent className="pt-6 whitespace-pre-line">{reply}</CardContent>
          </Card>
        )}

        {basket && (
          <Card>
            <CardHeader>
              <CardTitle>{basket.groupName}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-2">
              <div>Status: <Badge>{basket.status}</Badge></div>
              <div>Total: NGN {(Number(basket.totalCents) / 100).toFixed(2)}</div>
              <div>Members: {basket.members?.length ?? 0}</div>
              {basket.items?.length > 0 && (
                <div className="mt-2">
                  <strong>Items:</strong>
                  <ul className="list-disc pl-5">
                    {basket.items.map((it: any) => (
                      <li key={it.productId}>{it.quantity}x {it.productName}</li>
                    ))}
                  </ul>
                </div>
              )}
            </CardContent>
          </Card>
        )}

        {groupBasketId && (
          <div className="flex gap-2">
            <Button onClick={handleConfirm} disabled={confirmMutation.isPending} className="flex-1">
              {confirmMutation.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : <><Check className="w-4 h-4 mr-2" /> Confirm Order</>}
            </Button>
            <Button onClick={handleCancel} disabled={cancelMutation.isPending} variant="destructive" className="flex-1">
              {cancelMutation.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : <><X className="w-4 h-4 mr-2" /> Cancel</>}
            </Button>
          </div>
        )}
      </div>
    </DashboardLayout>
  );
}
