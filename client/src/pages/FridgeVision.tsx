// === W71 photo-of-fridge/shelf ===
import { useState } from "react";
import { trpc } from "@/lib/trpc";
import { normalizeCustomerPhone, useShopId, validCustomerPhone } from "@/lib/useShopId";
import DashboardLayout from "@/components/DashboardLayout";
import { useLocation } from "wouter";
import { Button } from "@/components/ui/button";
import { Camera, Loader2 } from "lucide-react";

export default function FridgeVision() {
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const shopId = useShopId();
  const [, setLocation] = useLocation();
  const [customerPhone, setCustomerPhone] = useState("");
  // The basket is built straight after the photo is read; open it in Goal Basket.
  const startMutation = trpc.goalBasket.start.useMutation({
    onSuccess: (data) => setLocation(`/goal-basket?session=${data.sessionId}`),
  });

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    if (!f) return;
    setFile(f);
    const reader = new FileReader();
    reader.onload = () => setPreview(reader.result as string);
    reader.readAsDataURL(f);
  };

  const handleAnalyze = async () => {
    if (!file || !preview || !shopId || !validCustomerPhone(customerPhone)) return;
    const base64 = preview.split(",")[1];
    const mimeType = file.type as "image/jpeg" | "image/png" | "image/webp";
    await startMutation.mutateAsync({
      tenantId: shopId,
      waPhoneNumber: normalizeCustomerPhone(customerPhone),
      goalText: "fridge photo",
      imageBase64: base64,
      mimeType,
    });
  };

  return (
    <DashboardLayout>
    <div className="p-6 max-w-xl mx-auto">
      <h1 className="text-2xl font-bold mb-4 flex items-center gap-2">
        <Camera className="w-6 h-6" />
        Fridge Vision
      </h1>
      <p className="text-muted-foreground mb-4">
        Snap a photo of your fridge or pantry and we will build a restock basket.
      </p>
      <label className="block text-sm font-medium mb-3">
        Customer's WhatsApp number
        <input
          className="mt-1 w-full rounded-md border bg-background px-3 py-2 text-sm"
          placeholder="e.g. 0803 123 4567"
          inputMode="tel"
          value={customerPhone}
          onChange={(e) => setCustomerPhone(e.target.value)}
        />
      </label>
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
      {startMutation.error && <p className="text-sm text-destructive mb-2">{startMutation.error.message}</p>}
      <Button onClick={handleAnalyze} disabled={!file || startMutation.isPending || !shopId || !validCustomerPhone(customerPhone)}>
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
    </DashboardLayout>
  );
}
