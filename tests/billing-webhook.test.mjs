import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { handle } from "../supabase/functions/billing-webhook/handler.ts";
import { rowOf, statusOf, verifySignature } from "../supabase/functions/billing-webhook/logic.ts";

// Run from the repo root:  node --test tests/billing-webhook.test.mjs
// Drives the real webhook handler with made-up Stripe events, a pretend Stripe and an in-memory table (no network, no database).
const OWNER = "11111111-2222-4333-8444-555555555555";
const ENV = { STRIPE_WEBHOOK_SECRET: "whsec_test", STRIPE_SECRET_KEY: "sk_test_x", STRIPE_PRICE_MONTHLY: "price_m", STRIPE_PRICE_YEARLY: "price_y" };
const env = e => k => e[k];
const NOW = 1_800_000_000_000;
const sign = (body, t = NOW / 1000, secret = "whsec_test") => `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;
const sub = (o = {}) => ({ id: "sub_1", customer: "cus_1", status: "active", metadata: { owner_id: OWNER, plan: "yearly" }, items: { data: [{ price: { id: "price_y" }, current_period_end: 1_830_000_000 }] }, ...o });
const event = (type, object, created = NOW / 1000) => ({ id: "evt_" + Math.random(), type, created, data: { object } });

function table() {
  const rows = new Map();
  return {
    rows,
    get: async id => rows.get(id) ?? null,
    put: async (row, at) => { rows.set(row.provider_subscription_id, { ...row, last_event_at: at }); return true; },
    byCustomer: async c => [...rows.values()].filter(r => r.provider_customer_id === c && ["active", "past_due"].includes(r.status)).sort((a, b) => b.last_event_at.localeCompare(a.last_event_at))[0] ?? null,
    mark: async (id, status, at) => { Object.assign(rows.get(id), { status, last_event_at: at }); return true; },
  };
}
const send = async (ev, store, { header, e = ENV, fetchFn } = {}) => {
  const body = typeof ev === "string" ? ev : JSON.stringify(ev);
  const r = await handle(new Request("https://x.test/functions/v1/billing-webhook", { method: "POST", headers: { "stripe-signature": header ?? sign(body) }, body }), env(e), fetchFn ?? (async () => { throw new Error("no network"); }), store, NOW);
  return { status: r.status, body: await r.json() };
};

test("a signed subscription event is recorded against the account in its metadata", async () => {
  const t = table();
  const r = await send(event("customer.subscription.created", sub()), t);
  assert.equal(r.status, 200);
  const row = t.rows.get("sub_1");
  assert.equal(row.owner_id, OWNER); assert.equal(row.plan, "yearly"); assert.equal(row.status, "active"); assert.equal(row.provider_customer_id, "cus_1");
  assert.equal(row.current_period_end, new Date(1_830_000_000 * 1000).toISOString());
});

test("a bad, missing, wrong-secret or stale signature is refused and writes nothing", async () => {
  const t = table(), ev = JSON.stringify(event("customer.subscription.created", sub()));
  for (const header of ["", "t=1,v1=00", sign(ev, NOW / 1000, "whsec_other"), sign(ev, NOW / 1000 - 3600)]) {
    assert.equal((await send(ev, t, { header })).status, 400);
  }
  assert.equal(t.rows.size, 0);
});

test("a body changed after signing is refused", async () => {
  const t = table(), body = JSON.stringify(event("customer.subscription.created", sub()));
  const r = await send(body.replace("yearly", "monthly"), t, { header: sign(body) });
  assert.equal(r.status, 400); assert.equal(t.rows.size, 0);
});

test("checkout.session.completed reads the subscription back from Stripe", async () => {
  const t = table(); let asked = "";
  const r = await send(event("checkout.session.completed", { mode: "subscription", subscription: "sub_1", client_reference_id: OWNER }), t, {
    fetchFn: async (url, init) => { asked = String(url) + "|" + init.headers.authorization; return new Response(JSON.stringify(sub({ metadata: {} , items: { data: [{ price: { id: "price_m" }, current_period_end: 1_830_000_000 }] } }))); },
  });
  assert.equal(r.status, 200);
  assert.match(asked, /subscriptions\/sub_1\|Bearer sk_test_x/);
  assert.equal(t.rows.get("sub_1").owner_id, OWNER); // from client_reference_id, since the subscription carried none
  assert.equal(t.rows.get("sub_1").plan, "monthly");  // from the price id
});

test("if Stripe cannot be reached the handler answers 500 so Stripe retries", async () => {
  const r = await send(event("checkout.session.completed", { mode: "subscription", subscription: "sub_1" }), table(), { fetchFn: async () => new Response("{}", { status: 503 }) });
  assert.equal(r.status, 500);
});

test("an older event never overwrites a newer one", async () => {
  const t = table();
  await send(event("customer.subscription.deleted", sub({ status: "canceled" }), NOW / 1000), t);
  const ev = event("customer.subscription.updated", sub(), NOW / 1000 - 60);
  const r2 = await send(ev, t);
  assert.equal(r2.body.stale, true);
  assert.equal(t.rows.get("sub_1").status, "canceled");
});

test("the same event delivered twice leaves one row", async () => {
  const t = table(), ev = event("customer.subscription.updated", sub());
  await send(ev, t); await send(ev, t);
  assert.equal(t.rows.size, 1);
});

test("a full refund ends Premium, and the cancellation that follows keeps it as refunded", async () => {
  const t = table();
  await send(event("customer.subscription.created", sub(), NOW / 1000 - 100), t);
  assert.equal((await send(event("charge.refunded", { customer: "cus_1", refunded: true }, NOW / 1000 - 50), t)).status, 200);
  assert.equal(t.rows.get("sub_1").status, "refunded");
  await send(event("customer.subscription.deleted", sub({ status: "canceled" }), NOW / 1000), t);
  assert.equal(t.rows.get("sub_1").status, "refunded");
});

test("a partial refund changes nothing", async () => {
  const t = table();
  await send(event("customer.subscription.created", sub(), NOW / 1000 - 100), t);
  await send(event("charge.refunded", { customer: "cus_1", refunded: false }, NOW / 1000), t);
  assert.equal(t.rows.get("sub_1").status, "active");
});

test("a subscription with no account to attach to, an unknown price or an incomplete status is ignored", async () => {
  const t = table();
  for (const s of [sub({ metadata: {} }), sub({ metadata: { owner_id: "not-a-uuid" } }), sub({ metadata: {}, items: { data: [{ price: { id: "price_z" } }] } }), sub({ status: "incomplete" })]) {
    assert.equal((await send(event("customer.subscription.created", s), t)).status, 200);
  }
  assert.equal(t.rows.size, 0);
});

test("other event types and non-POST requests are answered without touching the table", async () => {
  const t = table();
  assert.equal((await send(event("invoice.paid", { id: "in_1" }), t)).body.ignored, true);
  assert.equal((await handle(new Request("https://x.test", { method: "GET" }), env(ENV), fetch, t)).status, 405);
  assert.equal(t.rows.size, 0);
});

test("a missing secret is a server error, not a pass", async () => {
  assert.equal((await send(event("customer.subscription.created", sub()), table(), { e: { ...ENV, STRIPE_WEBHOOK_SECRET: "" } })).status, 500);
});

test("logic: statuses, the period end on either API shape, and signature edge cases", async () => {
  assert.equal(statusOf("trialing"), "active"); assert.equal(statusOf("unpaid"), "past_due"); assert.equal(statusOf("incomplete"), null);
  assert.equal(rowOf({ id: "s", status: "active", metadata: { plan: "monthly", owner_id: OWNER }, current_period_end: 1_830_000_000 }, {}).current_period_end, new Date(1_830_000_000 * 1000).toISOString());
  assert.equal(await verifySignature("t=abc,v1=00", "{}", "s", 1), false);
  assert.equal(await verifySignature(null, "{}", "s", 1), false);
});
