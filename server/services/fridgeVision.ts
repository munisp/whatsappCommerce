// === W71 photo-of-fridge/shelf ===
/**
 * Vision-to-basket bridge: analyze fridge/pantry/merchant-shelf photos
 * and map detected items to NeedItem[] for goalBasket match stage.
 *
 * Discipline:
 *   - Photos are NOT persisted; only vision JSON result is stored.
 *   - LLM via res.choices[0].message.content with deterministic fallback.
 *   - vision adapter mocked in journeys via world.llm.when().
 */
import type { Db } from "./goalBasket";
import type { NeedItem } from "./goalBasket";
import { llmVisionAdapter, mockVisionAdapter } from "./catalogAI";

export { mockVisionAdapter };

export interface FridgeVisionResult {
  items: Array<{
    name: string;
    category: string;
    stockLevel: "empty" | "low" | "plenty";
    estimatedQtyNeeded: number;
  }>;
}

const FRIDGE_VISION_PROMPT = `You are a home-inventory assistant for West African households.
Look at this fridge/pantry photo and work out what the household needs to buy.
1. For each food staple you can see, give its stock level: "empty", "low" or "plenty".
2. Also list everyday staples that are NOT in the photo at all, with stock_level "empty" — for example eggs, milk,
   tomatoes, onions, pepper, chicken, bread, rice, vegetable oil, tomato paste. Only list what a typical home would restock.
Use short, generic product names ("Eggs", "Tomatoes", "Orange juice"), not brand names.
Return JSON only:
{
  "items": [
    { "name": "product name", "category": "grain|protein|veg|sauce|oil|spice|beverage|household|other", "stock_level": "empty|low|plenty", "estimated_qty_needed": number }
  ]
}`;

export async function analyzeFridgePhoto(
  imageBase64: string,
  mimeType: "image/jpeg" | "image/png" | "image/webp",
): Promise<FridgeVisionResult> {
  try {
    const { invokeLLM } = await import("../_core/llm");
    const dataUrl = `data:${mimeType};base64,${imageBase64}`;
    const { ENV } = await import("../_core/env");
    const res = await invokeLLM({
      model: ENV.llmVisionModel,
      messages: [
        { role: "system", content: FRIDGE_VISION_PROMPT },
        {
          role: "user",
          content: [
            { type: "image_url", image_url: { url: dataUrl, detail: "high" } },
            { type: "text", text: "Analyze this fridge/pantry photo and return the JSON." },
          ],
        },
      ],
    });
    const raw = typeof res.choices[0].message.content === "string"
      ? res.choices[0].message.content
      : JSON.stringify(res.choices[0].message.content);
    const parsed = JSON.parse(raw.replace(/^[^{]*/, "").replace(/[^}]*$/, ""));
    const items = Array.isArray(parsed?.items) ? parsed.items : [];
    return {
      items: items
        .filter((it: any) => it && typeof it.name === "string")
        .map((it: any) => ({
          name: String(it.name),
          category: String(it.category ?? "other"),
          stockLevel: ["empty", "low", "plenty"].includes(String(it.stock_level)) ? String(it.stock_level) as "empty" | "low" | "plenty" : "low",
          estimatedQtyNeeded: Math.max(1, Math.round(Number(it.estimated_qty_needed) || 1)),
        })),
    };
  } catch (e: any) {
    console.warn("[fridgeVision] LLM vision failed, using fallback:", e?.message);
    // Deterministic fallback for common staples
    return {
      items: [
        { name: "Rice", category: "grain", stockLevel: "low", estimatedQtyNeeded: 2 },
        { name: "Vegetable oil", category: "oil", stockLevel: "low", estimatedQtyNeeded: 1 },
        { name: "Tomato paste", category: "sauce", stockLevel: "empty", estimatedQtyNeeded: 2 },
      ],
    };
  }
}

export function visionResultToNeeds(result: FridgeVisionResult, householdSize: number = 4): NeedItem[] {
  const baseSize = 4;
  const factor = Math.max(1, householdSize / baseSize);
  return result.items
    .filter((it) => it.stockLevel !== "plenty")
    .map((it) => ({
      name: it.name,
      quantity: Math.max(1, Math.ceil(it.estimatedQtyNeeded * factor)),
      unit: "pcs",
      category: it.category,
    }));
}

export async function startFridgeBasket(
  db: Db,
  opts: {
    tenantId: string;
    waPhoneNumber: string;
    imageBase64: string;
    mimeType: "image/jpeg" | "image/png" | "image/webp";
    locale?: string;
    /**
     * Return as soon as the session exists and read the photo afterwards. The web page uses this: on a CPU-only
     * model the photo takes longer than the proxy in front of the app waits (Cloudflare cuts at ~100 s), so the
     * page opens the basket and watches it fill instead of waiting on one long request.
     */
    background?: boolean;
  },
) {
  const { goalBasketSessions } = await import("../../drizzle/schema");
  const { eq } = await import("drizzle-orm");
  if (opts.background) {
    const [row] = await db
      .insert(goalBasketSessions)
      .values({
        tenantId: opts.tenantId,
        waPhoneNumber: opts.waPhoneNumber,
        state: "draft",
        goalText: "Photo-of-fridge restock",
        parsedGoal: { goal: "Photo-of-fridge restock", headcount: 4, missing: [] },
        needs: [],
        matchedItems: [],
        unmatchedItems: [],
        addons: [],
        services: { chef: false, shopper: false, delivery: false, setup: false, cleanup: false },
      })
      .returning();
    void (async () => {
      try {
        const needs = visionResultToNeeds(await analyzeFridgePhoto(opts.imageBase64, opts.mimeType));
        await db.update(goalBasketSessions).set({ needs, updatedAt: new Date() }).where(eq(goalBasketSessions.id, row.id));
        const { composeBasket } = await import("./goalBasket");
        await composeBasket(db, row.id, opts.locale);
      } catch (err) {
        console.error("[fridgeVision] background photo read failed", { sessionId: row.id, err: String(err) });
        await db
          .update(goalBasketSessions)
          .set({ state: "cancelled", goalText: "Photo-of-fridge restock (the photo could not be read)", updatedAt: new Date() })
          .where(eq(goalBasketSessions.id, row.id))
          .catch(() => undefined);
      }
    })();
    return { sessionId: row.id, needs: [] as NeedItem[], visionResult: null, reply: "📸 Reading your photo…" };
  }

  const visionResult = await analyzeFridgePhoto(opts.imageBase64, opts.mimeType);
  const needs = visionResultToNeeds(visionResult);

  const session = await db
    .insert(goalBasketSessions)
    .values({
      tenantId: opts.tenantId,
      waPhoneNumber: opts.waPhoneNumber,
      state: "draft",
      goalText: "Photo-of-fridge restock",
      parsedGoal: { goal: "Photo-of-fridge restock", headcount: 4, missing: [] },
      needs,
      matchedItems: [],
      unmatchedItems: [],
      addons: [],
      services: { chef: false, shopper: false, delivery: false, setup: false, cleanup: false },
    })
    .returning();

  // Auto-compose after vision analysis
  const { composeBasket } = await import("./goalBasket");
  const composed = await composeBasket(db, session[0].id, opts.locale);

  return {
    sessionId: session[0].id,
    needs,
    visionResult,
    reply: composed.reply,
  };
}
