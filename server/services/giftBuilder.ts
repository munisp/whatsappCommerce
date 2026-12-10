// === W70 gift-mealplan-group === Feature 4: Gift Builder
/**
 * Gift Builder service: budget-capped gift bundles, wrapping options,
 * greeting cards, and delivery scheduling.
 */
import { eq, and, sql } from "drizzle-orm";
import { getDb } from "../db";
import { goalBasketSessions, products, giftWrappingRequests, giftBuilderCards } from "../../drizzle/schema";
import crypto from "crypto";
import { tr } from "./i18n";
import type { Locale } from "./i18n";
import type { ParsedGoal, NeedItem, MatchedItem, AddonItem } from "./goalBasket";

type Db = NonNullable<Awaited<ReturnType<typeof getDb>>>;

export interface GiftParsedGoal extends ParsedGoal {
  recipient?: string;
  occasion?: string;
  includeCard?: boolean;
  wrapPreference?: string;
}

const GIFT_DECOMPOSE_PROMPT = `You are a Nigerian gift assistant.
Build a bundle of 2-4 products that fit the occasion and budget.
Categories: food_hamper, personal_care, fashion_accessory, electronics, flowers.
Each item: {name, quantity, unit, category}
Stay within the budget. Respond ONLY as valid JSON array.`;

export async function decomposeGiftNeeds(parsed: GiftParsedGoal, shopProducts: string[] = [], goalText = ""): Promise<NeedItem[]> {
  const fallback: NeedItem[] = [
    { name: "Fruit basket", quantity: 1, unit: "set", category: "food_hamper" },
    { name: "Wine", quantity: 1, unit: "bottle", category: "beverage" },
    { name: "Chocolate", quantity: 1, unit: "box", category: "food_hamper" },
  ];

  try {
    const { invokeLLM } = await import("../_core/llm");
    const res = await invokeLLM({
      messages: [
        { role: "system", content: GIFT_DECOMPOSE_PROMPT },
        { role: "user", content: `Request: ${goalText || parsed.goal || "a gift"}\nOccasion: ${parsed.occasion ?? parsed.eventType ?? "gift"}\nBudget: ${parsed.budgetCap ? `₦${parsed.budgetCap}` : "not given"}\nRecipient: ${parsed.recipient ?? "unknown"}\nLocation: ${parsed.location ?? "unknown"}` +
          (shopProducts.length ? `\n\nChoose ONLY from this shop's products (use their exact names), each within the budget:\n${shopProducts.slice(0, 150).map((n) => `- ${n}`).join("\n")}` : "") },
      ],
    });
    const raw = typeof res.choices[0].message.content === "string"
      ? res.choices[0].message.content
      : JSON.stringify(res.choices[0].message.content);
    const json = JSON.parse(raw.replace(/^[^{[]*/, "").replace(/[^}\]]*$/, ""));
    const arr = Array.isArray(json) ? json : json.needs;
    if (!Array.isArray(arr)) throw new Error("LLM did not return array");
    return arr
      .filter((n: any) => n && typeof n.name === "string")
      .map((n: any) => ({
        name: String(n.name),
        quantity: Math.max(1, Math.round(Number(n.quantity) || 1)),
        unit: String(n.unit ?? "pcs"),
        category: String(n.category ?? "other"),
      }));
  } catch (e: any) {
    console.warn("[giftBuilder] LLM decompose failed, using fallback:", e?.message);
    return fallback;
  }
}

export async function matchGiftProducts(
  db: Db,
  tenantId: string,
  needs: NeedItem[],
): Promise<{ matched: MatchedItem[]; unmatched: string[] }> {
  const matched: MatchedItem[] = [];
  const unmatched: string[] = [];

  for (const need of needs) {
    const rows = await db
      .select()
      .from(products)
      .where(
        and(
          eq(products.tenantId, tenantId),
          eq(products.status, "active"),
          sql`LOWER(${products.name}) LIKE ${"%" + need.name.toLowerCase() + "%"}`,
        ),
      )
      .orderBy(products.price)
      .limit(10);

    if (rows.length === 0) {
      unmatched.push(need.name);
      continue;
    }

    const best = rows[0];
    matched.push({
      needName: need.name,
      productId: best.id,
      productName: best.name,
      unitPriceCents: Math.round(Number(best.price) * 100),
      currency: best.currency ?? "NGN",
      quantity: need.quantity,
      merchantId: best.tenantId,
    });
  }

  return { matched, unmatched };
}

