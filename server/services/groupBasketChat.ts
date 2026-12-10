// Group baskets over WhatsApp: friends join with a short code, add items in plain words and see the list and their
// share. The group itself is started by the "buy together / group order" message (see the webhook) or the web page.
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { getDb } from "../db";
import { customers, goalBasketSessions, groupBasketMembers, groupBaskets } from "../../drizzle/schema";
import type { MatchedItem } from "./goalBasket";

type Db = NonNullable<Awaited<ReturnType<typeof getDb>>>;

/** The code friends send to join: the first six characters of the basket id, in capitals. */
export function groupJoinCode(groupBasketId: string): string {
  return groupBasketId.replace(/-/g, "").slice(0, 6).toUpperCase();
}

/** How to use the group, sent with the "group started" reply. */
export function groupHowTo(groupBasketId: string): string {
  const code = groupJoinCode(groupBasketId);
  return [
    `👉 Ask your friends to send *JOIN ${code}* to this number.`,
    "🛒 Anyone in the group can then add items, e.g. *add 2 rice*.",
    "📋 Send *group basket* to see the list and what each person pays.",
  ].join("\n");
}

function money(cents: number) {
  return `NGN ${(cents / 100).toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function last4(phone: string) {
  return `…${phone.slice(-4)}`;
}

/** The newest group this phone belongs to that is still collecting items. */
async function activeGroup(db: Db, tenantId: string, phone: string) {
  const rows = await db
    .select({ basket: groupBaskets })
    .from(groupBasketMembers)
    .innerJoin(groupBaskets, eq(groupBaskets.id, groupBasketMembers.groupBasketId))
    .where(and(
      eq(groupBaskets.tenantId, tenantId),
      eq(groupBasketMembers.memberPhone, phone),
      eq(groupBasketMembers.status, "joined"),
      inArray(groupBaskets.status, ["collecting"]),
    ))
    .orderBy(desc(groupBaskets.createdAt))
    .limit(1);
  return rows[0]?.basket ?? null;
}

async function summary(db: Db, basketId: string): Promise<string> {
  const { calculateSplit } = await import("./groupBasket");
  const [basket] = await db.select().from(groupBaskets).where(eq(groupBaskets.id, basketId)).limit(1);
  if (!basket) return "Group basket not found.";
  const [session] = basket.goalBasketSessionId
    ? await db.select().from(goalBasketSessions).where(eq(goalBasketSessions.id, basket.goalBasketSessionId)).limit(1)
    : [];
  const items = ((session?.matchedItems as (MatchedItem & { addedBy?: string })[]) ?? []);
  const split = await calculateSplit(db, basketId);
  // People by their WhatsApp name where the shop has one, else the end of their number.
  const phones = Array.from(new Set([...split.members.map((m) => m.phone), ...items.map((m) => m.addedBy).filter(Boolean) as string[]]));
  const named = phones.length
    ? await db.select({ phone: customers.whatsappPhone, name: customers.name }).from(customers)
        .where(and(eq(customers.tenantId, basket.tenantId), inArray(customers.whatsappPhone, phones)))
    : [];
  const who = (phone: string) => named.find((n) => n.phone === phone && n.name)?.name?.split(" ")[0] ?? last4(phone);
  const lines = [`👥 *${basket.groupName}* (code ${groupJoinCode(basket.id)})`, ""];
  if (items.length) {
    lines.push(...items.map((m) => `• ${m.quantity}x ${m.productName} @ ${money(m.unitPriceCents)}${m.addedBy ? ` — added by ${who(m.addedBy)}` : ""}`));
  } else {
    lines.push("No items yet. Send e.g. *add 2 rice*.");
  }
  lines.push("", `Total: ${money(split.totalCents)}`, "", `Each person pays (${basket.splitType === "by_item" ? "by item" : "split equally"}):`);
  lines.push(...split.members.map((m) => `• ${who(m.phone)}: ${money(m.shareCents)}`));
  return lines.join("\n");
}

/**
 * Handles JOIN <code>, "add <qty> <item>" and "group basket" from a buyer. Returns the reply, or null when the message
 * isn't one of these (or the buyer has no group), so the normal assistant answers it.
 */
export async function handleGroupChat(db: Db, opts: { tenantId: string; phone: string; text: string }): Promise<string | null> {
  const text = opts.text.trim();

  const join = text.match(/^join\s+([0-9a-f]{6})\b/i);
  if (join) {
    const code = join[1].toLowerCase();
    const [basket] = await db
      .select()
      .from(groupBaskets)
      .where(and(eq(groupBaskets.tenantId, opts.tenantId), sql`replace(${groupBaskets.id}::text, '-', '') like ${code + "%"}`))
      .orderBy(desc(groupBaskets.createdAt))
      .limit(1);
    if (!basket) return `I couldn't find a group with the code ${join[1].toUpperCase()}. Please check it and try again.`;
    const { joinGroupBasket } = await import("./groupBasket");
    const joined = await joinGroupBasket(db, basket.id, opts.phone);
    if (!/joined|welcome/i.test(joined.reply) && /no longer/i.test(joined.reply)) return joined.reply;
    return [`✅ You've joined *${basket.groupName}*.`, "", "🛒 Add what you want, e.g. *add 2 rice*.", "📋 Send *group basket* to see the list and your share."].join("\n");
  }

  const wantsList = /^(group basket|our basket|group order|show group|group list)\s*[?.!]*$/i.test(text);
  const add = text.match(/^add\s+(?:(\d{1,3})\s*x?\s+)?(.{2,80})$/i);
  if (!wantsList && !add) return null;

  const basket = await activeGroup(db, opts.tenantId, opts.phone);
  if (!basket) return null; // not in a group: let the normal assistant handle "add …"
  if (wantsList) return summary(db, basket.id);

  const quantity = Math.max(1, Math.min(50, Number(add![1] ?? 1)));
  const wanted = add![2].trim().replace(/[.!]+$/, "");
  const { matchProducts } = await import("./goalBasket");
  const { matched } = await matchProducts(db, opts.tenantId, [{ name: wanted, quantity, unit: "pcs", category: "other" }]);
  if (!matched.length) return `Sorry, this shop doesn't seem to sell "${wanted}". Try another item.`;
  const { addGroupItem } = await import("./groupBasket");
  const added = await addGroupItem(db, { groupBasketId: basket.id, productId: matched[0].productId, quantity, memberPhone: opts.phone });
  return `${/^Added/.test(added.reply) ? "✅ " : ""}${added.reply} Group total: ${money(added.totalCents)}.\n\nSend *group basket* to see the full list.`;
}
