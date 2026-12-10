// === W68 goal-basket ===
/**
 * Goal-to-Basket engine: parse → decompose → match → recommend → services →
 * confirm → execute (per-merchant orders via orderCrud.create).
 *
 * Discipline:
 *   - PGlite: no rowCount on ON CONFLICT → RETURNING; sequential batches.
 *   - confirm token: persistedState putJson/takeJson 30 min TTL.
 *   - execute: appRouter.createCaller(ctx).orderCrud.create() per merchant.
 *   - double-confirm = CONFLICT (idempotent token claim).
 *   - LLM-down fallback: deterministic recipes for jollof/rice/stew/party.
 */
import { eq, and, sql, inArray } from "drizzle-orm";
import { getDb } from "../db";
import { invokeLLM } from "../_core/llm";
import { goalBasketSessions, products, customers } from "../../drizzle/schema";
import crypto from "crypto";
import { getPostPurchaseRecs } from "./recsService";
import { tr } from "./i18n";
import type { Locale } from "./i18n";

export type Db = NonNullable<Awaited<ReturnType<typeof getDb>>>;

export interface ParsedGoal {
  goal: string;
  headcount?: number;
  timing?: string;
  missing?: string[]; // which fields need clarification
  eventType?: string;
  location?: string;
  budgetCap?: number;
}

export interface NeedItem {
  name: string;
  quantity: number;
  unit: string;
  category: string;
}

export interface MatchedItem {
  needName: string;
  productId: string;
  productName: string;
  unitPriceCents: number;
  currency: string;
  quantity: number;
  merchantId: string;
  merchantName?: string;
  imageUrl?: string | null;
  category?: string;
}

export interface AddonItem {
  productId: string;
  name: string;
  unitPriceCents: number;
  currency: string;
  reason: string;
}

export interface GoalBasketState {
  id: string;
  tenantId: string;
  waPhoneNumber: string;
  state: "draft" | "clarifying" | "composed" | "confirmed" | "cancelled" | "restock_draft" | "restock_composed" | "restock_confirmed";
  goalText: string;
  parsedGoal: ParsedGoal;
  needs: NeedItem[];
  matchedItems: MatchedItem[];
  unmatchedItems: string[];
  addons: AddonItem[];
  services: { chef: boolean; shopper: boolean; delivery: boolean; setup: boolean; cleanup: boolean };
  confirmToken?: string | null;
  tokenExpiresAt?: Date | null;
}

// ── Deterministic fallback recipes (LLM-down) ──────────────────────────────

const FALLBACK_RECIPES: Record<string, NeedItem[]> = {
  jollof: [
    { name: "Rice", quantity: 1, unit: "kg", category: "grain" },
    { name: "Tomato paste", quantity: 2, unit: "tin", category: "sauce" },
    { name: "Onions", quantity: 3, unit: "pcs", category: "veg" },
    { name: "Pepper", quantity: 5, unit: "pcs", category: "veg" },
    { name: "Vegetable oil", quantity: 1, unit: "bottle", category: "oil" },
    { name: "Seasoning cubes", quantity: 2, unit: "pack", category: "spice" },
    { name: "Chicken", quantity: 1, unit: "whole", category: "protein" },
  ],
  rice: [
    { name: "Rice", quantity: 1, unit: "kg", category: "grain" },
    { name: "Tomato paste", quantity: 1, unit: "tin", category: "sauce" },
    { name: "Onions", quantity: 2, unit: "pcs", category: "veg" },
    { name: "Pepper", quantity: 3, unit: "pcs", category: "veg" },
    { name: "Vegetable oil", quantity: 1, unit: "bottle", category: "oil" },
    { name: "Seasoning cubes", quantity: 1, unit: "pack", category: "spice" },
  ],
  stew: [
    { name: "Tomato paste", quantity: 3, unit: "tin", category: "sauce" },
    { name: "Onions", quantity: 4, unit: "pcs", category: "veg" },
    { name: "Pepper", quantity: 6, unit: "pcs", category: "veg" },
    { name: "Vegetable oil", quantity: 1, unit: "bottle", category: "oil" },
    { name: "Seasoning cubes", quantity: 2, unit: "pack", category: "spice" },
    { name: "Meat", quantity: 1, unit: "kg", category: "protein" },
  ],
  party: [
    { name: "Rice", quantity: 2, unit: "kg", category: "grain" },
    { name: "Tomato paste", quantity: 4, unit: "tin", category: "sauce" },
    { name: "Onions", quantity: 6, unit: "pcs", category: "veg" },
    { name: "Pepper", quantity: 10, unit: "pcs", category: "veg" },
    { name: "Vegetable oil", quantity: 2, unit: "bottle", category: "oil" },
    { name: "Seasoning cubes", quantity: 3, unit: "pack", category: "spice" },
    { name: "Chicken", quantity: 2, unit: "whole", category: "protein" },
    { name: "Drinks", quantity: 12, unit: "bottle", category: "beverage" },
    { name: "Water", quantity: 12, unit: "bottle", category: "beverage" },
  ],
};

