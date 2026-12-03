// Premium checkout start. Supabase gives edge functions SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY itself. Secrets to set by hand
// (never in the repo): STRIPE_SECRET_KEY, STRIPE_PRICE_MONTHLY, STRIPE_PRICE_YEARLY; optionally STRIPE_API_VERSION.
// Deploy with --no-verify-jwt (the handler checks the token). See handler.ts.
import { createClient } from "npm:@supabase/supabase-js@2.117.2";
import { handle, type Deps } from "./handler.ts";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false, autoRefreshToken: false } });

const deps: Deps = {
  getUser: async (token) => { const { data, error } = await sb.auth.getUser(token); return error || !data.user ? null : { id: data.user.id, email: data.user.email ?? null }; },
  existing: async (ownerId) => {
    const { data, error } = await sb.from("entitlements").select("provider_customer_id,status,current_period_end")
      .eq("owner_id", ownerId).eq("provider", "stripe").order("last_event_at", { ascending: false }).limit(5);
    if (error) return "error";
    if (!data?.length) return null;
    const live = data.some((r) => r.status === "active" || r.status === "past_due");
    return { customer: data.find((r) => r.provider_customer_id)?.provider_customer_id ?? null, live };
  },
};

Deno.serve((req) => handle(req, (k) => Deno.env.get(k), fetch, deps));
