import Stripe from "https://esm.sh/stripe@14?target=deno";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { readChargeFlow } from "../_shared/chargeFlow.ts";

const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY")!, {
  apiVersion: "2024-06-20",
  httpClient: Stripe.createFetchHttpClient(),
});

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

// Only ever redirect back into the app itself. The refresh/return URLs are
// client-supplied (Stripe requires an absolute URL and the client knows its
// own origin), but an attacker-supplied redirect target is exactly the kind
// of thing an Account Link should never carry, so it is validated against
// the two origins Artium is actually served from.
// Exact-origin allowlist. Never prefix-match a URL string: "https://art-ium.com.evil.com"
// and "https://art-ium.com@evil.com" both begin with the production origin.
const ALLOWED_ORIGINS = new Set([
  "https://art-ium.com",
  "http://localhost:5173",
  "http://localhost:4173",
]);

function isAllowedUrl(url: string) {
  try {
    return ALLOWED_ORIGINS.has(new URL(url).origin);
  } catch {
    return false;
  }
}

// Which establishment countries can get a payout account is the admin's call
// (Admin -> Countries: teachers ENABLED + "Payouts allowed"), read below as
// countries.teacher_paid_lessons_enabled. Stripe documents payouts from a
// French platform for 33 countries (EU27, LI, NO, GB, CH, CA, US); the admin
// page warns before allowing any other, and Stripe refuses what it can't do.

// individual and sole_trader are both a natural person to Stripe.
function businessTypeFor(legalStatus: string): "individual" | "company" | "non_profit" {
  if (legalStatus === "company") return "company";
  if (legalStatus === "association") return "non_profit";
  return "individual";
}

