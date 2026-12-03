// Pure helpers for the billing webhook, kept apart so tests/billing-webhook-logic.test.mjs can drive them in Node.

const enc = new TextEncoder();
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
// Constant-time comparison of two hex strings of any length.
function same(a: string, b: string) {
  let d = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return d === 0;
}

// Stripe-Signature looks like "t=1700000000,v1=<hex>,v1=<hex>". The signed text is "<t>.<raw body>", HMAC-SHA256 with the
// endpoint's signing secret. A timestamp outside the tolerance is refused so an old capture cannot be replayed.
export async function verifySignature(header: string | null, raw: string, secret: string, nowSec: number, tolerance = 300): Promise<boolean> {
  if (!header || !secret) return false;
  let t = "";
  const sigs: string[] = [];
  for (const part of header.split(",")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim(), v = part.slice(i + 1).trim();
    if (k === "t") t = v; else if (k === "v1") sigs.push(v);
  }
  const ts = Number(t);
  if (!/^\d+$/.test(t) || !sigs.length || Math.abs(nowSec - ts) > tolerance) return false;
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const want = hex(await crypto.subtle.sign("HMAC", key, enc.encode(`${t}.${raw}`)));
  return sigs.some((s) => same(s, want));
}

export type Status = "active" | "past_due" | "canceled" | "refunded";
// Stripe subscription status to ours. "incomplete" means the first payment has not happened yet, so it grants nothing and is not
// recorded; null means "ignore this event".
export function statusOf(s: unknown): Status | null {
  switch (s) {
    case "active": case "trialing": return "active";
    case "past_due": case "unpaid": case "paused": return "past_due";
    case "canceled": case "incomplete_expired": return "canceled";
    default: return null;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (s: unknown): s is string => typeof s === "string" && UUID.test(s);
const str = (v: unknown, max: number) => (typeof v === "string" && v.length > 0 && v.length <= max ? v : null);

export type Prices = { monthly?: string; yearly?: string };
export type Row = {
  owner_id: string | null; provider_customer_id: string | null; provider_subscription_id: string;
  plan: "monthly" | "yearly"; status: Status; current_period_end: string | null;
};

// Newer API versions keep the period end on the subscription item, older ones on the subscription itself.
function periodEnd(sub: any): string | null {
  const s = typeof sub.current_period_end === "number" ? sub.current_period_end
    : Math.max(0, ...((sub.items?.data ?? []) as any[]).map((i) => (typeof i?.current_period_end === "number" ? i.current_period_end : 0)));
  return s > 0 ? new Date(s * 1000).toISOString() : null;
}

// One Stripe subscription object to the row we store. The owner comes only from the metadata checkout-start set (or, failing that,
// the id the caller already has on file), never from anything a buyer can type. null means "nothing to record".
export function rowOf(sub: any, prices: Prices, fallbackOwner: string | null = null): Row | null {
  if (!sub || typeof sub !== "object") return null;
  const id = str(sub.id, 120), status = statusOf(sub.status);
  if (!id || !status) return null;
  const priceId = sub.items?.data?.[0]?.price?.id;
  const plan = sub.metadata?.plan === "monthly" || sub.metadata?.plan === "yearly" ? sub.metadata.plan
    : priceId && priceId === prices.yearly ? "yearly" : priceId && priceId === prices.monthly ? "monthly" : null;
  if (!plan) return null;
  const owner = isUuid(sub.metadata?.owner_id) ? sub.metadata.owner_id : isUuid(fallbackOwner) ? fallbackOwner : null;
  const customer = typeof sub.customer === "string" ? sub.customer : str(sub.customer?.id, 120);
  return { owner_id: owner, provider_customer_id: str(customer, 120), provider_subscription_id: id, plan, status, current_period_end: periodEnd(sub) };
}
