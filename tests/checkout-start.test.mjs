import test from "node:test";
import assert from "node:assert/strict";
import { handle } from "../supabase/functions/checkout-start/handler.ts";

// Run from the repo root:  node --test tests/checkout-start.test.mjs
// Drives the real checkout-start handler with a pretend Stripe and a pretend account lookup (no network).
const OWNER = "11111111-2222-4333-8444-555555555555";
const ENV = { STRIPE_SECRET_KEY: "sk_test_x", STRIPE_PRICE_MONTHLY: "price_m", STRIPE_PRICE_YEARLY: "price_y" };
const env = e => k => e[k];
const deps = (o = {}) => ({ getUser: async t => (t === "good" ? { id: OWNER, email: "a@b.test" } : null), existing: async () => null, ...o });
const post = (body, { token = "good", origin = "https://wholelife-hub.vercel.app" } = {}) =>
  new Request("https://x.test/functions/v1/checkout-start", { method: "POST", headers: { origin, ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
const stripeOk = calls => async (url, init) => { calls.push({ url: String(url), init, form: new URLSearchParams(String(init.body)) }); return new Response(JSON.stringify({ url: "https://checkout.stripe.com/c/pay/cs_test_1" })); };
const run = async (req, d = deps(), fetchFn, e = ENV) => { const r = await handle(req, env(e), fetchFn ?? (async () => { throw new Error("no network"); }), d); return { status: r.status, body: await r.json().catch(() => null), headers: r.headers }; };

test("a signed-in person gets Stripe's checkout address, with their account on the session", async () => {
  const calls = [], r = await run(post({ plan: "yearly" }), deps(), stripeOk(calls));
  assert.equal(r.status, 200); assert.equal(r.body.url, "https://checkout.stripe.com/c/pay/cs_test_1");
  const f = calls[0].form;
  assert.equal(f.get("mode"), "subscription"); assert.equal(f.get("line_items[0][price]"), "price_y"); assert.equal(f.get("managed_payments[enabled]"), "true");
  assert.equal(f.get("client_reference_id"), OWNER); assert.equal(f.get("subscription_data[metadata][owner_id]"), OWNER); assert.equal(f.get("subscription_data[metadata][plan]"), "yearly");
  assert.equal(f.get("customer_email"), "a@b.test");
  assert.equal(f.get("success_url"), "https://wholelife-hub.vercel.app/?checkout=success#/premium");
  assert.equal(calls[0].init.headers.authorization, "Bearer sk_test_x");
  assert.match(calls[0].init.headers["stripe-version"], /^\d{4}-\d\d-\d\d\./);
});

test("monthly uses the monthly price, and a returning customer is reused instead of an email", async () => {
  const calls = [];
  await run(post({ plan: "monthly" }), deps({ existing: async () => ({ customer: "cus_9", live: false }) }), stripeOk(calls));
  assert.equal(calls[0].form.get("line_items[0][price]"), "price_m"); assert.equal(calls[0].form.get("customer"), "cus_9"); assert.equal(calls[0].form.has("customer_email"), false);
});

test("the browser cannot choose a price: anything but monthly or yearly is refused before Stripe is called", async () => {
  for (const plan of ["price_y", "", undefined, 5]) assert.equal((await run(post({ plan }))).status, 400);
});

test("no token or a bad token is unauthorized and never reaches Stripe", async () => {
  assert.equal((await run(post({ plan: "yearly" }, { token: "" }))).status, 401);
  assert.equal((await run(post({ plan: "yearly" }, { token: "bad" }))).status, 401);
});

test("someone who already pays gets 'already', not a second checkout", async () => {
  const r = await run(post({ plan: "yearly" }), deps({ existing: async () => ({ customer: "cus_9", live: true }) }));
  assert.equal(r.body.state, "already");
});

test("a Stripe failure or a missing secret is an error, and a foreign origin gets the home address back", async () => {
  assert.equal((await run(post({ plan: "yearly" }), deps(), async () => new Response("{}", { status: 500 }))).status, 502);
  assert.equal((await run(post({ plan: "yearly" }), deps(), stripeOk([]), { ...ENV, STRIPE_PRICE_YEARLY: "" })).status, 500);
  const calls = []; const r = await run(post({ plan: "yearly" }, { origin: "https://evil.test" }), deps(), stripeOk(calls));
  assert.match(calls[0].form.get("success_url"), /^https:\/\/wholelife-hub\.vercel\.app\//); assert.equal(r.headers.get("access-control-allow-origin"), null);
});

test("a database error looking up the account stops the checkout", async () => {
  assert.equal((await run(post({ plan: "yearly" }), deps({ existing: async () => "error" }))).status, 500);
});
