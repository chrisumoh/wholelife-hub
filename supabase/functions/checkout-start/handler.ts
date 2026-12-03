// Starts a Premium checkout for the signed-in account. The caller is found from the access token, never from the body, so the
// subscription can only ever be attached to the person who is signed in. The app sends a plan name ("monthly" or "yearly"); the
// price ids live in secrets, so the browser never chooses what is charged. Stripe Managed Payments (Stripe is the seller of record,
// so tax and invoices are Stripe's) is switched on per session with managed_payments[enabled]. The reply carries Stripe's hosted
// checkout address; card details are typed on Stripe's page and never touch this app or this function.
// Deploy with --no-verify-jwt: the token is checked here with deps.getUser(), which also covers the publishable-key setup.

const STRIPE = "https://api.stripe.com/v1";
const ORIGIN = /^(https:\/\/wholelife-hub[a-z0-9-]*\.vercel\.app|http:\/\/(localhost|127\.0\.0\.1):\d+)$/;
const HOME = "https://wholelife-hub.vercel.app";
// Managed Payments came with this API version; STRIPE_API_VERSION overrides it without a code change.
const API_VERSION = "2026-04-22.dahlia";

const cors = (req: Request) => {
  const o = req.headers.get("origin") || "";
  return ORIGIN.test(o)
    ? { "access-control-allow-origin": o, "access-control-allow-headers": "authorization, content-type, apikey", "access-control-allow-methods": "POST, OPTIONS", vary: "origin" }
    : {};
};
const reply = (req: Request, body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...cors(req) } });

// What index.ts wraps the real Supabase admin client into, so tests can pass a pretend one.
export type Deps = {
  getUser: (token: string) => Promise<{ id: string; email: string | null } | null>;
  // The account's existing subscription row, if any: a live one blocks a second checkout, and the customer id is reused.
  existing: (ownerId: string) => Promise<{ customer: string | null; live: boolean } | null | "error">;
};

type Fetch = typeof fetch;

export async function handle(req: Request, env: (k: string) => string | undefined, fetchFn: Fetch, deps: Deps): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(req) });
  if (req.method !== "POST") return reply(req, { state: "error" }, 405);

  const secret = env("STRIPE_SECRET_KEY"), monthly = env("STRIPE_PRICE_MONTHLY"), yearly = env("STRIPE_PRICE_YEARLY");
  if (!secret || !monthly || !yearly) return reply(req, { state: "error" }, 500);

  const auth = req.headers.get("authorization") || "";
  const token = /^Bearer\s+(\S+)$/i.exec(auth)?.[1];
  if (!token) return reply(req, { state: "unauthorized" }, 401);
  let user: Awaited<ReturnType<Deps["getUser"]>> = null;
  try { user = await deps.getUser(token); } catch { /* treated as not signed in */ }
  if (!user) return reply(req, { state: "unauthorized" }, 401);

  let body: { plan?: unknown } = {};
  try { body = await req.json(); } catch { return reply(req, { state: "error" }, 400); }
  const plan = body.plan === "monthly" || body.plan === "yearly" ? body.plan : null;
  if (!plan) return reply(req, { state: "error" }, 400);

  const ex = await deps.existing(user.id).catch(() => "error" as const);
  if (ex === "error") return reply(req, { state: "error" }, 500);
  if (ex?.live) return reply(req, { state: "already" });

  const origin = ORIGIN.test(req.headers.get("origin") || "") ? req.headers.get("origin")! : HOME;
  const f = new URLSearchParams({
    mode: "subscription",
    "line_items[0][price]": plan === "monthly" ? monthly : yearly,
    "line_items[0][quantity]": "1",
    "managed_payments[enabled]": "true",
    client_reference_id: user.id,
    "metadata[owner_id]": user.id,
    "metadata[plan]": plan,
    "subscription_data[metadata][owner_id]": user.id,
    "subscription_data[metadata][plan]": plan,
    success_url: `${origin}/?checkout=success#/premium`,
    cancel_url: `${origin}/?checkout=cancel#/premium`,
  });
  // A returning customer keeps one Stripe customer record; a new one is pre-filled with the sign-in email.
  if (ex?.customer) f.set("customer", ex.customer);
  else if (user.email) f.set("customer_email", user.email);

  try {
    const r = await fetchFn(`${STRIPE}/checkout/sessions`, {
      method: "POST",
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/x-www-form-urlencoded", "stripe-version": env("STRIPE_API_VERSION") || API_VERSION },
      body: f,
    });
    const d = await r.json().catch(() => null);
    if (!r.ok || !d || typeof d.url !== "string" || !d.url.startsWith("https://")) {
      console.warn("stripe checkout session was not created", r.status, typeof d?.error?.code === "string" ? d.error.code : "");
      return reply(req, { state: "error" }, 502);
    }
    return reply(req, { state: "ok", url: d.url });
  } catch {
    console.warn("stripe checkout request failed");
    return reply(req, { state: "error" }, 502);
  }
}
