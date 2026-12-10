// === W70 gift-mealplan-group === Feature 6: Group/Co-op Basket
/**
 * Group Basket service: shared basket, equal/by-item split, wallet debit,
 * escrow, refund.
 */
import { eq, and, sql } from "drizzle-orm";
import { getDb } from "../db";
import { groupBaskets, groupBasketMembers, groupBasketEscrow, goalBasketSessions, products, escrowTransactions } from "../../drizzle/schema";
import crypto from "crypto";
import { tr } from "./i18n";
import type { MatchedItem } from "./goalBasket";

type Db = NonNullable<Awaited<ReturnType<typeof getDb>>>;

export interface GroupBasketItem {
  productId: string;
  productName: string;
  unitPriceCents: number;
  quantity: number;
  addedBy: string;
}

export async function createGroupBasket(
  db: Db,
  opts: {
    tenantId: string;
    adminPhone: string;
    groupName: string;
    goalText?: string;
    splitType?: "equal" | "by_item";
    deadlineHours?: number;
    memberPhones?: string[];
    locale?: string;
  },
): Promise<{ groupBasketId: string; reply: string }> {
  const deadlineAt = opts.deadlineHours
    ? new Date(Date.now() + opts.deadlineHours * 3600 * 1000)
    : new Date(Date.now() + 24 * 3600 * 1000);

  // Always create a goal basket session for item tracking
  const [session] = await db
    .insert(goalBasketSessions)
    .values({
      tenantId: opts.tenantId,
      waPhoneNumber: opts.adminPhone,
      state: "draft",
      goalText: opts.goalText ?? "group basket",
      parsedGoal: { goal: opts.goalText ?? "group basket" },
      needs: [],
      matchedItems: [],
      unmatchedItems: [],
      addons: [],
      services: { chef: false, shopper: false, delivery: true },
    })
    .returning();
  const goalBasketSessionId = session.id;

  const [basket] = await db
    .insert(groupBaskets)
    .values({
      tenantId: opts.tenantId,
      adminPhone: opts.adminPhone,
      groupName: opts.groupName,
      goalBasketSessionId,
      status: "collecting",
      splitType: opts.splitType ?? "equal",
      deadlineAt,
      totalCents: 0,
    })
    .returning();

  // Add admin as member
  await db.insert(groupBasketMembers).values({
    groupBasketId: basket.id,
    memberPhone: opts.adminPhone,
    shareCents: 0,
    paidCents: 0,
    status: "joined",
  });

  // Invite other members
  if (opts.memberPhones) {
    for (const phone of opts.memberPhones) {
      if (phone === opts.adminPhone) continue;
      await db.insert(groupBasketMembers).values({
        groupBasketId: basket.id,
        memberPhone: phone,
        shareCents: 0,
        paidCents: 0,
        status: "invited",
      }).onConflictDoNothing();
    }
  }

  return {
    groupBasketId: basket.id,
    reply: [
      tr(opts.locale, "groupBasketWelcome").replace("{groupName}", opts.groupName).replace("{deadline}", deadlineAt.toLocaleString("en-NG", { dateStyle: "medium", timeStyle: "short", timeZone: "Africa/Lagos" })),
      "",
      (await import("./groupBasketChat")).groupHowTo(basket.id),
    ].join("\n"),
  };
}

export async function joinGroupBasket(
  db: Db,
  groupBasketId: string,
  memberPhone: string,
  locale?: string,
): Promise<{ reply: string }> {
  const [basket] = await db
    .select()
    .from(groupBaskets)
    .where(eq(groupBaskets.id, groupBasketId))
    .limit(1);
  if (!basket) return { reply: "Group basket not found." };
  if (basket.status !== "collecting" && basket.status !== "split_ready") {
    return { reply: "This group basket is no longer accepting members." };
  }

  await db
    .insert(groupBasketMembers)
    .values({
      groupBasketId,
      memberPhone,
      shareCents: 0,
      paidCents: 0,
      status: "joined",
    })
    .onConflictDoNothing();

  await db
    .update(groupBasketMembers)
    .set({ status: "joined" })
    .where(and(eq(groupBasketMembers.groupBasketId, groupBasketId), eq(groupBasketMembers.memberPhone, memberPhone)));

  return { reply: tr(locale, "groupBasketJoined").replace("{groupName}", basket.groupName) };
}