function normalizeGoal(text: string): string {
  const t = text.toLowerCase();
  if (/jollof/.test(t)) return "jollof";
  if (/\brice\b/.test(t) && !/jollof/.test(t)) return "rice";
  if (/stew/.test(t)) return "stew";
  if (/party|celebration|event/.test(t)) return "party";
  return "";
}

function scaleNeeds(needs: NeedItem[], headcount?: number): NeedItem[] {
  if (!headcount || headcount <= 0) return needs;
  const base = 5; // recipes scaled for 5 people
  const factor = Math.max(1, headcount / base);
  return needs.map((n) => ({ ...n, quantity: Math.ceil(n.quantity * factor) }));
}

// ── Parse (LLM gateway) ────────────────────────────────────────────────────

const PARSE_SYSTEM_PROMPT = `You are a West-African grocery-assistant parser.
Given a free-text goal, extract:
- goal: the core cooking/buying goal (1 sentence)
- headcount: number of people (number or null)
- timing: when needed (string or null)
- eventType: type of event if mentioned (naming ceremony, wedding, birthday, funeral, party) or null
- location: city/area if mentioned (string or null)
- budgetCap: budget in NGN if mentioned (number or null)
- missing: array of field names that are unclear and need ONE clarifying question

Respond ONLY as valid JSON with keys: goal, headcount, timing, eventType, location, budgetCap, missing.
Example: {"goal":"Jollof rice for a family dinner","headcount":6,"timing":"tomorrow evening","eventType":null,"location":null,"budgetCap":null,"missing":[]}
If headcount is missing: {"goal":"Jollof rice","headcount":null,"timing":null,"eventType":null,"location":null,"budgetCap":null,"missing":["headcount"]}`;

export async function parseGoal(text: string): Promise<ParsedGoal> {
  try {
    const res = await invokeLLM({
      messages: [
        { role: "system", content: PARSE_SYSTEM_PROMPT },
        { role: "user", content: text },
      ],
    });
    const raw = typeof res.choices[0].message.content === "string"
      ? res.choices[0].message.content
      : JSON.stringify(res.choices[0].message.content);
    const json = JSON.parse(raw.replace(/^[^{]*/, "").replace(/[^}]*$/, ""));
    return {
      goal: String(json.goal ?? text),
      headcount: typeof json.headcount === "number" ? json.headcount : undefined,
      timing: typeof json.timing === "string" ? json.timing : undefined,
      eventType: typeof json.eventType === "string" ? json.eventType : undefined,
      location: typeof json.location === "string" ? json.location : undefined,
      budgetCap: typeof json.budgetCap === "number" ? json.budgetCap : undefined,
      missing: Array.isArray(json.missing) ? json.missing.map(String) : [],
    };
  } catch (e: any) {
    console.warn("[goalBasket] LLM parse failed, using deterministic fallback:", e?.message);
    return { goal: text, missing: [] };
  }
}

// ── Decompose ──────────────────────────────────────────────────────────────

const DECOMPOSE_SYSTEM_PROMPT = `You are a West-African grocery decomposer.
Given a goal + headcount, return a JSON array of need items.
Each item: {name, quantity, unit, category}
Categories: grain, protein, veg, sauce, oil, spice, beverage, utensil, other.
Scale quantities realistically for the headcount.
Respond ONLY as valid JSON array.`;

const EVENT_DECOMPOSE_PROMPT = `You are a Nigerian event-planning assistant.
Decompose this event into need items with categories: venue_package, catering, drinks, rentals, entertainment, logistics, photography.
Each item: {name, quantity, unit, category}
Scale quantities realistically for the guest count.
Respond ONLY as valid JSON array.`;

export async function decomposeNeeds(parsed: ParsedGoal): Promise<NeedItem[]> {
  const fallbackKey = normalizeGoal(parsed.goal);
  const fallback = fallbackKey ? FALLBACK_RECIPES[fallbackKey] : null;

  // Event-specific decompose
  const isEvent = !!parsed.eventType;
  const systemPrompt = isEvent ? EVENT_DECOMPOSE_PROMPT : DECOMPOSE_SYSTEM_PROMPT;
  const userContent = isEvent
    ? `Event: ${parsed.eventType}\nGuests: ${parsed.headcount ?? "unknown"}\nLocation: ${parsed.location ?? "unknown"}\nTiming: ${parsed.timing ?? "unknown"}`
    : `Goal: ${parsed.goal}\nHeadcount: ${parsed.headcount ?? "unknown"}\nTiming: ${parsed.timing ?? "unknown"}`;

  try {
    const res = await invokeLLM({
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userContent },
      ],
    });
    const raw = typeof res.choices[0].message.content === "string"
      ? res.choices[0].message.content
      : JSON.stringify(res.choices[0].message.content);
    const json = JSON.parse(raw.replace(/^[^{[]*/, "").replace(/[^}\]]*$/, ""));
    const arr = Array.isArray(json) ? json : json.needs;
    if (!Array.isArray(arr)) throw new Error("LLM did not return array");
    const needs: NeedItem[] = arr
      .filter((n: any) => n && typeof n.name === "string")
      .map((n: any) => ({
        name: String(n.name),
        quantity: Math.max(1, Math.round(Number(n.quantity) || 1)),
        unit: String(n.unit ?? "pcs"),
        category: String(n.category ?? "other"),
      }));
    return scaleNeeds(needs, parsed.headcount);
  } catch (e: any) {
    console.warn("[goalBasket] LLM decompose failed, using fallback recipe:", e?.message);
    if (fallback) return scaleNeeds(fallback, parsed.headcount);
    if (isEvent) {
      return scaleNeeds([
        { name: "Rice", quantity: 1, unit: "kg", category: "catering" },
        { name: "Drinks", quantity: 12, unit: "bottle", category: "drinks" },
        { name: "Chairs", quantity: 10, unit: "pcs", category: "rentals" },
      ], parsed.headcount);
    }
    return scaleNeeds([{ name: parsed.goal, quantity: 1, unit: "set", category: "other" }], parsed.headcount);
  }
}

