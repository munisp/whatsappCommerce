// === W70 gift-mealplan-group === Feature 5: Meal-Plan Subscription
/**
 * Meal-Plan Subscription service: weekly recurring baskets, sweep auto-confirm,
 * mandate charges.
 */
import { eq, and, sql, lte, gte } from "drizzle-orm";
import { getDb } from "../db";
import { goalBasketSessions, products, mealPlanSessions, paymentMandates, mandateCharges } from "../../drizzle/schema";
import crypto from "crypto";
import { tr } from "./i18n";
import type { MatchedItem } from "./goalBasket";

type Db = NonNullable<Awaited<ReturnType<typeof getDb>>>;

export interface MealPlanParsedGoal {
  goal: string;
  headcount?: number;
  timing?: string;
  location?: string;
  budgetCap?: number;
  dayOfWeek?: number;
  timeOfDay?: string;
}

const MEAL_DECOMPOSE_PROMPT = `You are a Nigerian meal-planning assistant.
Build a weekly grocery list for home cooking.
Each item: {name, quantity, unit, category}
Categories: grain, protein, veg, sauce, oil, spice, beverage, other.
Respond ONLY as valid JSON array.`;

export async function decomposeMealNeeds(parsed: MealPlanParsedGoal): Promise<{ name: string; quantity: number; unit: string; category: string }[]> {
  const fallback = [
    { name: "Rice", quantity: 2, unit: "kg", category: "grain" },
    { name: "Beans", quantity: 1, unit: "kg", category: "grain" },
    { name: "Tomato paste", quantity: 3, unit: "tin", category: "sauce" },
    { name: "Vegetable oil", quantity: 1, unit: "bottle", category: "oil" },
    { name: "Chicken", quantity: 1, unit: "whole", category: "protein" },
    { name: "Onions", quantity: 5, unit: "pcs", category: "veg" },
  ];

  try {
    const { invokeLLM } = await import("../_core/llm");
    const res = await invokeLLM({
      messages: [
        { role: "system", content: MEAL_DECOMPOSE_PROMPT },
        { role: "user", content: `Goal: ${parsed.goal}\nHeadcount: ${parsed.headcount ?? "family of 4"}\nBudget: ₦${(parsed.budgetCap ?? 0) / 100}` },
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
    console.warn("[mealPlan] LLM decompose failed, using fallback:", e?.message);
    return fallback;
  }
}

export async function matchMealProducts(
  db: Db,
  tenantId: string,
  needs: { name: string; quantity: number; unit: string; category: string }[],
): Promise<MatchedItem[]> {
  // The goal basket's matcher: word-scored against the whole catalogue, with pack sizes ("2 kg rice" vs "Rice 5kg" = 1 bag).
  const { matchProducts } = await import("./goalBasket");
  return (await matchProducts(db, tenantId, needs)).matched;
}

/**
 * Keep a weekly basket inside the budget: take one off the dearest line (or drop it once it is down to one) until the
 * total fits. Staples stay longest because the dearest lines go first.
 */
export function fitMealToBudget(matched: MatchedItem[], budgetCents?: number | null): MatchedItem[] {
  const items = matched.map((m) => ({ ...m }));
  if (!budgetCents || budgetCents <= 0) return items;
  const total = () => items.reduce((s, m) => s + m.unitPriceCents * m.quantity, 0);
  while (items.length && total() > budgetCents) {
    let i = 0;
    for (let j = 1; j < items.length; j++) if (items[j].unitPriceCents * items[j].quantity > items[i].unitPriceCents * items[i].quantity) i = j;
    if (items[i].quantity > 1) items[i].quantity -= 1;
    else items.splice(i, 1);
  }
  return items;
}

export interface StartMealPlanResult {
  planId: string;
  sessionId: string;
  reply: string;
}

export async function startMealPlan(
  db: Db,
  opts: {
    tenantId: string;
    customerPhone: string;
    goalText: string;
    budgetCents?: number;
    dayOfWeek?: number;
    timeOfDay?: string;
    locale?: string;
  },
): Promise<StartMealPlanResult> {
  // Create goal basket session first
  const [session] = await db
    .insert(goalBasketSessions)
    .values({
      tenantId: opts.tenantId,
      waPhoneNumber: opts.customerPhone,
      state: "draft",
      goalText: opts.goalText,
      parsedGoal: { goal: opts.goalText, budgetCap: opts.budgetCents },
      needs: [],
      matchedItems: [],
      unmatchedItems: [],
      addons: [],
      services: { chef: false, shopper: false, delivery: true },
    })
    .returning();

  // Compose the initial basket
  const needs = await decomposeMealNeeds({ goal: opts.goalText, budgetCap: opts.budgetCents });
  const matched = fitMealToBudget(await matchMealProducts(db, opts.tenantId, needs), opts.budgetCents);

  await db
    .update(goalBasketSessions)
    .set({ needs, matchedItems: matched, state: "composed" })
    .where(eq(goalBasketSessions.id, session.id));

  const totalCents = matched.reduce((s, m) => s + m.unitPriceCents * m.quantity, 0);

  // Create meal plan session
  const nextRun = new Date();
  nextRun.setDate(nextRun.getDate() + ((opts.dayOfWeek ?? 1) - nextRun.getDay() + 7) % 7 || 7);
  nextRun.setHours(9, 0, 0, 0);

  const [plan] = await db
    .insert(mealPlanSessions)
    .values({
      tenantId: opts.tenantId,
      customerPhone: opts.customerPhone,
      goalBasketSessionId: session.id,
      state: "active",
      planName: opts.goalText,
      frequency: "weekly",
      budgetCents: opts.budgetCents ?? totalCents,
      dayOfWeek: opts.dayOfWeek ?? 1,
      timeOfDay: opts.timeOfDay ?? "09:00",
      nextRunAt: nextRun,
      matchedItems: matched,
    })
    .returning();

  return {
    planId: plan.id,
    sessionId: session.id,
    reply: [
      tr(opts.locale, "mealPlanWelcome").replace("{planName}", plan.planName.length > 48 ? "your weekly groceries" : plan.planName).replace("{total}", fmtMoney(totalCents)),
      "",
      tr(opts.locale, "mealPlanComposed").replace("{items}", matched.length ? matched.map((m) => `• ${m.quantity}x ${m.productName} @ ${fmtMoney(m.unitPriceCents, m.currency)}`).join("\n") : "—"),
      ...(opts.budgetCents ? ["", `💰 Weekly budget: ${fmtMoney(opts.budgetCents)}`] : []),
      "",
      `📅 Your basket is made up again every ${WEEKDAYS[nextRun.getDay()]} at ${opts.timeOfDay ?? "09:00"}.`,
    ].join("\n"),
  };
}

export async function cancelMealPlan(
  db: Db,
  planId: string,
  locale?: string,
): Promise<{ reply: string }> {
  const [plan] = await db
    .select()
    .from(mealPlanSessions)
    .where(eq(mealPlanSessions.id, planId))
    .limit(1);
  if (!plan) return { reply: "Plan not found." };

  await db
    .update(mealPlanSessions)
    .set({ state: "cancelled", cancelledAt: new Date(), updatedAt: new Date() })
    .where(eq(mealPlanSessions.id, planId));

  return { reply: tr(locale, "mealPlanCancelled") };
}

export async function runMealPlanSweep(
  db: Db,
  opts?: { now?: Date; createOrder?: (input: any) => Promise<any> },
): Promise<{ processed: number; errors: string[] }> {
  const now = opts?.now ?? new Date();
  const errors: string[] = [];
  let processed = 0;

  const allPlans = await db
    .select()
    .from(mealPlanSessions)
    .where(eq(mealPlanSessions.state, "active"));
  const plans = allPlans.filter((p) => p.nextRunAt && new Date(p.nextRunAt) <= now);

  for (const plan of plans) {
    try {
      // Skip plans edited after cutoff (edit-block)
      const updatedAt = plan.updatedAt ? new Date(plan.updatedAt) : null;
      if (updatedAt && updatedAt > now) {
        continue;
      }

      const tenantId = plan.tenantId;
      const customerPhone = plan.customerPhone;

      // Re-compose basket
      const needs = await decomposeMealNeeds({ goal: plan.planName, budgetCap: Number(plan.budgetCents) });
      const matched = fitMealToBudget(await matchMealProducts(db, tenantId, needs), plan.budgetCents == null ? null : Number(plan.budgetCents));
      const totalCents = matched.reduce((s, m) => s + m.unitPriceCents * m.quantity, 0);

      // Budget check
      if (plan.budgetCents != null && totalCents > Number(plan.budgetCents)) {
        errors.push(`Plan ${plan.id}: over budget ${totalCents} > ${plan.budgetCents}`);
        continue;
      }

      // Create order if createOrder provided
      if (opts?.createOrder && matched.length > 0) {
        // Resolve customer
        const { customers } = await import("../../drizzle/schema");
        let customer = await db
          .select()
          .from(customers)
          .where(and(eq(customers.tenantId, tenantId), eq(customers.whatsappPhone, customerPhone)))
          .limit(1)
          .then((rows) => rows[0] ?? null);
        if (!customer) {
          const [inserted] = await db
            .insert(customers)
            .values({
              id: crypto.randomUUID(),
              tenantId,
              whatsappPhone: customerPhone,
              name: null,
              totalOrders: 0,
              totalSpent: "0.00",
            })
            .returning();
          customer = inserted;
        }

        // Create order
        await opts.createOrder({
          tenantId,
          customerId: customer.id,
          items: matched.map((m) => ({
            productId: m.productId,
            productName: m.productName,
            quantity: m.quantity,
            unitPrice: m.unitPriceCents / 100,
          })),
          notes: `Meal plan: ${plan.planName}`,
        });
      }

      // Record mandate charge if mandate exists
      if (plan.mandateId) {
        const [mandate] = await db
          .select()
          .from(paymentMandates)
          .where(eq(paymentMandates.id, plan.mandateId))
          .limit(1);
        if (mandate) {
          const ref = `mp-${plan.id}-${Date.now()}`;
          await db.insert(mandateCharges).values({
            id: crypto.randomUUID(),
            accountId: mandate.id, // This is wrong - need to find credit account
            mandateId: mandate.id,
            mandateRef: mandate.mandateRef,
            provider: mandate.provider,
            reference: ref,
            amountCents: totalCents,
            currency: plan.currency ?? "NGN",
            status: "pending",
          });
        }
      }

      // Update plan
      const nextRun = new Date(now);
      nextRun.setDate(nextRun.getDate() + 7);
      await db
        .update(mealPlanSessions)
        .set({
          lastRunAt: now,
          nextRunAt: nextRun,
          totalRuns: plan.totalRuns + 1,
          matchedItems: matched,
          updatedAt: now,
        })
        .where(eq(mealPlanSessions.id, plan.id));

      processed++;
    } catch (e: any) {
      errors.push(`Plan ${plan.id}: ${e?.message}`);
    }
  }

  return { processed, errors };
}

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function fmtMoney(cents: number, currency = "NGN"): string {
  return `${currency} ${(cents / 100).toFixed(2)}`;
}