export async function addGroupItem(
  db: Db,
  opts: {
    groupBasketId: string;
    productId: string;
    quantity: number;
    memberPhone: string;
  },
): Promise<{ reply: string; totalCents: number }> {
  const [basket] = await db
    .select()
    .from(groupBaskets)
    .where(eq(groupBaskets.id, opts.groupBasketId))
    .limit(1);
  if (!basket) return { reply: "Group basket not found.", totalCents: 0 };
  if (basket.status !== "collecting") {
    return { reply: "This group basket is no longer accepting items.", totalCents: Number(basket.totalCents) };
  }

  const [product] = await db
    .select()
    .from(products)
    .where(eq(products.id, opts.productId))
    .limit(1);
  if (!product) return { reply: "Product not found.", totalCents: Number(basket.totalCents) };

  // Update goal basket session with item
  if (basket.goalBasketSessionId) {
    const [session] = await db
      .select()
      .from(goalBasketSessions)
      .where(eq(goalBasketSessions.id, basket.goalBasketSessionId))
      .limit(1);
    if (session) {
      const matched = [...(session.matchedItems as MatchedItem[])];
      const existingIdx = matched.findIndex((m) => m.productId === opts.productId);
      if (existingIdx >= 0) {
        matched[existingIdx] = {
          ...matched[existingIdx],
          quantity: matched[existingIdx].quantity + opts.quantity,
          addedBy: opts.memberPhone,
        } as any;
      } else {
        matched.push({
          needName: product.name,
          productId: product.id,
          productName: product.name,
          unitPriceCents: Math.round(Number(product.price) * 100),
          currency: product.currency ?? "NGN",
          quantity: opts.quantity,
          merchantId: product.tenantId,
          addedBy: opts.memberPhone,
        } as any);
      }
      const totalCents = matched.reduce((s, m) => s + m.unitPriceCents * m.quantity, 0);
      await db
        .update(goalBasketSessions)
        .set({ matchedItems: matched, updatedAt: new Date() })
        .where(eq(goalBasketSessions.id, basket.goalBasketSessionId));
      await db
        .update(groupBaskets)
        .set({ totalCents, updatedAt: new Date() })
        .where(eq(groupBaskets.id, opts.groupBasketId));
      return { reply: `Added ${opts.quantity}x ${product.name}.`, totalCents };
    }
  }

  // Fallback: no session
  const unitPriceCents = Math.round(Number(product.price) * 100);
  const newTotal = Number(basket.totalCents) + unitPriceCents * opts.quantity;
  await db
    .update(groupBaskets)
    .set({ totalCents: newTotal, updatedAt: new Date() })
    .where(eq(groupBaskets.id, opts.groupBasketId));

  return { reply: `Added ${opts.quantity}x ${product.name}.`, totalCents: newTotal };
}

export async function removeGroupItem(
  db: Db,
  opts: {
    groupBasketId: string;
    productId: string;
    memberPhone: string;
  },
): Promise<{ reply: string; totalCents: number }> {
  const [basket] = await db
    .select()
    .from(groupBaskets)
    .where(eq(groupBaskets.id, opts.groupBasketId))
    .limit(1);
  if (!basket) return { reply: "Group basket not found.", totalCents: 0 };

  if (basket.goalBasketSessionId) {
    const [session] = await db
      .select()
      .from(goalBasketSessions)
      .where(eq(goalBasketSessions.id, basket.goalBasketSessionId))
      .limit(1);
    if (session) {
      const matched = [...(session.matchedItems as MatchedItem[])];
      const idx = matched.findIndex((m) => m.productId === opts.productId);
      if (idx >= 0) {
        matched.splice(idx, 1);
        const totalCents = matched.reduce((s, m) => s + m.unitPriceCents * m.quantity, 0);
        await db
          .update(goalBasketSessions)
          .set({ matchedItems: matched, updatedAt: new Date() })
          .where(eq(goalBasketSessions.id, basket.goalBasketSessionId));
        await db
          .update(groupBaskets)
          .set({ totalCents, updatedAt: new Date() })
          .where(eq(groupBaskets.id, opts.groupBasketId));
        return { reply: "Item removed.", totalCents };
      }
    }
  }

  return { reply: "Item not found.", totalCents: Number(basket.totalCents) };
}