// ── Match (products / OpenSearch) ──────────────────────────────────────────

// Words that say what form a product takes: "tomato paste" is not "tomatoes", "palm oil" is not "palm fruit".
const FORM_WORDS = new Set(["paste", "powder", "sauce", "juice", "oil", "cube", "cubes", "seasoning", "flour", "puree", "drink", "syrup", "chips"]);
const NOISE_WORDS = new Set(["of", "and", "the", "a", "fresh", "pack", "packs", "bag", "bags", "kg", "g", "l", "ml", "litre", "litres", "liter", "liters", "piece", "pieces", "bunch", "cloves", "can", "cans", "bottle", "bottles", "tin", "tins", "crate", "crates", "medium", "large", "small", "big"]);

/** Lower-case significant words, plurals folded ("tomatoes" → "tomato", "peppers" → "pepper"). */
export function matchWords(name: string): string[] {
  return name.toLowerCase().replace(/[^a-z\s]/g, " ").split(/\s+/).filter((w) => w.length > 1 && !NOISE_WORDS.has(w))
    .map((w) => (w.endsWith("oes") ? w.slice(0, -2) : w.endsWith("ies") ? `${w.slice(0, -3)}y` : w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w));
}

/**
 * How well a product answers a need: 0 = not at all. The need's main word (its last word, "thigh" in "chicken thighs")
 * should be in the product name; failing that the product's main word may be in the need, unless the need is a
 * different form of it ("tomato paste" never matches "tomatoes").
 */
export function matchScore(needName: string, productName: string): number {
  const need = matchWords(needName);
  const product = matchWords(productName);
  if (!need.length || !product.length) return 0;
  if (need.join(" ") === product.join(" ")) return 100;
  // A product in a form the need did not ask for is a different thing: "chicken" is not "chicken seasoning cubes".
  if (product.some((w) => FORM_WORDS.has(w) && !need.includes(w))) return 0;
  const shared = need.filter((w) => product.includes(w)).length;
  const needHead = need[need.length - 1];
  const productHead = product[product.length - 1];
  if (product.includes(needHead)) return 10 + shared * 2 - Math.max(0, product.length - shared);
  if (need.includes(productHead) && !FORM_WORDS.has(needHead) && !FORM_WORDS.has(productHead)) return 5 + shared - Math.max(0, product.length - shared);
  return 0;
}

const MEASURE_UNITS: Record<string, [dim: "mass" | "volume", factor: number]> = {
  g: ["mass", 1], gram: ["mass", 1], grams: ["mass", 1], kg: ["mass", 1000], kgs: ["mass", 1000], kilogram: ["mass", 1000], kilograms: ["mass", 1000],
  ml: ["volume", 1], cl: ["volume", 10], l: ["volume", 1000], litre: ["volume", 1000], litres: ["volume", 1000], liter: ["volume", 1000], liters: ["volume", 1000],
};
// Recipe amounts that are a fraction of whatever pack the shop sells.
const PINCH_UNITS = new Set(["clove", "cloves", "tsp", "teaspoon", "teaspoons", "tbsp", "tablespoon", "tablespoons", "pinch", "dash", "cup", "cups", "sprig", "sprigs"]);

/**
 * How many of a product to put in the basket for a need. "120 grams sugar" against "Sugar 1kg" is one bag, not 120;
 * "5 litres water" against "Water 75cl" is 7 bottles. Counted units (pieces, tins, bottles, packs) are taken as they are.
 */
export function packsNeeded(need: Pick<NeedItem, "quantity" | "unit">, productName: string): number {
  const qty = Number.isFinite(need.quantity) && need.quantity > 0 ? need.quantity : 1;
  const unit = (need.unit ?? "").trim().toLowerCase();
  const measure = MEASURE_UNITS[unit];
  if (measure) {
    const size = productName.toLowerCase().match(/(\d+(?:\.\d+)?)\s*(kg|g|ml|cl|l)\b/);
    const pack = size ? MEASURE_UNITS[size[2]] : undefined;
    if (size && pack && pack[0] === measure[0]) return Math.max(1, Math.ceil((qty * measure[1]) / (Number(size[1]) * pack[1]) - 1e-9));
    return 1; // a weight or volume, but the pack size is unknown: one pack, the shopper adjusts
  }
  if (PINCH_UNITS.has(unit)) return 1;
  return Math.min(Math.ceil(qty), 50);
}