export async function recommendGiftAddons(
  db: Db,
  tenantId: string,
  matched: MatchedItem[],
  budgetCents: number,
  spentCents: number,
): Promise<AddonItem[]> {
  const addons: AddonItem[] = [];
  const seen = new Set(matched.map((m) => m.productId));
  const remaining = budgetCents - spentCents;
  if (remaining <= 0) return addons;

  const addonNames = ["chocolate", "wine", "flowers", "card"];
  for (const name of addonNames) {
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
      const priceCents = Math.round(Number(r.price) * 100);
      if (priceCents <= remaining) {
        addons.push({
          productId: r.id,
          name: r.name,
          unitPriceCents: priceCents,
          currency: r.currency ?? "NGN",
          reason: `Suggested add-on for gift`,
        });
        seen.add(r.id);
      }
    }
  }
  return addons;
}

const GIFT_WORDS = /\b(gift|perfume|fragrance|chocolate|wine|hamper|flower|card|watch|bag|scarf|candle|cake|biscuit|cookie|tea|mug|jewel|bracelet|necklace|lotion|cream|soap|set)\b/i;

/** When the model gives nothing usable: up to three gift-like products that fit the budget together. */
function fallbackGiftPicks(
  affordable: { id: string; name: string; price: unknown; currency: string | null; tenantId: string }[],
  budgetCents: number | null,
): MatchedItem[] {
  const pool = affordable.filter((p) => GIFT_WORDS.test(p.name));
  const sorted = (pool.length ? pool : affordable).slice().sort((a, b) => Number(b.price) - Number(a.price));
  const picks: MatchedItem[] = [];
  let left = budgetCents ?? Number.POSITIVE_INFINITY;
  for (const p of sorted) {
    const cents = Math.round(Number(p.price) * 100);
    if (cents > left || picks.length >= 3) continue;
    picks.push({ needName: p.name, productId: p.id, productName: p.name, unitPriceCents: cents, currency: p.currency ?? "NGN", quantity: 1, merchantId: p.tenantId });
    left -= cents;
  }
  return picks;
}

function giftRecipient(text: string): string | undefined {
  const m = text.match(/\bfor (?:my |our |a |the )?(mum|mom|mother|mama|dad|father|papa|wife|husband|sister|brother|friend|boss|girlfriend|boyfriend|son|daughter|aunty|auntie|uncle|grandma|grandmother|grandpa|grandfather|teacher|colleague)\b/i);
  return m ? `your ${m[1].toLowerCase()}` : undefined;
}

function giftOccasion(text: string): string | undefined {
  const m = text.match(/\b(birthday|anniversary|wedding|graduation|christmas|valentine|mother'?s day|father'?s day|thank you|get well)\b/i);
  return m ? m[1].toLowerCase() : undefined;
}

export interface ComposeGiftResult {
  reply: string;
  matched: MatchedItem[];
  unmatched: string[];
  addons: AddonItem[];
  totalCents: number;
  overBudget: boolean;
}

