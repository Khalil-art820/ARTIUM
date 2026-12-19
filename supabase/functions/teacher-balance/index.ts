// teacher-balance: read-only "Your balance" data for the signed-in teacher.
//
// Contract: POST, caller's user JWT, body ignored (the Stripe account is always
// the caller's own, looked up in teacher_payout_accounts; never taken from the
// request).
//   401 { error: "Unauthorized" }                 no/invalid JWT
//   200 { ok: true, has_account: false }          no connected account (or Stripe
//                                                 says it is gone / access revoked)
//   200 { ok: true, has_account: true, currency: "eur",
//         available_cents, pending_cents,         connected-account balance, EUR
//         in_transit_cents,                       payouts 'pending' + 'in_transit'
//         next_arrival,                           earliest arrival of those, ISO|null
//         payouts: [{ amount_cents, arrival, status }],  newest first, max 10, EUR
//         schedule: { interval, delay_days } | null }
//   500 { error: "server_error" }                 Stripe or DB failure (generic)
// No writes, no audit, and no bank details or account ids in the response.
//
// Deploy: supabase functions deploy teacher-balance   (JWT verification stays on)
import Stripe from "https://esm.sh/stripe@14?target=deno";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY")!, {
  apiVersion: "2024-06-20",
  httpClient: Stripe.createFetchHttpClient(),
});

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

// The connected account no longer exists or the platform lost access to it.
const isAccountGone = (err: any) =>
  err?.code === "resource_missing" ||
  err?.code === "account_invalid" ||
  err?.type === "StripePermissionError" ||
  err?.rawType === "invalid_request_error" && /account/i.test(err?.message ?? "") && /(does not exist|not connected|access)/i.test(err?.message ?? "");

const sumEur = (entries: { amount: number; currency: string }[] | undefined) =>
  (entries ?? []).filter((e) => e.currency === "eur").reduce((s, e) => s + e.amount, 0);

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS });
  }
  if (req.method !== "POST") {
    return new Response("Method not allowed", { status: 405, headers: CORS });
  }

  const authHeader = req.headers.get("Authorization");
  if (!authHeader) return json({ error: "Unauthorized" }, 401);

  const anonClient = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_ANON_KEY")!,
    { global: { headers: { Authorization: authHeader } } }
  );
  const { data: { user }, error: userError } = await anonClient.auth.getUser();
  if (userError || !user) return json({ error: "Unauthorized" }, 401);

  const adminClient = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
  );

  try {
    const { data: row, error: rowError } = await adminClient
      .from("teacher_payout_accounts")
      .select("stripe_account_id")
      .eq("profile_id", user.id)
      .maybeSingle();

    if (rowError) {
      console.error("teacher-balance read failed", rowError.message);
      return json({ error: "server_error" }, 500);
    }
    if (!row?.stripe_account_id) return json({ ok: true, has_account: false });

    const stripeAccount = row.stripe_account_id;

    // The schedule is a nice-to-have: any failure there leaves it null.
    const schedulePromise = stripe.accounts.retrieve(stripeAccount)
      .then((acct) => {
        const s = acct.settings?.payouts?.schedule;
        return s?.interval ? { interval: s.interval, delay_days: s.delay_days ?? null } : null;
      })
      .catch(() => null);

    const [balance, payoutList, schedule] = await Promise.all([
      stripe.balance.retrieve({}, { stripeAccount }),
      stripe.payouts.list({ limit: 10 }, { stripeAccount }),
      schedulePromise,
    ]);

    const payouts = payoutList.data
      .filter((p) => p.currency === "eur")
      .sort((a, b) => b.created - a.created)
      .map((p) => ({
        amount_cents: p.amount,
        arrival: new Date(p.arrival_date * 1000).toISOString(),
        status: p.status,
        _arrival_ts: p.arrival_date,
      }));

    const moving = payouts.filter((p) => p.status === "pending" || p.status === "in_transit");
    const inTransit = moving.reduce((s, p) => s + p.amount_cents, 0);
    const nextTs = moving.length ? Math.min(...moving.map((p) => p._arrival_ts)) : null;

    return json({
      ok: true,
      has_account: true,
      currency: "eur",
      available_cents: sumEur(balance.available),
      pending_cents: sumEur(balance.pending),
      in_transit_cents: inTransit,
      next_arrival: nextTs === null ? null : new Date(nextTs * 1000).toISOString(),
      payouts: payouts.map(({ _arrival_ts, ...p }) => p),
      schedule,
    });
  } catch (err) {
    if (isAccountGone(err)) return json({ ok: true, has_account: false });
    console.error("teacher-balance failed", err?.type ?? err?.message);
    return json({ error: "server_error" }, 500);
  }
});
