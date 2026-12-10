import { trpc } from "@/lib/trpc";

/**
 * The signed-in person's shop, from the server session (never a client-side placeholder or the tenant switcher).
 * Empty while loading or for an account with no shop.
 */
export function useShopId(): string {
  const { data } = trpc.tenantPortal.getMyTenant.useQuery(undefined, { staleTime: 5 * 60_000, retry: false });
  return data?.id ?? "";
}

/** Nigerian numbers as people type them (0803…, 234803…, +234 803…) in the form WhatsApp uses: 234803… */
export function normalizeCustomerPhone(raw: string): string {
  const digits = raw.replace(/\D/g, "");
  if (digits.startsWith("234")) return digits;
  if (digits.startsWith("0") && digits.length === 11) return `234${digits.slice(1)}`;
  return digits;
}

export const validCustomerPhone = (raw: string) => /^234\d{10}$/.test(normalizeCustomerPhone(raw));
