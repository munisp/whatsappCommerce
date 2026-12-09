// === W71 life-event-playbooks ===
import { useState } from "react";
import { trpc } from "@/lib/trpc";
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
  const seedMutation = trpc.lifeEventPlaybooks.seed.useMutation();
  const listQuery = trpc.lifeEventPlaybooks.list.useQuery(
    { tenantId: "demo" },
    { enabled: false },
  );
  const startMutation = trpc.lifeEventPlaybooks.startFromPlaybook.useMutation();

  const handleStart = async (playbookId: string) => {
    await startMutation.mutateAsync({
      tenantId: "demo",
      waPhoneNumber: "2348000000000",
      playbookId,
      headcount: 50,
    });
  };

  return (
    <div className="p-6 max-w-3xl mx-auto">
      <h1 className="text-2xl font-bold mb-4 flex items-center gap-2">
        <BookOpen className="w-6 h-6" />
        Life Event Playbooks
      </h1>
      <Button onClick={() => seedMutation.mutate()} disabled={seedMutation.isPending} className="mb-4">
        {seedMutation.isPending ? <Loader2 className="animate-spin w-4 h-4 mr-2" /> : null}
        Seed Platform Playbooks
      </Button>
      <div className="grid grid-cols-3 gap-4">
        {EVENT_TYPES.map((ev) => (
          <div
            key={ev.id}
            className="border rounded-lg p-4 cursor-pointer hover:bg-accent transition-colors"
            onClick={() => setSelected(ev.id)}
          >
            <div className="text-3xl mb-2">{ev.emoji}</div>
            <div className="font-medium">{ev.label}</div>
          </div>
        ))}
      </div>
      {startMutation.data && (
        <div className="mt-4 p-4 bg-green-50 rounded-lg">
          <p className="font-medium">Playbook started!</p>
          <p className="text-sm text-muted-foreground">Session: {startMutation.data.sessionId}</p>
        </div>
      )}
    </div>
  );
}