// What Stripe lets us pre-fill, from the teacher's saved payout profile.
// Names and the IBAN are collected by Stripe itself; Artium never sees the
// bank account.
function prefillFor(p: any, phone?: string | null) {
  const address = {
    line1: p.address_line1,
    line2: p.address_line2 || undefined,
    postal_code: p.postal_code,
    city: p.city,
    country: p.address_country,
  };
  if (p.legal_status === "company" || p.legal_status === "association") {
    return {
      company: { name: p.company_name || undefined, address, phone: phone || undefined },
    };
  }
  const [year, month, day] = String(p.birth_date).split("-").map(Number);
  return {
    individual: {
      first_name: p.legal_first_name,
      last_name: p.legal_last_name,
      dob: { day, month, year },
      address,
      email: p.payout_email || undefined,
      phone: phone || undefined,
    },
  };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS });
  }
  if (req.method !== "POST") {
    return new Response("Method not allowed", { status: 405, headers: CORS });
  }

  const authHeader = req.headers.get("Authorization");
  if (!authHeader) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401, headers: { ...CORS, "Content-Type": "application/json" } });
  }

  const anonClient = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_ANON_KEY")!,
    { global: { headers: { Authorization: authHeader } } }
  );
  const { data: { user }, error: userError } = await anonClient.auth.getUser();
  if (userError || !user) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401, headers: { ...CORS, "Content-Type": "application/json" } });
  }

  const adminClient = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
  );

  const fail = (error: string, status: number) =>
    new Response(JSON.stringify({ error }), { status, headers: { ...CORS, "Content-Type": "application/json" } });

  try {
    const body = await req.json().catch(() => ({}));
    // Two entry points. {mode:'embedded'} is the Payment account page: it
    // returns a client secret for Stripe's embedded onboarding and needs a
    // submitted payout profile. {refreshUrl, returnUrl} is the older hosted
    // link, kept so the Edit profile panel keeps working.
    const embedded = body?.mode === "embedded";
    const { refreshUrl, returnUrl } = body ?? {};
    if (!embedded && (!isAllowedUrl(refreshUrl) || !isAllowedUrl(returnUrl))) {
      return fail("Invalid redirect URL", 400);
    }

    const { data: profile, error: profileError } = await adminClient
      .from("profiles")
      .select("id, name, conservatory_email, role, approved")
      .eq("id", user.id)
      .single();
    if (profileError || !profile) return fail("No profile found for this account", 404);
    // Only an approved teacher (role 'student') may open a Stripe account;
    // learners and accounts still awaiting approval must not create one.
    if (profile.role !== "student" || profile.approved !== true) return fail("not_eligible", 403);

    const { data: priv } = await adminClient
      .from("profile_private")
      .select("conservatory_email, phone")
      .eq("id", user.id)
      .maybeSingle();

    const { data: payoutProfile } = await adminClient
      .from("teacher_payout_profile")
      .select("*")
      .eq("profile_id", user.id)
      .maybeSingle();

    const { data: compliance } = await adminClient
      .from("teacher_compliance")
      .select("establishment_country")
      .eq("profile_id", user.id)
      .maybeSingle();
    const establishment: string | null = compliance?.establishment_country ?? null;

    const { data: existing } = await adminClient
      .from("teacher_payout_accounts")
      .select("stripe_account_id")
      .eq("profile_id", user.id)
      .maybeSingle();

    // "Profile complete" is a submitted payout profile AND tax identifiers
    // consistent with the status: a TIN (or "my country issues none"), except
    // French companies and associations, which are identified by their SIRET.
    let profileComplete = false;
    if (payoutProfile?.submitted_at) {
      const { data: tax } = await adminClient
        .from("teacher_tax_ids")
        .select("tin_cipher, no_tin_issued, siret_cipher")
        .eq("profile_id", user.id)
        .maybeSingle();
      const frEntity = establishment === "FR"
        && (payoutProfile.legal_status === "company" || payoutProfile.legal_status === "association");
      profileComplete = !!tax && (frEntity ? !!tax.siret_cipher : (!!tax.tin_cipher || tax.no_tin_issued === true));
    }
    // Nobody reaches Stripe onboarding without the DAC7 data and the
    // certification: embedded always, the legacy link when it would create a
    // new account. An existing account keeps getting its link.
    if ((embedded || !existing?.stripe_account_id) && !profileComplete) return fail("profile_incomplete", 409);

    // The country gate. Embedded mode always applies it. The legacy mode
    // applies it whenever it would create an account; an existing account may
    // still get a link so French accounts keep working (M2 below still holds).
    if (embedded || !existing?.stripe_account_id) {
      if (!establishment) return fail("where_you_work_missing", 409);
      // The admin decides (Admin -> Countries): teachers ENABLED and
      // "Payouts allowed" both on, derived into teacher_paid_lessons_enabled
      // (20261201000000). A read error fails closed.
      const { data: country, error: countryError } = await adminClient
        .from("countries")
        .select("teacher_paid_lessons_enabled")
        .eq("iso2", establishment)
        .maybeSingle();
      if (countryError) return fail("server_error", 500);
      if (country?.teacher_paid_lessons_enabled !== true) {
        return fail("country_not_enabled", 409);
      }
    }

    // Prefill and business type come from the profile when one is complete.
    const useProfile = profileComplete;
    let accountId = existing?.stripe_account_id;

    if (!accountId) {
      const params: Stripe.AccountCreateParams = {
        type: "express",
        country: establishment!,
        email: (useProfile && payoutProfile.payout_email) || priv?.conservatory_email || profile.conservatory_email || undefined,
        metadata: { profile_id: user.id },
        // Normal (full) service agreement everywhere, as before: destination
        // charges without on_behalf_of, and cross-border payouts, need it.
        // Never set a "recipient" agreement: it can't be changed afterwards.
        capabilities: { card_payments: { requested: true }, transfers: { requested: true } },
      };
      // Locked flow: the teacher's share of a lesson sits on the teacher's own
      // Stripe balance until Artium releases it, so the account must never pay
      // out by itself. Separate mode keeps Stripe's default (automatic) schedule.
      if ((await readChargeFlow(adminClient)).mode === "locked") {
        params.settings = { payouts: { schedule: { interval: "manual" } } };
      }
      if (useProfile) {
        params.business_type = businessTypeFor(payoutProfile.legal_status);
        params.business_profile = {
          mcc: "8299",
          product_description: "Private music lessons booked through Artium",
        };
        Object.assign(params, prefillFor(payoutProfile, priv?.phone));
      }
      // The key makes a double click (or a retry after a failed save of the
      // row below) return the same account instead of creating a second one.
      const idempotencyKey = "connect-acct-" + user.id;
      let account: Stripe.Account;
      try {
        account = await stripe.accounts.create(params, { idempotencyKey });
      } catch (err) {
        // Some countries don't accept 'non_profit': fall back once to
        // 'company' (a different key, as the parameters differ).
        if (params.business_type !== "non_profit") throw err;
        console.error("stripe-connect-onboard non_profit refused, retrying as company", err?.message);
        params.business_type = "company";
        account = await stripe.accounts.create(params, { idempotencyKey: idempotencyKey + "-company" });
      }
      accountId = account.id;

      const { error: upsertError } = await adminClient
        .from("teacher_payout_accounts")
        .upsert({
          profile_id: user.id,
          stripe_account_id: accountId,
          stripe_onboarding_status: "in_progress",
          updated_at: new Date().toISOString(),
        });
      if (upsertError) {
        console.error("stripe-connect-onboard upsert failed", upsertError.message);
        return fail("server_error", 500);
      }
    } else {
      // An account's country can't change. If the teacher's establishment
      // country no longer matches it (an old account created without a
      // country, or a changed profile), no session and no link: the account
      // has to be recreated by hand. Accounts created before this change
      // defaulted to the platform country (FR).
      if (establishment) {
        const account = await stripe.accounts.retrieve(accountId);
        if (account.country !== establishment) return fail("account_country_mismatch", 409);
      }

      await adminClient
        .from("teacher_payout_accounts")
        .update({ stripe_onboarding_status: "in_progress", updated_at: new Date().toISOString() })
        .eq("profile_id", user.id);
      // No prefill on an existing account: Stripe refuses most changes once
      // data is submitted, and the teacher completes the rest in onboarding.
    }

    if (embedded) {
      // Never cached: a session secret is single use and short lived.
      const session = await stripe.accountSessions.create({
        account: accountId,
        components: {
          account_onboarding: {
            enabled: true,
            features: { external_account_collection: true },
          },
        },
      });
      return new Response(JSON.stringify({ client_secret: session.client_secret }), {
        headers: { ...CORS, "Content-Type": "application/json" },
      });
    }

    const accountLink = await stripe.accountLinks.create({
      account: accountId,
      refresh_url: refreshUrl,
      return_url: returnUrl,
      type: "account_onboarding",
    });

    return new Response(JSON.stringify({ url: accountLink.url }), {
      headers: { ...CORS, "Content-Type": "application/json" },
    });
  } catch (err) {
    console.error("stripe-connect-onboard failed", err?.message);
    return fail("server_error", 500);
  }
});
