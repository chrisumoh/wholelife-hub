// Stripe tells this function when someone pays, renews, cancels or is refunded, and it records that in public.entitlements (the only
// writer: the table has no insert/update grant for the app). Every request is checked against the endpoint's signing secret before
// anything is read from it. A replayed or out-of-order event cannot undo a newer one: a row is only changed by an event at least as
// new as the one it already holds. Answers 200 for events it deliberately ignores, 400 for a bad signature, and 500 when the database
// could not be written so Stripe retries.
// Deploy with --no-verify-jwt: Stripe sends no Supabase token, the signature is the credential.
import { isUuid, rowOf, verifySignature, type Prices, type Row, type Status } from "./logic.ts";

const STRIPE = "https://api.stripe.com/v1";
const API_VERSION = "2026-04-22.dahlia";

export type Existing = { owner_id: string; status: Status; last_event_at: string };
// What index.ts wraps the real Supabase admin client into, so tests can pass a pretend one.
export type Store = {
  get: (subscriptionId: string) => Promise<Existing | null | "error">;
  put: (row: Row & { owner_id: string }, eventAt: string) => Promise<boolean>;
  // The newest still-paying subscription of a Stripe customer, for a refund event, which names the customer and not the subscription.
  byCustomer: (customerId: string) => Promise<{ provider_subscription_id: string; owner_id: string; last_event_at: string } | null | "error">;
  mark: (subscriptionId: string, status: Status, eventAt: string) => Promise<boolean>;
};

type Fetch = typeof fetch;
const reply = (status: number, body: Record<string, unknown> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export async function handle(req: Request, env: (k: string) => string | undefined, fetchFn: Fetch, store: Store, nowMs = Date.now()): Promise<Response> {
  if (req.method !== "POST") return reply(405);
  const whsec = env("STRIPE_WEBHOOK_SECRET"), secret = env("STRIPE_SECRET_KEY");
  if (!whsec || !secret) return reply(500);

  const raw = await req.text(); // the signature covers the exact bytes, so the body is read once, as text
  if (!(await verifySignature(req.headers.get("stripe-signature"), raw, whsec, Math.floor(nowMs / 1000)))) return reply(400);
  let ev: any;
  try { ev = JSON.parse(raw); } catch { return reply(400); }
  const created = typeof ev?.created === "number" ? ev.created : 0;
  const obj = ev?.data?.object;
  if (!created || !obj || typeof ev.type !== "string") return reply(200, { ignored: true });
  const at = new Date(created * 1000).toISOString();
  const prices: Prices = { monthly: env("STRIPE_PRICE_MONTHLY"), yearly: env("STRIPE_PRICE_YEARLY") };

  // Record one subscription. `fallbackOwner` is the buyer id the checkout session carried, used only if the subscription lacks it.
  const record = async (sub: any, fallbackOwner: string | null = null) => {
    const row = rowOf(sub, prices, fallbackOwner);
    if (!row) return reply(200, { ignored: true });
    const have = await store.get(row.provider_subscription_id);
    if (have === "error") return reply(500);
    if (have && Date.parse(have.last_event_at) > created * 1000) return reply(200, { stale: true }); // a newer event already landed
    const owner = row.owner_id ?? have?.owner_id ?? null;
    if (!isUuid(owner)) { console.warn("stripe subscription has no account to attach to"); return reply(200, { ignored: true }); }
    // A refund stays a refund when the cancellation that follows it arrives.
    const status: Status = have?.status === "refunded" && row.status === "canceled" ? "refunded" : row.status;
    return (await store.put({ ...row, owner_id: owner, status }, at)) ? reply(200) : reply(500);
  };

  switch (ev.type) {
    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted":
      return record(obj);

    case "checkout.session.completed": {
      // The session only names the subscription; read it back so the stored plan and period come from Stripe, not from the event.
      if (obj.mode !== "subscription" || typeof obj.subscription !== "string") return reply(200, { ignored: true });
      let sub: any = null;
      try {
        const r = await fetchFn(`${STRIPE}/subscriptions/${encodeURIComponent(obj.subscription)}`, {
          headers: { authorization: `Bearer ${secret}`, "stripe-version": env("STRIPE_API_VERSION") || API_VERSION },
        });
        if (r.ok) sub = await r.json();
      } catch { /* retried below */ }
      if (!sub) return reply(500);
      return record(sub, typeof obj.client_reference_id === "string" ? obj.client_reference_id : null);
    }

    case "charge.refunded": {
      // Only a full refund ends Premium (the 14-day policy refunds the whole period); a partial one changes nothing.
      const cust = typeof obj.customer === "string" ? obj.customer : null;
      if (obj.refunded !== true || !cust) return reply(200, { ignored: true });
      const row = await store.byCustomer(cust);
      if (row === "error") return reply(500);
      if (!row || Date.parse(row.last_event_at) > created * 1000) return reply(200, { ignored: true });
      return (await store.mark(row.provider_subscription_id, "refunded", at)) ? reply(200) : reply(500);
    }

    default:
      return reply(200, { ignored: true });
  }
}