export async function calculateSplit(
  db: Db,
  groupBasketId: string,
): Promise<{ members: { phone: string; shareCents: number; paidCents: number; status: string }[]; totalCents: number }> {
  const [basket] = await db
    .select()
    .from(groupBaskets)
    .where(eq(groupBaskets.id, groupBasketId))
    .limit(1);
  if (!basket) return { members: [], totalCents: 0 };

  const members = await db
    .select()
    .from(groupBasketMembers)
    .where(eq(groupBasketMembers.groupBasketId, groupBasketId));

  const totalCents = Number(basket.totalCents);
  let shares: { phone: string; shareCents: number; paidCents: number; status: string }[] = [];

  if (basket.splitType === "equal") {
    const share = members.length > 0 ? Math.floor(totalCents / members.length) : 0;
    const remainder = totalCents - share * members.length;
    shares = members.map((m, i) => ({
      phone: m.memberPhone,
      shareCents: share + (i === 0 ? remainder : 0),
      paidCents: Number(m.paidCents),
      status: m.status,
    }));
  } else {
    // by_item: sum of items each member added
    let itemTotals: Record<string, number> = {};
    if (basket.goalBasketSessionId) {
      const [session] = await db
        .select()
        .from(goalBasketSessions)
        .where(eq(goalBasketSessions.id, basket.goalBasketSessionId))
        .limit(1);
      if (session) {
        const matched = (session.matchedItems as MatchedItem[]) ?? [];
        for (const item of matched) {
          const addedBy = (item as any).addedBy ?? basket.adminPhone;
          itemTotals[addedBy] = (itemTotals[addedBy] ?? 0) + item.unitPriceCents * item.quantity;
        }
      }
    }
    shares = members.map((m) => ({
      phone: m.memberPhone,
      shareCents: itemTotals[m.memberPhone] ?? 0,
      paidCents: Number(m.paidCents),
      status: m.status,
    }));
  }

  // Persist shares
  for (const s of shares) {
    await db
      .update(groupBasketMembers)
      .set({ shareCents: s.shareCents })
      .where(and(eq(groupBasketMembers.groupBasketId, groupBasketId), eq(groupBasketMembers.memberPhone, s.phone)));
  }

  return { members: shares, totalCents };
}

export async function payShare(
  db: Db,
  opts: {
    groupBasketId: string;
    memberPhone: string;
    via: "wallet" | "paystack";
  },
): Promise<{ reply: string; success: boolean }> {
  const [basket] = await db
    .select()
    .from(groupBaskets)
    .where(eq(groupBaskets.id, opts.groupBasketId))
    .limit(1);
  if (!basket) return { reply: "Group basket not found.", success: false };

  const [member] = await db
    .select()
    .from(groupBasketMembers)
    .where(and(eq(groupBasketMembers.groupBasketId, opts.groupBasketId), eq(groupBasketMembers.memberPhone, opts.memberPhone)))
    .limit(1);
  if (!member) return { reply: "Member not found.", success: false };

  let shareCents = Number(member.shareCents);
  const paidCents = Number(member.paidCents);
  if (shareCents === 0) {
    await calculateSplit(db, opts.groupBasketId);
    const [refreshed] = await db
      .select()
      .from(groupBasketMembers)
      .where(and(eq(groupBasketMembers.groupBasketId, opts.groupBasketId), eq(groupBasketMembers.memberPhone, opts.memberPhone)))
      .limit(1);
    if (refreshed) shareCents = Number(refreshed.shareCents);
  }
  const remaining = shareCents - paidCents;
  if (remaining <= 0) return { reply: "Already paid.", success: true };

  if (opts.via === "wallet") {
    try {
      const { debitWallet } = await import("./customerWallet");
      await debitWallet(
        basket.tenantId,
        opts.memberPhone,
        remaining,
        "checkout_spend",
        `gb-${opts.groupBasketId}-${opts.memberPhone}-${Date.now()}`,
        db,
      );
    } catch (e: any) {
      return { reply: `Payment failed: ${e?.message}`, success: false };
    }
  }

  await db
    .update(groupBasketMembers)
    .set({ paidCents: shareCents, status: "paid", updatedAt: new Date() })
    .where(and(eq(groupBasketMembers.groupBasketId, opts.groupBasketId), eq(groupBasketMembers.memberPhone, opts.memberPhone)));

  // Check if all paid
  const allMembers = await db
    .select()
    .from(groupBasketMembers)
    .where(eq(groupBasketMembers.groupBasketId, opts.groupBasketId));
  const allPaid = allMembers.every((m) => m.status === "paid" || Number(m.shareCents) === 0);
  if (allPaid) {
    await db
      .update(groupBaskets)
      .set({ status: "funded", updatedAt: new Date() })
      .where(eq(groupBaskets.id, opts.groupBasketId));
  }

  return { reply: `Paid ${fmtMoney(remaining, basket.currency ?? "NGN")}.`, success: true };
}

