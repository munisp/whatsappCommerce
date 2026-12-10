import { describe, expect, it } from "vitest";
import { parseNairaBudgetCents } from "./budgetText";
import { fitMealToBudget } from "./mealPlanSubscription";
import { groupHowTo, groupJoinCode } from "./groupBasketChat";

describe("parseNairaBudgetCents", () => {
  it("reads naira amounts written the usual ways", () => {
    expect(parseNairaBudgetCents("weekly food for a family of 4, about 25000 naira a week")).toBe(2_500_000);
    expect(parseNairaBudgetCents("budget ₦25,000")).toBe(2_500_000);
    expect(parseNairaBudgetCents("N25k per week")).toBe(2_500_000);
    expect(parseNairaBudgetCents("25k")).toBe(2_500_000);
  });
  it("ignores small numbers that aren't money", () => {
    expect(parseNairaBudgetCents("meal plan for a family of 4")).toBeUndefined();
  });
});

describe("fitMealToBudget", () => {
  const item = (name: string, priceNaira: number, quantity: number) => ({
    needName: name, productId: name, productName: name, unitPriceCents: priceNaira * 100, currency: "NGN", quantity, merchantId: "t",
  });
  it("trims the dearest lines until the basket fits", () => {
    const out = fitMealToBudget([item("Rice", 9500, 1), item("Chicken", 7800, 3), item("Onions", 1800, 2)], 2_500_000);
    const total = out.reduce((s, m) => s + m.unitPriceCents * m.quantity, 0);
    expect(total).toBeLessThanOrEqual(2_500_000);
    expect(out.find((m) => m.productName === "Rice")).toBeTruthy();
  });
  it("leaves the basket alone without a budget", () => {
    expect(fitMealToBudget([item("Rice", 9500, 4)], undefined)[0].quantity).toBe(4);
  });
});

describe("group join code", () => {
  it("is the first six characters of the id, in capitals, and appears in the how-to", () => {
    expect(groupJoinCode("ab12cd34-0000-4000-8000-000000000000")).toBe("AB12CD");
    expect(groupHowTo("ab12cd34-0000-4000-8000-000000000000")).toContain("JOIN AB12CD");
  });
});
