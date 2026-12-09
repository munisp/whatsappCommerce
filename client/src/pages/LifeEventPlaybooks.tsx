// === W71 life-event-playbooks ===
import { useState } from "react";
import { useLocation } from "wouter";
import { trpc } from "@/lib/trpc";
import DashboardLayout from "@/components/DashboardLayout";
import { normalizeCustomerPhone, useShopId, validCustomerPhone } from "@/lib/useShopId";
import { Button } from "@/components/ui/button";
import { BookOpen, Loader2 } from "lucide-react";

const EVENT_TYPES = [
  { id: "wedding", label: "Wedding", emoji: "💒" },
  { id: "funeral", label: "Funeral", emoji: "🕊️" },
  { id: "baby_shower", label: "Baby Shower", emoji: "🍼" },
  { id: "hostel_move", label: "Hostel Move", emoji: "📦" },
  { id: "ramadan", label: "Ramadan", emoji: "🌙" },
  { id: "sallah", label: "Sallah", emoji: "🐑" },
  { id: "christmas", label: "Christmas", emoji: "🎄" },
  { id: "naming_ceremony", label: "Naming Ceremony", emoji: "👶" },
  { id: "birthday", label: "Birthday", emoji: "🎂" },
];

export default function LifeEventPlaybooks() {
  const [selected, setSelected] = useState<string | null>(null);
  const shopId = useShopId();
  const [customerPhone, setCustomerPhone] = useState("");
  const [headcount, setHeadcount] = useState("50");
  const seedMutation = trpc.lifeEventPlaybooks.seed.useMutation();
  const listQuery = trpc.lifeEventPlaybooks.list.useQuery(
    { tenantId: shopId },
    { enabled: !!shopId },
  );
  const [, setLocation] = useLocation();
  // The plan becomes a normal basket: open it in Goal Basket to edit and send.
  const startMutation = trpc.lifeEventPlaybooks.startFromPlaybook.useMutation({
    onSuccess: (data: { sessionId: string }) => setLocation(`/goal-basket?session=${data.sessionId}`),
  });

  const handleStart = async (playbookId: string) => {
    if (!shopId || !validCustomerPhone(customerPhone)) return;
    await startMutation.mutateAsync({
      tenantId: shopId,
      waPhoneNumber: normalizeCustomerPhone(customerPhone),
      playbookId,
      headcount: Math.max(1, Number(headcount) || 1),
    });
  };

  return (
    <DashboardLayout>
    <div className="p-6 max-w-3xl mx-auto">
      <h1 className="text-2xl font-bold mb-4 flex items-center gap-2">
        <BookOpen className="w-6 h-6" />
        Life Event Playbooks
      </h1>
      <p className="text-muted-foreground mb-4">Start a basket for a customer from a ready-made event plan, sized to the number of guests.</p>
      <div className="grid grid-cols-2 gap-3 mb-4">
        <label className="text-sm font-medium">
          Customer's WhatsApp number
          <input className="mt-1 w-full rounded-md border bg-background px-3 py-2 text-sm" placeholder="e.g. 0803 123 4567" inputMode="tel" value={customerPhone} onChange={(e) => setCustomerPhone(e.target.value)} />
        </label>
        <label className="text-sm font-medium">
          Number of guests
          <input className="mt-1 w-full rounded-md border bg-background px-3 py-2 text-sm" type="number" min={1} value={headcount} onChange={(e) => setHeadcount(e.target.value)} />
        </label>
      </div>
      {startMutation.error && <p className="text-sm text-destructive mb-2">{startMutation.error.message}</p>}
      {listQuery.isLoading && <Loader2 className="animate-spin w-5 h-5" />}
      {listQuery.data && listQuery.data.length === 0 && (
        <div className="border rounded-lg p-4 mb-4">
          <p className="text-sm mb-2">No event plans yet. A platform admin adds the starter plans once for every shop.</p>
          <Button onClick={() => seedMutation.mutate(undefined, { onSuccess: () => listQuery.refetch() })} disabled={seedMutation.isPending}>
            {seedMutation.isPending ? <Loader2 className="animate-spin w-4 h-4 mr-2" /> : null}
            Add starter plans
          </Button>
          {seedMutation.error && <p className="text-sm text-destructive mt-2">{seedMutation.error.message}</p>}
        </div>
      )}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        {(listQuery.data ?? []).map((pb: { id: string; eventType: string; title: string }) => {
          const ev = EVENT_TYPES.find((e) => e.id === pb.eventType);
          return (
            <div key={pb.id} className={`border rounded-lg p-4 ${selected === pb.id ? "ring-2 ring-primary" : ""}`}>
              <div className="text-3xl mb-2">{ev?.emoji ?? "🎉"}</div>
              <div className="font-medium mb-3">{pb.title}</div>
              <Button size="sm" className="w-full" disabled={startMutation.isPending || !validCustomerPhone(customerPhone)}
                onClick={() => { setSelected(pb.id); handleStart(pb.id).then(() => undefined).catch(() => undefined); }}>
                {startMutation.isPending && selected === pb.id ? <Loader2 className="animate-spin w-4 h-4" /> : "Start basket"}
              </Button>
            </div>
          );
        })}
      </div>
    </div>
    </DashboardLayout>
  );
}
