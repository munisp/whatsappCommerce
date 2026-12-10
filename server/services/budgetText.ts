/**
 * A budget written in a chat message, in kobo: "25000 naira", "₦25,000", "N25k", "25k a week" -> 2_500_000.
 * Numbers that are clearly not money (a headcount like "family of 4") are ignored: the amount must carry a naira
 * marker or a "k", or be at least 1,000.
 */
export function parseNairaBudgetCents(text: string): number | undefined {
  const re = /(?:₦|\bngn\s*|\bn(?=\d))?\s*(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s*(k\b|thousand\b)?\s*(naira\b|ngn\b)?/gi;
  let best: number | undefined;
  for (const m of Array.from(text.matchAll(re))) {
    const marked = /₦|ngn|n/i.test(m[0].trim().charAt(0)) || !!m[3];
    let naira = Number(m[1].replace(/,/g, ""));
    if (!Number.isFinite(naira)) continue;
    if (m[2]) naira *= 1000;
    if (!marked && !m[2] && naira < 1000) continue;
    best = Math.round(naira * 100);
  }
  return best;
}