export async function matchProducts(
  db: Db,
  tenantId: string,
  needs: NeedItem[],
): Promise<{ matched: MatchedItem[]; unmatched: string[] }> {
  const matched: MatchedItem[] = [];
  const unmatched: string[] = [];
  // The shop's whole active catalogue once, then each need scored against it word by word. The old per-need
  // LIKE '%need%' missed obvious matches ("Chicken thighs" vs a product called "Chicken").
  const catalogue = await db
    .select()
    .from(products)
    .where(and(eq(products.tenantId, tenantId), eq(products.status, "active")))
    .limit(5000);

  for (const need of needs) {
    let best: (typeof catalogue)[number] | null = null;
    let bestScore = 0;
    for (const row of catalogue) {
      const score = matchScore(need.name, row.name);
      if (score > bestScore || (score === bestScore && score > 0 && best && Number(row.price) < Number(best.price))) {
        best = row; bestScore = score;
      }
    }
    if (!best) {
      unmatched.push(need.name);
      continue;
    }
    const quantity = packsNeeded(need, best.name);
    // Two needs that land on the same product ("Onions" and "Green onions") become one line.
    const same = matched.find((m) => m.productId === best!.id);
    if (same) {
      same.quantity = Math.max(same.quantity, quantity);
      same.needName = `${same.needName}, ${need.name}`;
      continue;
    }
    matched.push({
      needName: need.name,
      productId: best.id,
      productName: best.name,
      unitPriceCents: Math.round(Number(best.price) * 100),
      currency: best.currency ?? "NGN",
      quantity,
      merchantId: best.tenantId,
      category: need.category,
    });
  }

  return { matched, unmatched };
}

// ── Recommend (cross-sell addons) ──────────────────────────────────────────

const GOAL_ADDONS: Record<string, string[]> = {
  jollof: ["water", "drinks", "ice"],
  rice: ["water", "drinks"],
  stew: ["water", "drinks", "charcoal"],
  party: ["water", "drinks", "ice", "charcoal", "plates"],
};

export async function recommendAddons(
  db: Db,
  tenantId: string,
  matched: MatchedItem[],
  goalText: string,
): Promise<AddonItem[]> {
  const addons: AddonItem[] = [];
  const seen = new Set(matched.map((m) => m.productId));

  // Goal-context addons
  const fallbackKey = normalizeGoal(goalText);
  const goalAddonNames = fallbackKey ? GOAL_ADDONS[fallbackKey] ?? [] : [];

  for (const name of goalAddonNames) {
    const rows = await db
      .select()
      .from(products)
      .where(
        and(
          eq(products.tenantId, tenantId),
          eq(products.status, "active"),
          sql`LOWER(${products.name}) LIKE ${"%" + name + "%"}`,
        ),
      )
      .orderBy(products.price)
      .limit(1);
    const r = rows[0];
    if (r && !seen.has(r.id)) {
      addons.push({
        productId: r.id,
        name: r.name,
        unitPriceCents: Math.round(Number(r.price) * 100),
        currency: r.currency ?? "NGN",
        reason: `Suggested for ${fallbackKey ?? "your goal"}`,
      });
      seen.add(r.id);
    }
  }

  // W64 co-purchase recs (fail-open)
  try {
    if (matched.length > 0) {
      const recs = await getPostPurchaseRecs(db, tenantId, matched[0].productId, 3);
      for (const rec of recs) {
        if (!seen.has(rec.productId)) {
          addons.push({
            productId: rec.productId,
            name: rec.name,
            unitPriceCents: Math.round(Number(rec.price) * 100),
            currency: rec.currency ?? "NGN",
            reason: "Customers also bought",
          });
          seen.add(rec.productId);
        }
      }
    }
  } catch (e: any) {
    console.warn("[goalBasket] recs lookup failed (fail-open):", e?.message);
  }

  return addons;
}

// ── Persisted-state token helpers ──────────────────────────────────────────

async function putToken(tenantId: string, token: string, payload: Record<string, unknown>): Promise<void> {
  const { putJson } = await import("./persistedState");
  await putJson(`goal-basket:${tenantId}:${token}`, payload, 30 * 60 * 1000, { label: "goalBasket.putToken" }); // 30 min
}

async function takeToken(tenantId: string, token: string): Promise<Record<string, unknown> | null> {
  const { takeJson } = await import("./persistedState");
  return takeJson(`goal-basket:${tenantId}:${token}`, { label: "goalBasket.takeToken" });
}

// ── Formatting helpers ─────────────────────────────────────────────────────

function fmtMoney(cents: number, currency = "NGN"): string {
  return `${currency} ${(cents / 100).toFixed(2)}`;
}

function buildClarifyQuestion(missing: string[], locale: string): string {
  const parts: string[] = [];
  if (missing.includes("headcount")) parts.push(tr(locale, "goalBasketNeedHeadcount"));
  if (missing.includes("timing")) parts.push(tr(locale, "goalBasketNeedTiming"));
  if (missing.includes("location")) parts.push(tr(locale, "eventBoxClarifyLocation"));
  if (missing.includes("guestCount")) parts.push(tr(locale, "eventBoxClarifyGuestCount"));
  if (missing.includes("eventDate")) parts.push(tr(locale, "eventBoxClarifyDate"));
  return parts.length > 0 ? parts.join(" ") : "Could you tell me a bit more?";
}

