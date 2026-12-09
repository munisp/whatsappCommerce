// === W70 gift-mealplan-group === Feature 4: Gift Builder
import { useState } from "react";
import { trpc } from "@/lib/trpc";
import { normalizeCustomerPhone, useShopId, validCustomerPhone } from "@/lib/useShopId";
import DashboardLayout from "@/components/DashboardLayout";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Loader2, Gift, Check } from "lucide-react";

export default function GiftBuilder() {
  const [goalText, setGoalText] = useState("");
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [cardMessage, setCardMessage] = useState("");
  const [reply, setReply] = useState("");
  const shopId = useShopId();
  const [customerPhone, setCustomerPhone] = useState("");

  const startMutation = trpc.goalBasket.startGift.useMutation({
    onSuccess: (data) => {
      setSessionId(data.sessionId);
      setReply(data.reply);
    },
  });

  const confirmMutation = trpc.goalBasket.confirm.useMutation({
    onSuccess: (data) => setReply(data.reply),
  });

  const setCardMutation = trpc.goalBasket.setGiftCardMessage.useMutation();

  const handleStart = () => {
    if (!goalText.trim() || !shopId || !validCustomerPhone(customerPhone)) return;
    startMutation.mutate({
      tenantId: shopId,
      waPhoneNumber: normalizeCustomerPhone(customerPhone),
      goalText: goalText.trim(),
    });
  };

  const handleSetCard = () => {
    if (!sessionId || !cardMessage.trim()) return;
    setCardMutation.mutate({ sessionId, messageText: cardMessage.trim() });
  };

  const handleConfirm = () => {
    if (!sessionId) return;
    confirmMutation.mutate({ sessionId });
  };

  return (
    <DashboardLayout>
      <div className="space-y-6">
        <h1 className="text-2xl font-bold flex items-center gap-2">
          <Gift className="w-6 h-6" /> Gift Builder
        </h1>
        <Card>
          <CardHeader>
            <CardTitle>Build a Gift Basket</CardTitle>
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
              placeholder="Describe your gift (e.g., '5000 naira birthday gift for mum in Lagos')"
              value={goalText}
              onChange={(e) => setGoalText(e.target.value)}
            />
            {startMutation.error && <p className="text-sm text-destructive">{startMutation.error.message}</p>}
            <Button onClick={handleStart} disabled={startMutation.isPending || !shopId || !goalText.trim() || !validCustomerPhone(customerPhone)}>
              {startMutation.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : "Build Gift Basket"}
            </Button>
          </CardContent>
        </Card>

        {reply && (
          <Card>
            <CardContent className="pt-6 whitespace-pre-line">{reply}</CardContent>
          </Card>
        )}

        {sessionId && (
          <Card>
            <CardHeader>
              <CardTitle>Greeting Card</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <Textarea
                placeholder="Enter your greeting card message"
                value={cardMessage}
                onChange={(e) => setCardMessage(e.target.value)}
              />
              <Button onClick={handleSetCard} disabled={setCardMutation.isPending}>
                {setCardMutation.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : "Save Card Message"}
              </Button>
            </CardContent>
          </Card>
        )}

        {sessionId && (
          <Button onClick={handleConfirm} disabled={confirmMutation.isPending} className="w-full">
            {confirmMutation.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : <><Check className="w-4 h-4 mr-2" /> Confirm Gift Order</>}
          </Button>
        )}
      </div>
    </DashboardLayout>
  );
}