export async function confirmGroupBasket(
  db: Db,
  groupBasketId: string,
  createOrder?: (input: any) => Promise<any>,
): Promise<{ reply: string; orders: any[] }> {
  const [basket] = await db
    .select()
    .from(groupBaskets)
    .where(eq(groupBaskets.id, groupBasketId))
    .limit(1);
  if (!basket) return { reply: "Group basket not found.", orders: [] };
  if (basket.status !== "funded") {
    return { reply: "Not all members have paid yet.", orders: [] };
  }

  const orders: any[] = [];
  if (createOrder && basket.goalBasketSessionId) {
    const [session] = await db
      .select()
      .from(goalBasketSessions)
      .where(eq(goalBasketSessions.id, basket.goalBasketSessionId))
      .limit(1);
    if (session) {
      const matched = (session.matchedItems as MatchedItem[]) ?? [];
      const byMerchant = new Map<string, MatchedItem[]>();
      for (const m of matched) {
        const list = byMerchant.get(m.merchantId) ?? [];
        list.push(m);
        byMerchant.set(m.merchantId, list);
      }

      for (const [merchantId, items] of Array.from(byMerchant.entries())) {
        try {
          const orderResult = await createOrder({
            tenantId: basket.tenantId,
            items: items.map((m) => ({
              productId: m.productId,
              productName: m.productName,
              quantity: m.quantity,
              unitPrice: m.unitPriceCents / 100,
            })),
            notes: `Group basket: ${basket.groupName}`,
          });
          orders.push(orderResult);
        } catch (e: any) {
          console.error(`[groupBasket] order create failed for merchant ${merchantId}:`, e?.message);
        }
      }
    }
  }

  await db
    .update(groupBaskets)
    .set({ status: "executed", updatedAt: new Date() })
    .where(eq(groupBaskets.id, groupBasketId));

  return { reply: "Group basket executed!", orders };
}

export async function cancelGroupBasket(
  db: Db,
  groupBasketId: string,
): Promise<{ reply: string }> {
  const [basket] = await db
    .select()
    .from(groupBaskets)
    .where(eq(groupBaskets.id, groupBasketId))
    .limit(1);
  if (!basket) return { reply: "Group basket not found." };

  // Refund paid members
  const members = await db
    .select()
    .from(groupBasketMembers)
    .where(eq(groupBasketMembers.groupBasketId, groupBasketId));

  for (const member of members) {
    if (member.status === "paid" && Number(member.paidCents) > 0) {
      try {
        const { creditWallet } = await import("./customerWallet");
        await creditWallet(
          basket.tenantId,
          member.memberPhone,
          Number(member.paidCents),
          "refund_to_wallet",
          `gb-refund-${groupBasketId}-${member.memberPhone}-${Date.now()}`,
          db,
        );
      } catch (e: any) {
        console.error(`[groupBasket] refund failed for ${member.memberPhone}:`, e?.message);
      }
      await db
        .update(groupBasketMembers)
        .set({ status: "refunded", updatedAt: new Date() })
        .where(and(eq(groupBasketMembers.groupBasketId, groupBasketId), eq(groupBasketMembers.memberPhone, member.memberPhone)));
    }
  }

  await db
    .update(groupBaskets)
    .set({ status: "cancelled", updatedAt: new Date() })
    .where(eq(groupBaskets.id, groupBasketId));

  return { reply: "Group basket cancelled. Refunds processed." };
}

export async function getGroupBasketState(
  db: Db,
  groupBasketId: string,
): Promise<any | null> {
  const [basket] = await db
    .select()
    .from(groupBaskets)
    .where(eq(groupBaskets.id, groupBasketId))
    .limit(1);
  if (!basket) return null;

  const members = await db
    .select()
    .from(groupBasketMembers)
    .where(eq(groupBasketMembers.groupBasketId, groupBasketId));

  let items: MatchedItem[] = [];
  if (basket.goalBasketSessionId) {
    const [session] = await db
      .select()
      .from(goalBasketSessions)
      .where(eq(goalBasketSessions.id, basket.goalBasketSessionId))
      .limit(1);
    if (session) {
      items = (session.matchedItems as MatchedItem[]) ?? [];
    }
  }

  return {
    ...basket,
    members,
    items,
  };
}

function fmtMoney(cents: number, currency = "NGN"): string {
  return `${currency} ${(cents / 100).toFixed(2)}`;
}