// ── Main engine: start / answer / compose / confirm / cancel ─────────────────

export interface StartResult {
  sessionId: string;
  reply: string;
  needsClarification: boolean;
}

export async function startGoalBasket(
  db: Db,
  opts: {
    tenantId: string;
    waPhoneNumber: string;
    goalText: string;
    locale?: string;
    imageBase64?: string;
    mimeType?: "image/jpeg" | "image/png" | "image/webp";
    /** Photo path only: read the photo after returning (see startFridgeBasket). */
    background?: boolean;
    /** Only parse and save the session; the caller composes it its own way (gift builder). */
    parseOnly?: boolean;
  },
): Promise<StartResult> {
  // Photo-of-fridge path: skip parse/decompose, use vision
  if (opts.imageBase64 && opts.mimeType) {
    const { startFridgeBasket } = await import("./fridgeVision");
    const result = await startFridgeBasket(db, {
      tenantId: opts.tenantId,
      waPhoneNumber: opts.waPhoneNumber,
      imageBase64: opts.imageBase64,
      mimeType: opts.mimeType,
      locale: opts.locale,
      background: opts.background,
    });
    if (opts.background) return { sessionId: result.sessionId, reply: result.reply, needsClarification: false };
    return {
      sessionId: result.sessionId,
      reply: `📸 Photo analyzed. Detected ${result.needs.length} items. Reply COMPOSE to build basket.`,
      needsClarification: false,
    };
  }

  const parsed = await parseGoal(opts.goalText);

  // Event-in-a-Box: infer missing fields for events
  if (parsed.eventType && !opts.parseOnly) {
    const missing: string[] = [];
    if (!parsed.headcount) missing.push("guestCount");
    if (!parsed.location) missing.push("location");
    if (!parsed.timing) missing.push("eventDate");
    parsed.missing = missing;
  }

  const session = await db
    .insert(goalBasketSessions)
    .values({
      tenantId: opts.tenantId,
      waPhoneNumber: opts.waPhoneNumber,
      state: !opts.parseOnly && (parsed.missing?.length ?? 0) > 0 ? "clarifying" : "draft",
      goalText: opts.goalText,
      parsedGoal: parsed,
      needs: [],
      matchedItems: [],
      unmatchedItems: [],
      addons: [],
      services: { chef: false, shopper: false, delivery: false, setup: false, cleanup: false },
    })
    .returning();
  const row = session[0];

  if (opts.parseOnly) return { sessionId: row.id, reply: "", needsClarification: false };

  if ((parsed.missing?.length ?? 0) > 0) {
    return {
      sessionId: row.id,
      reply: tr(opts.locale, parsed.eventType ? "eventBoxWelcome" : "goalBasketClarify").replace("{question}", buildClarifyQuestion(parsed.missing ?? [], opts.locale ?? "en")),
      needsClarification: true,
    };
  }

  // Auto-compose when no clarification needed
  const composed = await composeBasket(db, row.id, opts.locale);
  return {
    sessionId: row.id,
    reply: composed.reply,
    needsClarification: false,
  };
}

export interface AnswerResult {
  reply: string;
  state: string;
}

export async function answerClarification(
  db: Db,
  opts: {
    sessionId: string;
    answerText: string;
    locale?: string;
  },
): Promise<AnswerResult> {
  const [row] = await db
    .select()
    .from(goalBasketSessions)
    .where(eq(goalBasketSessions.id, opts.sessionId))
    .limit(1);
  if (!row) return { reply: "Session not found.", state: "cancelled" };

  const parsed = row.parsedGoal as ParsedGoal;

  // Heuristic extraction from answer
  const headcountMatch = opts.answerText.match(/(\d+)\s*(people|person|guests|heads)?/i);
  if (headcountMatch && parsed.headcount == null) {
    parsed.headcount = parseInt(headcountMatch[1]!, 10);
  }
  const timingMatch = opts.answerText.match(/(tomorrow|today|next\s+\w+|\w+day\s+(morning|afternoon|evening))/i);
  if (timingMatch && !parsed.timing) {
    parsed.timing = timingMatch[0];
  }
  // Location extraction (simple city heuristic)
  if (!parsed.location) {
    const cityMatch = opts.answerText.match(/\b(in\s+)?([A-Z][a-z]+(?:\s[A-Z][a-z]+)?)\b/);
    if (cityMatch) parsed.location = cityMatch[2];
  }

  parsed.missing = [];
  if (parsed.headcount == null) parsed.missing.push(parsed.eventType ? "guestCount" : "headcount");
  if (!parsed.timing) parsed.missing.push(parsed.eventType ? "eventDate" : "timing");
  if (parsed.eventType && !parsed.location) parsed.missing.push("location");

  await db
    .update(goalBasketSessions)
    .set({
      parsedGoal: parsed,
      state: (parsed.missing?.length ?? 0) > 0 ? "clarifying" : "draft",
      updatedAt: new Date(),
    })
    .where(eq(goalBasketSessions.id, opts.sessionId));

  if ((parsed.missing?.length ?? 0) > 0) {
    return {
      reply: tr(opts.locale, "goalBasketClarify").replace("{question}", buildClarifyQuestion(parsed.missing ?? [], opts.locale ?? "en")),
      state: "clarifying",
    };
  }

  const composed = await composeBasket(db, opts.sessionId, opts.locale);
  return { reply: composed.reply, state: "composed" };
}

