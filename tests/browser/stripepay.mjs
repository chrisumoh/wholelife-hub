import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { readFileSync, mkdtempSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join, extname } from "node:path";

// Run from the repo root:  node tests/browser/stripepay.mjs   (needs Node 22+ and Chrome; set CHROME to its path, CI=1 as root)
// Build 8.7: Premium from the signed-in account and the Stripe checkout hand-off. Faked Supabase and a faked checkout-start; Stripe is never contacted.
// The app is served with a faked Supabase, so no real account is touched.
const REPO = fileURLToPath(new URL("../..", import.meta.url));
const CHROME = process.env.CHROME || "C:/Program Files/Google/Chrome/Application/chrome.exe";
const NO_SANDBOX = process.env.CI || process.env.NO_SANDBOX ? ["--no-sandbox"] : [];
const FAKE = readFileSync(new URL("./fake-supabase.js", import.meta.url), "utf8");
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".json": "application/json", ".woff2": "font/woff2", ".webp": "image/webp", ".png": "image/png", ".txt": "text/plain" };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const server = createServer((req, res) => {
  const path = decodeURIComponent(new URL(req.url, "http://x").pathname), file = join(REPO, path === "/" ? "index.html" : path);
  if (!file.startsWith(REPO) || !existsSync(file) || /(^|[\\/])\./.test(path)) { res.writeHead(404); res.end("not found"); return; }
  res.writeHead(200, { "content-type": TYPES[extname(file)] || "application/octet-stream" }); res.end(readFileSync(file));
}).listen(8797, "127.0.0.1");
const procs = [{ kill: () => server.close() }];
const chrome = spawn(CHROME, ["--headless=new", "--remote-debugging-port=9362", `--user-data-dir=${mkdtempSync(join(tmpdir(), "wlh-stripepay-"))}`, "--no-first-run", "--disable-gpu", ...NO_SANDBOX, "about:blank"], { stdio: "ignore" }); procs.push(chrome);
let list = null;
for (let i = 0; i < 80 && !list; i++) { try { const l = await (await fetch("http://127.0.0.1:9362/json/list")).json(); if (l.some(t => t.type === "page")) list = l; } catch {} if (!list) await sleep(250); }
if (!list) { console.log("FAIL  Chrome did not start (set CHROME to its path)"); procs.forEach(p => { try { p.kill(); } catch {} }); process.exit(1); }
process.on("exit", () => procs.forEach(p => { try { p.kill(); } catch {} }));
const ws = new WebSocket(list.find(t => t.type === "page").webSocketDebuggerUrl);
await new Promise(r => ws.onopen = r);
let id = 0; const pending = new Map(); const errors = [];
ws.onmessage = m => { const d = JSON.parse(m.data); if (d.id && pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id); } else if (d.method === "Runtime.exceptionThrown") errors.push(d.params.exceptionDetails.exception?.description || d.params.exceptionDetails.text); };
const send = (method, params = {}) => new Promise(r => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async expr => { const r = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }); if (r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text); return r.result.result.value; };
const waitFor = async (expr, ms = 8000) => { const t = Date.now(); while (Date.now() - t < ms) { try { if (await ev(expr)) return true; } catch {} await sleep(120); } return false; };
let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => { cond ? pass++ : fail++; console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond ? "" : "  " + extra}`); };
const view = (w, h = 900) => send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: w < 600 });

await send("Runtime.enable"); await send("Page.enable"); await send("Network.enable");
// Stripe is never contacted: its hosted checkout address is answered by a tiny page so the navigation can be seen.
await send("Fetch.enable", { patterns: [{ urlPattern: "*checkout.stripe.com*" }, { urlPattern: "*/functions/v1/*" }] });
// checkout-start is answered here (so its request can be inspected from Node); both hosts are fakes.
const fnCalls = []; let fnReply = { status: 200, body: { state: "ok", url: "https://checkout.stripe.com/c/pay/cs_test_1" } };
const CORS = [{ name: "access-control-allow-origin", value: "*" }, { name: "access-control-allow-headers", value: "authorization, content-type, apikey" }, { name: "access-control-allow-methods", value: "POST, OPTIONS" }];
ws.onmessage = (prev => m => {
  const d = JSON.parse(m.data); if (d.method !== "Fetch.requestPaused") return prev(m);
  const { request, requestId } = d.params, b64 = t => Buffer.from(t).toString("base64");
  if (request.url.includes("/functions/v1/")) {
    if (request.method === "OPTIONS") { send("Fetch.fulfillRequest", { requestId, responseCode: 204, responseHeaders: CORS }); return; }
    fnCalls.push({ url: request.url, headers: request.headers, body: request.postData });
    send("Fetch.fulfillRequest", { requestId, responseCode: fnReply.status, responseHeaders: [...CORS, { name: "content-type", value: "application/json" }], body: b64(JSON.stringify(fnReply.body)) }); return;
  }
  send("Fetch.fulfillRequest", { requestId, responseCode: 200, responseHeaders: [{ name: "content-type", value: "text/html" }], body: b64("<!doctype html><title>Fake Stripe</title><p>Fake Stripe checkout</p>") });
})(ws.onmessage);
await send("Network.setBlockedURLs", { urls: ["*jsdelivr.net*", "*/vendor/supabase*"] });
await send("Page.addScriptToEvaluateOnNewDocument", { source: FAKE });
const READY = "typeof S !== 'undefined' && typeof SB !== 'undefined' && SB.booted === true && UI.loading === false";
await view(1280);
const URL0 = "http://127.0.0.1:8797/index.html";
const UID = "u_ada";
// A signed-in account whose entitlements table is set by the test (the fake keeps tables in localStorage).
const seed = async (rows, signedIn = true) => {
  await send("Page.navigate", { url: URL0 }); await sleep(400); await waitFor(READY, 15000);
  await ev(`(() => { localStorage.clear(); sessionStorage.clear(); ${signedIn ? `localStorage.setItem("__fakesess", JSON.stringify({ access_token: "tok", user: { id: "${UID}", email: "ada@example.test" } }));` : ""} localStorage.setItem("__fakedb", JSON.stringify({ people: [], meal_logs: [], entitlements: ${JSON.stringify(rows)} })); return true; })()`);
};
const boot = async (q = "") => {
  await send("Page.navigate", { url: URL0 + q }); await sleep(400);
  const up = await waitFor(READY, 15000);
  await ev(`(async () => { if (!P()) { const p = newProfile("Ada"); Object.assign(p, { onboarded: true, coachPrompted: true, tourSeen: "dismissed" }); S.profiles = [p]; S.activeId = p.id; saveProfile(); await flush(); } readRoute(); render(); return true; })()`);
  await sleep(300); return up;
};
const future = new Date(Date.now() + 20 * 864e5).toISOString(), past = new Date(Date.now() - 20 * 864e5).toISOString();

console.log("--- Premium follows the account");
await seed([{ owner_id: UID, plan: "yearly", status: "active", current_period_end: future, last_event_at: "2026-12-01T00:00:00Z" }]);
ok("app boots", await boot(), errors.join(" | "));
ok("an active subscription on the account turns Premium on", await waitFor(`ENT.active === true && ENT.plan === "yearly"`, 6000));
ok("it is a paid subscription from the account, not a beta or a key", await ev(`premiumSource({ premium: { active: false } }) === "account" || premiumSource(P()) === "account"`));
ok("the Subscription panel names it and shows the renewal date", await ev(`(() => { const d = document.createElement("div"); d.innerHTML = subscriptionPanel(P()); return /Paid subscription/.test(d.textContent) && /Renews or expires/.test(d.textContent) && !/No end date/.test(d.textContent); })()`));
ok("it is kept on this device under the account for offline starts", await ev(`!!localStorage.getItem("wlh.ent@${UID}")`));
await boot(); await ev(`window.__fake.offline = true; true`);
ok("opened offline, the saved answer keeps Premium on", await ev(`ENT.active === true`));

console.log("--- no subscription, a lapsed one, a refund, a cancellation");
for (const [name, rows] of [["no row", []], ["a cancelled one", [{ owner_id: UID, plan: "monthly", status: "canceled", current_period_end: future, last_event_at: "1" }]], ["a refunded one", [{ owner_id: UID, plan: "monthly", status: "refunded", current_period_end: future, last_event_at: "1" }]], ["an active one long past its end", [{ owner_id: UID, plan: "monthly", status: "active", current_period_end: past, last_event_at: "1" }]], ["someone else's", [{ owner_id: "u_other", plan: "yearly", status: "active", current_period_end: future, last_event_at: "1" }]]]) {
  await seed(rows); await boot(); await sleep(700);
  ok(`${name}: Premium is not on from the account`, await ev(`ENT.active === false && !localStorage.getItem("wlh.ent@${UID}")`));
}
await seed([{ owner_id: UID, plan: "yearly", status: "active", current_period_end: future, last_event_at: "1" }]); await boot(); await waitFor(`ENT.active`, 5000);
ok("a read that fails never ends Premium", await ev(`(async () => { window.__fake.failReads = true; const r = await entLoad(); window.__fake.failReads = false; return r === true && ENT.active === true; })()`));
ok("a clear 'no active subscription' does end it", await ev(`(async () => { window.__fake.DB.entitlements.length = 0; const r = await entLoad(); return r === false && ENT.active === false; })()`));
await seed([], false); await boot(); await sleep(500);
ok("signed out: nothing is read and Premium is off", await ev(`ENT.active === false && !window.__fake.calls.some(c => c[0] === "entitlements")`));

console.log("--- choosing a plan");
await seed([]); await boot("?premium=0#/premium"); await sleep(900);
fnCalls.length = 0;
await ev(`document.querySelector('[data-act="prem-plan"][data-v="monthly"]').click(); true`); await sleep(200);
await ev(`document.querySelector(".sc-handle").dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true })); true`);
ok("sliding to pay shows the checkout panel", await waitFor(`!!document.querySelector(".co-open") || location.hostname === "checkout.stripe.com"`, 4000));
await sleep(600);
ok("one request went to checkout-start with the signed-in token and only the plan name", fnCalls.length === 1 && fnCalls[0].headers.authorization === "Bearer tok" && fnCalls[0].body === JSON.stringify({ plan: "monthly" }), JSON.stringify(fnCalls));
ok("the page then goes to the address Stripe returned", await waitFor(`location.hostname === "checkout.stripe.com"`, 6000), await ev(`location.href`));

await boot("?premium=0#/premium"); await sleep(700);
fnCalls.length = 0; fnReply = { status: 502, body: { state: "error" } };
await ev(`premiumCtaTap("yearly"); true`); await sleep(1800);
ok("if checkout cannot start the panel says so, says nothing was charged, and Premium stays off", await ev(`(() => { const o = document.querySelector(".co-open"); return !!o && o.dataset.state === "fail" && /not charged/.test(o.textContent) && ENT.active === false && location.hostname === "127.0.0.1"; })()`));
await ev(`WLCheckout.close(); true`);

console.log("--- not signed in");
await seed([], false); await boot("?premium=0#/premium"); await sleep(700);
fnCalls.length = 0;
ok("choosing a plan signed out asks for sign-in and calls nothing", await ev(`premiumCtaTap("yearly") === false && !document.querySelector(".co-open") && /Sign in to your account/.test(document.body.textContent) `) && fnCalls.length === 0);

console.log("--- coming back from Stripe");
await seed([{ owner_id: UID, plan: "yearly", status: "active", current_period_end: future, last_event_at: "1" }]);
await boot("?checkout=success"); 
ok("the success return turns Premium on and says so", await waitFor(`ENT.active && /Premium is on for your account/.test(document.body.textContent)`, 8000));
ok("the ?checkout= marker is removed from the address", await ev(`!location.search.includes("checkout")`));
await seed([]); await boot("?checkout=cancel");
ok("the cancel return says nothing was charged and changes nothing", await waitFor(`/You were not charged/.test(document.body.textContent) && ENT.active === false && !location.search.includes("checkout")`, 5000));

console.log("--- the copy follows the provider");
ok("the Premium settings talk about Stripe and the account, not license keys", await ev(`(() => { const d = document.createElement("div"); d.innerHTML = subscriptionPanel(P()); const t = d.textContent; return /Stripe/.test(t) && !/Have a license key|Lemon Squeezy/.test(t); })()`));

ok("no uncaught exceptions", errors.length === 0, errors.join(" | ").slice(0, 400));
console.log(`\n${pass} passed, ${fail} failed`);
ws.close(); procs.forEach(p => { try { p.kill(); } catch {} }); process.exit(fail ? 1 : 0);
