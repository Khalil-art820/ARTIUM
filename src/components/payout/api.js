import { supabase } from "../../lib/supabase.js";

// Everything the payment account screens say to the server. Tax numbers pass
// through here once, in the request body of save-payout-profile; they are never
// stored, logged or put in a URL on this side.

const FN = (name) => `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/${name}`;

async function token() {
  const { data: { session } } = await supabase.auth.getSession();
  return session ? session.access_token : null;
}

async function post(name, body) {
  const t = await token();
  if (!t) return { ok: false, status: 401, json: { error: "not_signed_in" } };
  try {
    const res = await fetch(FN(name), {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${t}` },
      body: JSON.stringify(body || {}),
    });
    const json = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, json: json || {} };
  } catch {
    return { ok: false, status: 0, json: { error: "network" } };
  }
}

// null = nothing saved yet. Throws when the read itself fails.
export async function fetchPayoutProfile() {
  const { data, error } = await supabase.rpc("my_payout_profile");
  if (error) throw error;
  return data || null;
}

// The account row the Stripe webhook keeps up to date; null when absent or unreadable.
export async function fetchPayoutAccount(profileId) {
  if (!profileId) return null;
  const { data, error } = await supabase.from("teacher_payout_accounts")
    .select("stripe_onboarding_status, payout_status, payout_method_last4, payout_method_bank, requirements_due")
    .eq("profile_id", profileId).maybeSingle();
  return error || !data ? null : data;
}

export const savePayoutProfile = (body) => post("save-payout-profile", body);

// Asks Stripe (through our function) to refresh the stored status; best effort.
export async function refreshStripeStatus() {
  await post("stripe-connect-status", {});
  try { window.dispatchEvent(new Event("artium-payout-change")); } catch { /* old browser */ }
}

// { secret } or { error: code }
export async function createEmbeddedSession() {
  const r = await post("stripe-connect-onboard", { mode: "embedded" });
  if (r.ok && r.json.client_secret) return { secret: r.json.client_secret };
  return { error: r.json.error || "server_error" };
}

// The older flow: Stripe's own page, then back here.
export async function startHostedOnboarding() {
  const base = window.location.origin + window.location.pathname;
  const r = await post("stripe-connect-onboard", { refreshUrl: base + "?payouts=refresh", returnUrl: base + "?payouts=return" });
  if (r.ok && r.json.url) { window.location.href = r.json.url; return { redirected: true }; }
  return { error: r.json.error || "server_error" };
}

export async function clientSecretFetcher() {
  const r = await createEmbeddedSession();
  if (!r.secret) throw new Error(r.error);
  return r.secret;
}

export const stripeKey = () => import.meta.env.VITE_STRIPE_PUBLISHABLE_KEY || "";