export interface ComposeResult {
  reply: string;
  matched: MatchedItem[];
  unmatched: string[];
  addons: AddonItem[];
}

export async function composeBasket(
  db: Db,
  sessionId: string,
  locale?: string,
): Promise<ComposeResult> {
  const [row] = await db
    .select()
    .from(goalBasketSessions)
    .where(eq(goalBasketSessions.id, sessionId))
    .limit(1);
  if (!row) return { reply: "Session not found.", matched: [], unmatched: [], addons: [] };

  const parsed = row.parsedGoal as ParsedGoal;
  // Use pre-filled needs if available (fridge vision, playbook paths)
  const needs = (row.needs && (row.needs as NeedItem[]).length > 0) ? (row.needs as NeedItem[]) : await decomposeNeeds(parsed);
  const { matched, unmatched } = await matchProducts(db, row.tenantId, needs);
  const addons = await recommendAddons(db, row.tenantId, matched, row.goalText);

  // Event-in-a-Box: match event services
  let eventServices: any[] = [];
  if (parsed.eventType && parsed.location && parsed.headcount) {
    try {
      const { findEventServices } = await import("./eventInABox");
      eventServices = await findEventServices(db, row.tenantId, {
        eventType: parsed.eventType,
        location: parsed.location,
        guestCount: parsed.headcount,
      });
    } catch (e: any) {
      console.warn("[goalBasket] event service match failed (fail-open):", e?.message);
    }
  }

  await db
    .update(goalBasketSessions)
    .set({
      needs,
      matchedItems: matched,
      unmatchedItems: unmatched,
      addons,
      state: "composed",
      updatedAt: new Date(),
    })
    .where(eq(goalBasketSessions.id, sessionId));

  const productTotalCents = matched.reduce((s, m) => s + m.unitPriceCents * m.quantity, 0);
  const eventTotalCents = eventServices.reduce((s: number, svc: any) => s + (svc.totalPriceCents ?? 0), 0);
  const totalCents = productTotalCents + eventTotalCents;
  const lines: string[] = [];

  lines.push(tr(locale, "goalBasketDecomposed").replace("{needs}", needs.map((n) => `• ${n.quantity} ${n.unit} ${n.name}`).join("\n")));

  if (matched.length > 0) {
    lines.push(
      "",
      tr(locale, "goalBasketMatched").replace("{items}", matched.map((m) => `• ${m.quantity}x ${m.productName} @ ${fmtMoney(m.unitPriceCents, m.currency)}`).join("\n")).replace("{total}", fmtMoney(productTotalCents)),
    );
  }

  if (eventServices.length > 0) {
    lines.push(
      "",
      tr(locale, "eventBoxServicesMatched").replace("{services}", eventServices.map((s: any) => `• ${s.title} (${s.serviceType}) @ ${fmtMoney(s.totalPriceCents, s.currency)}`).join("\n")),
    );
  }

  if (unmatched.length > 0) {
    lines.push("", tr(locale, "goalBasketUnmatched").replace("{items}", unmatched.join(", ")));
  }

  if (addons.length > 0) {
    lines.push("", tr(locale, "goalBasketAddons").replace("{addons}", addons.map((a) => `• ${a.name} @ ${fmtMoney(a.unitPriceCents, a.currency)} — ${a.reason}`).join("\n")));
  }

  const svc = row.services as { chef: boolean; shopper: boolean; delivery: boolean };
  lines.push("", tr(locale, "goalBasketServices").replace("{chef}", svc.chef ? "ON" : "OFF").replace("{shopper}", svc.shopper ? "ON" : "OFF").replace("{delivery}", svc.delivery ? "ON" : "OFF"));

  lines.push("", tr(locale, "goalBasketConfirm").replace("{merchantCount}", String(new Set(matched.map((m) => m.merchantId)).size)));

  return { reply: lines.join("\n"), matched, unmatched, addons };
}

export interface ToggleServiceResult {
  reply: string;
  services: { chef: boolean; shopper: boolean; delivery: boolean; setup: boolean; cleanup: boolean };
}

