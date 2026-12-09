// === W71 photo-of-fridge/shelf ===
import { useState } from "react";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import { Camera, Loader2 } from "lucide-react";

export default function FridgeVision() {
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const startMutation = trpc.goalBasket.start.useMutation();

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    if (!f) return;
    setFile(f);
    const reader = new FileReader();
    reader.onload = () => setPreview(reader.result as string);
    reader.readAsDataURL(f);
  };

  const handleAnalyze = async () => {
    if (!file || !preview) return;
    const base64 = preview.split(",")[1];
    const mimeType = file.type as "image/jpeg" | "image/png" | "image/webp";
    await startMutation.mutateAsync({
      tenantId: "demo",
      waPhoneNumber: "2348000000000",
      goalText: "fridge photo",
      imageBase64: base64,
      mimeType,
    });
  };

  return (
    <div className="p-6 max-w-xl mx-auto">
      <h1 className="text-2xl font-bold mb-4 flex items-center gap-2">
        <Camera className="w-6 h-6" />
        Fridge Vision
      </h1>
      <p className="text-muted-foreground mb-4">
        Snap a photo of your fridge or pantry and we will build a restock basket.
      </p>
      <input
        type="file"
        accept="image/*"
        capture="environment"
        onChange={handleFileChange}
        className="mb-4 block"
      />
      {preview && (
        <img src={preview} alt="Preview" className="w-full rounded-lg mb-4 border" />
      )}
      <Button onClick={handleAnalyze} disabled={!file || startMutation.isPending}>
        {startMutation.isPending ? <Loader2 className="animate-spin w-4 h-4 mr-2" /> : null}
        Analyze & Build Basket
      </Button>
      {startMutation.data && (
        <div className="mt-4 p-4 bg-green-50 rounded-lg">
          <p className="font-medium">Basket started!</p>
          <p className="text-sm text-muted-foreground">Session: {startMutation.data.sessionId}</p>
        </div>
      )}
    </div>
  );
}