export async function composeGiftBasket(
  db: Db,
  sessionId: string,
  locale?: string,
): Promise<ComposeGiftResult> {
  const [row] = await db
    .select()
    .from(goalBasketSessions)
    .where(eq(goalBasketSessions.id, sessionId))
    .limit(1);
  if (!row) return { reply: "Session not found.", matched: [], unmatched: [], addons: [], totalCents: 0, overBudget: false };

  const parsed = { ...(row.parsedGoal as GiftParsedGoal) };
  parsed.recipient ??= giftRecipient(row.goalText ?? "");
  parsed.occasion ??= parsed.eventType ?? giftOccasion(row.goalText ?? "");
  // parseGoal reads the budget in naira ("5000 naira" -> 5000); everything below works in kobo.
  const budgetCents = typeof parsed.budgetCap === "number" && parsed.budgetCap > 0 ? Math.round(parsed.budgetCap * 100) : null;
  const catalogue = await db
    .select({ id: products.id, name: products.name, price: products.price, currency: products.currency, tenantId: products.tenantId })
    .from(products)
    .where(and(eq(products.tenantId, row.tenantId), eq(products.status, "active")))
    .limit(2000);
  const affordable = catalogue.filter((p) => budgetCents == null || Math.round(Number(p.price) * 100) <= budgetCents);
  // The model picks from this shop's own products; matching is the goal basket's word-scored matcher.
  const needs = await decomposeGiftNeeds(parsed, affordable.map((p) => p.name), row.goalText ?? "");
  const { matchProducts } = await import("./goalBasket");
  const found = await matchProducts(db, row.tenantId, needs);
  let matched: MatchedItem[] = found.matched.map((m) => ({ ...m, quantity: 1 }));
  const unmatched = found.unmatched;
  if (!matched.length) matched = fallbackGiftPicks(affordable, budgetCents);
  if (budgetCents != null) {
    // A gift must fit the budget: keep the cheaper items and drop the dearest until it does.
    matched.sort((a, b) => a.unitPriceCents - b.unitPriceCents);
    while (matched.length > 1 && matched.reduce((t, m) => t + m.unitPriceCents * m.quantity, 0) > budgetCents) matched.pop();
  }
  const spentCents = matched.reduce((s, m) => s + m.unitPriceCents * m.quantity, 0);
  const addons = budgetCents != null ? await recommendGiftAddons(db, row.tenantId, matched, budgetCents, spentCents) : [];

  const addonCents = addons.reduce((s, a) => s + a.unitPriceCents, 0);
  const totalCents = spentCents + addonCents;
  const overBudget = budgetCents != null && totalCents > budgetCents;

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

  const lines: string[] = [];
  lines.push(tr(locale, "giftBasketWelcome").replace("{occasion}", parsed.occasion ?? "gift").replace("{recipient}", parsed.recipient ?? "your loved one"));

  if (matched.length > 0) {
    lines.push(
      "",
      tr(locale, "giftBasketMatched").replace("{items}", matched.map((m) => `• ${m.quantity}x ${m.productName} @ ${fmtMoney(m.unitPriceCents, m.currency)}`).join("\n")).replace("{total}", fmtMoney(spentCents)),
    );
  }
  if (addons.length > 0) {
    lines.push("", tr(locale, "giftBasketAddons").replace("{addons}", addons.map((a) => `• ${a.name} @ ${fmtMoney(a.unitPriceCents, a.currency)}`).join("\n")));
  }
  if (unmatched.length > 0) {
    lines.push("", tr(locale, "giftBasketUnmatched").replace("{items}", unmatched.join(", ")));
  }
  if (overBudget) {
    lines.push("", tr(locale, "giftBasketOverBudget").replace("{budget}", fmtMoney(budgetCents ?? 0)).replace("{total}", fmtMoney(totalCents - (budgetCents ?? 0))));
  } else if (budgetCents != null) {
    lines.push("", tr(locale, "giftBasketUnderBudget").replace("{remaining}", fmtMoney(budgetCents - totalCents)));
  }
  if (parsed.includeCard) {
    lines.push("", tr(locale, "giftBasketCardPrompt"));
  }
  lines.push("", tr(locale, "giftBasketConfirm"));

  return { reply: lines.join("\n"), matched, unmatched, addons, totalCents, overBudget };
}

export async function createGiftWrappingRequest(
  db: Db,
  opts: {
    tenantId: string;
    sessionId: string;
    orderId?: string;
    wrapStyle?: string;
    wrapFeeCents?: number;
    currency?: string;
  },
): Promise<string> {
  const [row] = await db
    .insert(giftWrappingRequests)
    .values({
      id: crypto.randomUUID(),
      tenantId: opts.tenantId,
      sessionId: opts.sessionId,
      orderId: opts.orderId,
      wrapStyle: opts.wrapStyle ?? "standard",
      wrapFeeCents: opts.wrapFeeCents ?? 0,
      currency: opts.currency ?? "NGN",
      status: "pending",
    })
    .returning();
  return row.id;
}

export async function createGiftCard(
  db: Db,
  opts: {
    tenantId: string;
    sessionId: string;
    orderId?: string;
    recipientPhone?: string;
    messageText: string;
    deliveryMethod?: string;
  },
): Promise<string> {
  const [row] = await db
    .insert(giftBuilderCards)
    .values({
      id: crypto.randomUUID(),
      tenantId: opts.tenantId,
      sessionId: opts.sessionId,
      orderId: opts.orderId,
      recipientPhone: opts.recipientPhone,
      messageText: opts.messageText,
      deliveryMethod: opts.deliveryMethod ?? "whatsapp",
      status: "pending",
    })
    .returning();
  return row.id;
}

function fmtMoney(cents: number, currency = "NGN"): string {
  return `${currency} ${(cents / 100).toFixed(2)}`;
}