export async function toggleService(
  db: Db,
  sessionId: string,
  service: "chef" | "shopper" | "delivery" | "setup" | "cleanup",
  locale?: string,
): Promise<ToggleServiceResult> {
  const [row] = await db
    .select()
    .from(goalBasketSessions)
    .where(eq(goalBasketSessions.id, sessionId))
    .limit(1);
  if (!row) return { reply: "Session not found.", services: { chef: false, shopper: false, delivery: false, setup: false, cleanup: false } };

  const svc = { ...(row.services as Record<string, boolean>) };
  svc[service] = !svc[service];

  await db
    .update(goalBasketSessions)
    .set({ services: svc, updatedAt: new Date() })
    .where(eq(goalBasketSessions.id, sessionId));

  return {
    reply: tr(locale, "goalBasketServices").replace("{chef}", svc.chef ? "ON" : "OFF").replace("{shopper}", svc.shopper ? "ON" : "OFF").replace("{delivery}", svc.delivery ? "ON" : "OFF"),
    services: svc as { chef: boolean; shopper: boolean; delivery: boolean; setup: boolean; cleanup: boolean },
  };
}

export interface ConfirmResult {
  reply: string;
  orders: Array<{ orderId: string; orderNumber?: string; merchantId: string }>;
  alreadyConfirmed?: boolean;
}

export async function confirmBasket(
  db: Db,
  opts: {
    sessionId: string;
    locale?: string;
    /** tRPC caller for orderCrud.create — injected so the router never reimplements. */
    createOrder: (input: any) => Promise<any>;
  },
): Promise<ConfirmResult> {
  const [row] = await db
    .select()
    .from(goalBasketSessions)
    .where(eq(goalBasketSessions.id, opts.sessionId))
    .limit(1);
  if (!row) return { reply: "Session not found.", orders: [] };
  if (row.state === "confirmed") {
    return { reply: tr(opts.locale, "goalBasketDoubleConfirm"), orders: [], alreadyConfirmed: true };
  }

  const matched = (row.matchedItems ?? []) as MatchedItem[];
  if (matched.length === 0) {
    return { reply: "No matched items to order.", orders: [] };
  }

  // Budget-lock check BEFORE token claim
  const productTotalCents = matched.reduce((s, m) => s + m.unitPriceCents * m.quantity, 0);
  try {
    const { checkBudgetBeforeConfirm, suggestSubstitutions } = await import("./budgetLock");
    const budgetCheck = await checkBudgetBeforeConfirm(db, row.tenantId, row.waPhoneNumber, productTotalCents);
    if (!budgetCheck.allowed) {
      const subs = await suggestSubstitutions(db, row.tenantId, matched, budgetCheck.overspendCents ?? 0);
      return {
        reply: tr(opts.locale, "budgetLockBlocked")
          .replace("{overspend}", String(budgetCheck.overspendCents ?? 0))
          + "\n" + tr(opts.locale, "budgetLockSubstitutions")
          .replace("{suggestions}", subs.map((s) => `• ${s.substituteName} instead of ${s.originalName} (save ${s.savingsCents}c)`).join("\n")),
        orders: [],
      };
    }
    if (budgetCheck.warning) {
      // Continue but include warning in reply later
    }
  } catch (e: any) {
    console.warn("[goalBasket] budget check failed (fail-open):", e?.message);
  }

  // Group by merchant
  const byMerchant = new Map<string, MatchedItem[]>();
  for (const m of matched) {
    const list = byMerchant.get(m.merchantId) ?? [];
    list.push(m);
    byMerchant.set(m.merchantId, list);
  }

  // Generate confirm token
  const token = `GB-${crypto.randomUUID().slice(0, 12).toUpperCase()}`;
  await putToken(row.tenantId, token, { sessionId: row.id, ts: Date.now() });

  await db
    .update(goalBasketSessions)
    .set({ confirmToken: token, tokenExpiresAt: new Date(Date.now() + 30 * 60 * 1000), updatedAt: new Date() })
    .where(eq(goalBasketSessions.id, row.id));

  // Atomic claim: if token already consumed, it's a double-confirm
  const claimed = await takeToken(row.tenantId, token);
  if (!claimed) {
    return { reply: tr(opts.locale, "goalBasketDoubleConfirm"), orders: [], alreadyConfirmed: true };
  }

  // Resolve or create customer from phone
  let customer = await db
    .select()
    .from(customers)
    .where(and(eq(customers.tenantId, row.tenantId), eq(customers.whatsappPhone, row.waPhoneNumber)))
    .limit(1)
    .then((rows) => rows[0] ?? null);
  if (!customer) {
    const [inserted] = await db
      .insert(customers)
      .values({
        id: crypto.randomUUID(),
        tenantId: row.tenantId,
        whatsappPhone: row.waPhoneNumber,
        name: null,
        totalOrders: 0,
        totalSpent: "0.00",
      })
      .returning();
    customer = inserted;
  }

  // Execute per-merchant orders via orderCrud.create
  const orders: Array<{ orderId: string; orderNumber?: string; merchantId: string }> = [];
  for (const [merchantId, items] of Array.from(byMerchant.entries())) {
    try {
      const orderResult = await opts.createOrder({
        tenantId: row.tenantId,
        customerId: customer!.id,
        items: items.map((m) => ({
          productId: m.productId,
          productName: m.productName,
          quantity: m.quantity,
          unitPrice: m.unitPriceCents / 100,
        })),
        notes: "Goal basket order",
      });
      orders.push({
        orderId: orderResult?.id ?? "unknown",
        orderNumber: orderResult?.orderNumber,
        merchantId,
      });
    } catch (e: any) {
      console.error(`[goalBasket] order create failed for merchant ${merchantId}:`, e?.message);
    }
  }

  // Event-in-a-Box: create service bookings
  let eventBookings: { bookingId: string; listingId: string }[] = [];
  const parsed = row.parsedGoal as ParsedGoal;
  if (parsed.eventType && parsed.location && parsed.headcount) {
    try {
      const { findEventServices, createEventServiceBookings } = await import("./eventInABox");
      const matchedServices = await findEventServices(db, row.tenantId, {
        eventType: parsed.eventType,
        location: parsed.location,
        guestCount: parsed.headcount,
      });
      if (matchedServices.length > 0) {
        const eventDate = parsed.timing ? new Date(Date.now() + 2 * 24 * 3600 * 1000) : new Date();
        eventBookings = await createEventServiceBookings(db, {
          sessionId: row.id,
          tenantId: row.tenantId,
          matchedServices,
          eventDate,
          location: parsed.location,
          guestCount: parsed.headcount,
        });
      }
    } catch (e: any) {
      console.warn("[goalBasket] event booking creation failed (fail-open):", e?.message);
    }
  }

  await db
    .update(goalBasketSessions)
    .set({ state: orders.length > 0 || eventBookings.length > 0 ? "confirmed" : "draft", updatedAt: new Date() })
    .where(eq(goalBasketSessions.id, row.id));

  let reply = tr(opts.locale, "goalBasketConfirmed").replace("{orders}", orders.map((o) => `• Order ${o.orderNumber ?? o.orderId.slice(0, 8)}`).join("\n"));
  if (eventBookings.length > 0) {
    reply += "\n" + tr(opts.locale, "eventBoxConfirmed").replace("{count}", String(eventBookings.length));
  }
  return { reply, orders };
}

