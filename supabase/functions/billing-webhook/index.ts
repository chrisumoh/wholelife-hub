// Billing webhook. Supabase gives edge functions SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY itself. Secrets to set by hand (never in
// the repo): STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET (the endpoint's whsec_...), STRIPE_PRICE_MONTHLY, STRIPE_PRICE_YEARLY.
// Deploy with --no-verify-jwt (Stripe sends no Supabase token; the signature is checked in the handler).
import { createClient } from "npm:@supabase/supabase-js@2.117.2";
import { handle, type Store } from "./handler.ts";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false, autoRefreshToken: false } });
const P = "stripe";

const store: Store = {
  get: async (id) => {
    const { data, error } = await sb.from("entitlements").select("owner_id,status,last_event_at").eq("provider", P).eq("provider_subscription_id", id).maybeSingle();
    return error ? "error" : data;
  },
  put: async (row, eventAt) => {
    const { error } = await sb.from("entitlements").upsert({ ...row, provider: P, last_event_at: eventAt, updated_at: new Date().toISOString() }, { onConflict: "provider,provider_subscription_id" });
    return !error;
  },
  byCustomer: async (cust) => {
    const { data, error } = await sb.from("entitlements").select("provider_subscription_id,owner_id,last_event_at")
      .eq("provider", P).eq("provider_customer_id", cust).in("status", ["active", "past_due"]).order("last_event_at", { ascending: false }).limit(1);
    return error ? "error" : data?.[0] ?? null;
  },
  mark: async (id, status, eventAt) => {
    const { error } = await sb.from("entitlements").update({ status, last_event_at: eventAt, updated_at: new Date().toISOString() }).eq("provider", P).eq("provider_subscription_id", id);
    return !error;
  },
};

Deno.serve((req) => handle(req, (k) => Deno.env.get(k), fetch, store));