export async function cancelBasket(
  db: Db,
  sessionId: string,
  locale?: string,
): Promise<string> {
  await db
    .update(goalBasketSessions)
    .set({ state: "cancelled", updatedAt: new Date() })
    .where(eq(goalBasketSessions.id, sessionId));
  return tr(locale, "goalBasketCancelled");
}

export async function getBasketState(db: Db, sessionId: string): Promise<GoalBasketState | null> {
  const [row] = await db
    .select()
    .from(goalBasketSessions)
    .where(eq(goalBasketSessions.id, sessionId))
    .limit(1);
  if (!row) return null;
  const svc = row.services as Record<string, boolean>;
  return {
    id: row.id,
    tenantId: row.tenantId,
    waPhoneNumber: row.waPhoneNumber,
    state: row.state as GoalBasketState["state"],
    goalText: row.goalText,
    parsedGoal: row.parsedGoal as ParsedGoal,
    needs: row.needs as NeedItem[],
    matchedItems: row.matchedItems as MatchedItem[],
    unmatchedItems: row.unmatchedItems as string[],
    addons: row.addons as AddonItem[],
    services: {
      chef: svc.chef ?? false,
      shopper: svc.shopper ?? false,
      delivery: svc.delivery ?? false,
      setup: svc.setup ?? false,
      cleanup: svc.cleanup ?? false,
    },
    confirmToken: row.confirmToken,
    tokenExpiresAt: row.tokenExpiresAt,
  };
}

export async function updateItemQuantity(
  db: Db,
  sessionId: string,
  productId: string,
  quantity: number,
): Promise<boolean> {
  const [row] = await db
    .select()
    .from(goalBasketSessions)
    .where(eq(goalBasketSessions.id, sessionId))
    .limit(1);
  if (!row) return false;
  const matched = [...(row.matchedItems as MatchedItem[])];
  const idx = matched.findIndex((m) => m.productId === productId);
  if (idx === -1) return false;
  matched[idx] = { ...matched[idx], quantity: Math.max(1, quantity) };
  await db
    .update(goalBasketSessions)
    .set({ matchedItems: matched, updatedAt: new Date() })
    .where(eq(goalBasketSessions.id, sessionId));
  return true;
}

export async function toggleAddon(
  db: Db,
  sessionId: string,
  productId: string,
): Promise<boolean> {
  const [row] = await db
    .select()
    .from(goalBasketSessions)
    .where(eq(goalBasketSessions.id, sessionId))
    .limit(1);
  if (!row) return false;
  const addons = [...(row.addons as AddonItem[])];
  const idx = addons.findIndex((a) => a.productId === productId);
  if (idx === -1) {
    // Try to add from product catalog
    const [prod] = await db
      .select()
      .from(products)
      .where(and(eq(products.id, productId), eq(products.status, "active")))
      .limit(1);
    if (!prod) return false;
    addons.push({
      productId: prod.id,
      name: prod.name,
      unitPriceCents: Math.round(Number(prod.price) * 100),
      currency: prod.currency ?? "NGN",
      reason: "Manually added",
    });
  } else {
    addons.splice(idx, 1);
  }
  await db
    .update(goalBasketSessions)
    .set({ addons, updatedAt: new Date() })
    .where(eq(goalBasketSessions.id, sessionId));
  return true;
}

// === END W68 goal-basket ===
