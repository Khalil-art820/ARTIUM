// Keeps countries.stripe_connect_supported in line with Stripe, so the list of
// countries whose teachers can be paid comes from Stripe's API and not from
// people or a list in the code.
//
// Source: GET /v1/country_specs/FR (the platform is French), field
// supported_transfer_countries = "countries that can accept transfers from the
// specified country". The supported set is that list plus FR itself, limited to
// the codes that exist in public.countries.
//
// Called by pg_cron once a day (migration 20261201100000) in CHECK mode (it
// only records what changed on Stripe's side), by the admin page on open in
// check mode, and by the admin's "Sync now" button in APPLY mode. Two ways in,
// deploy with:
//   supabase functions deploy sync-stripe-countries --no-verify-jwt
//   1. x-cron-secret, checked against the Vault secret through
//      check_release_secret() (the same secret release-transfers uses);
//   2. a signed-in admin: the user JWT is verified with the anon client's
//      getUser(), then profiles.is_admin is read with the service role.
// Anything else is 403.
//
// Safety: if the Stripe call fails, the list is empty, or the new set would
// REMOVE more than 30% of the countries currently supported, NOTHING is changed.
// The result is stored as status 'error' / 'suspicious' and audited
// ('stripe_countries.sync_suspicious'); the response is still 200, so the cron
// job never loops on a 500. Stripe's own error text is never stored or returned.
//
// Response: { status: 'ok' | 'suspicious' | 'error', count, added, removed, unknown }
// For 'suspicious', added / removed are what WOULD have changed (not applied);
// count is the number of countries supported right now.
import Stripe from "https://esm.sh/stripe@14?target=deno";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY")!, {
  apiVersion: "2024-06-20",
  httpClient: Stripe.createFetchHttpClient(),
});

const adminClient = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
);

const PLATFORM_COUNTRY = "FR";
const SETTINGS_KEY = "stripe_countries_sync";
// More than this share of today's supported countries disappearing at once is
// treated as a bad answer from Stripe, not a real change.
const MAX_REMOVED_SHARE = 0.3;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}

type Status = "ok" | "suspicious" | "error";
type Row = { iso2: string; stripe_connect_supported: boolean; stripe_approval_status: string };

async function audit(action: string, changes: Record<string, unknown>) {
  const { error } = await adminClient.rpc("write_audit_log", {
    p_action: action,
    p_entity: "countries",
    p_entity_id: PLATFORM_COUNTRY,
    p_changes: changes,
  });
  if (error) console.error("sync-stripe-countries: audit write failed", action);
}

// Who is calling: "cron", an admin's user id, or null (refuse).
async function authorize(req: Request): Promise<{ by: string } | "forbidden" | "error"> {
  const secret = req.headers.get("x-cron-secret");
  if (secret) {
    const { data: ok, error } = await adminClient.rpc("check_release_secret", { p: secret });
    if (error) return "error";
    if (ok === true) return { by: "cron" };
    return "forbidden";
  }

  const authHeader = req.headers.get("Authorization");
  if (!authHeader) return "forbidden";
  const anonClient = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_ANON_KEY")!,
    { global: { headers: { Authorization: authHeader } } },
  );
  const { data: { user }, error: userError } = await anonClient.auth.getUser();
  if (userError || !user) return "forbidden";
  const { data: caller, error: callerError } = await adminClient
    .from("profiles").select("is_admin").eq("id", user.id).maybeSingle();
  if (callerError) return "error";
  return caller?.is_admin === true ? { by: user.id } : "forbidden";
}

// The settings row for a run that changed nothing (suspicious / error): keeps
// the last applied countries and count, records the attempt.
async function recordFailedRun(
  status: Exclude<Status, "ok">,
  reason: string,
  extra: { added?: string[]; removed?: string[]; unknown?: string[] } = {},
) {
  const { data: prev } = await adminClient.from("platform_settings").select("value").eq("key", SETTINGS_KEY).maybeSingle();
  const { data: rows } = await adminClient.from("countries").select("iso2").eq("stripe_connect_supported", true);
  const current = (rows ?? []).map((r: { iso2: string }) => r.iso2).sort();
  const value = {
    ...(prev?.value ?? {}),
    synced_at: new Date().toISOString(),
    platform_country: PLATFORM_COUNTRY,
    count: current.length,
    countries: current,
    status,
    reason,
    added: extra.added ?? [],
    removed: extra.removed ?? [],
    unknown: extra.unknown ?? [],
  };
  const { error } = await adminClient.from("platform_settings").upsert({ key: SETTINGS_KEY, value }, { onConflict: "key" });
  if (error) console.error("sync-stripe-countries: settings write failed");
  return current.length;
}

async function suspicious(
  by: string,
  reason: string,
  extra: { added?: string[]; removed?: string[]; unknown?: string[]; proposed?: number } = {},
) {
  const count = await recordFailedRun("suspicious", reason, extra);
  await audit("stripe_countries.sync_suspicious", {
    reason, by, current: count, proposed: extra.proposed ?? null,
    added: extra.added ?? [], removed: extra.removed ?? [],
  });
  return json({ status: "suspicious", count, added: extra.added ?? [], removed: extra.removed ?? [], unknown: extra.unknown ?? [] });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const who = await authorize(req);
  if (who === "error") return json({ error: "server_error" }, 500);
  if (who === "forbidden") return json({ error: "forbidden" }, 403);
  const by = who.by;
  // Two modes (owner decision 2026-11-29: nothing changes until the admin
  // clicks "Sync with Stripe now"):
  //   check: compare Stripe's list with Artium's and store the difference as
  //          `pending` in the settings row, changing no country. The nightly
  //          cron and the admin page (on open) use it; the admin page shows
  //          "New update on Stripe list" when pending isn't empty.
  //   apply: the admin's Sync button; applies the list and clears pending.
  let mode: "check" | "apply" = by === "cron" ? "check" : "apply";
  if (by !== "cron") {
    try {
      const body = await req.json();
      if (body && body.mode === "check") mode = "check";
    } catch { /* empty body = apply */ }
  }

  try {
    // 1. What exists, and what is supported today.
    const { data: rows, error: rowsError } = await adminClient
      .from("countries").select("iso2, stripe_connect_supported, stripe_approval_status");
    if (rowsError || !rows?.length) {
      console.error("sync-stripe-countries: countries unreadable");
      await audit("stripe_countries.sync_suspicious", { reason: "countries_unreadable", by });
      return json({ status: "error", count: 0, added: [], removed: [], unknown: [] });
    }
    const byCode = new Map<string, Row>((rows as Row[]).map((r) => [r.iso2, r]));
    const currentlySupported = (rows as Row[]).filter((r) => r.stripe_connect_supported).map((r) => r.iso2);

    // 2. Stripe's answer: countries a French platform can transfer to
    // (CountrySpec FR supported_transfer_countries) that are ALSO countries
    // where a Stripe account can be created (the country_specs list). The
    // first list alone includes SEPA-area places like Iceland, Monaco and
    // San Marino, where a teacher couldn't open a Stripe account at all.
    let fromStripe: string[];
    try {
      const spec = await stripe.countrySpecs.retrieve(PLATFORM_COUNTRY);
      const transferTo = Array.isArray(spec.supported_transfer_countries) ? spec.supported_transfer_countries : [];
      const accountCountries = new Set<string>();
      for await (const cs of stripe.countrySpecs.list({ limit: 100 })) {
        if (typeof cs.id === "string") accountCountries.add(cs.id.toUpperCase());
      }
      // An unreadable account-country list must not wipe the transfer list:
      // treat it as a failed call (nothing changes).
      if (accountCountries.size === 0) throw Object.assign(new Error("empty country_specs list"), { code: "empty_country_specs" });
      fromStripe = transferTo.filter((c) => accountCountries.has(String(c).trim().toUpperCase()));
    } catch (err) {
      const code = (err as { code?: unknown })?.code;
      console.error("sync-stripe-countries: Stripe call failed", typeof code === "string" ? code : "stripe_error");
      // A failed check changes nothing and records nothing; the page just
      // says it couldn't check.
      if (mode === "check") return json({ status: "error", mode, count: currentlySupported.length, pending_added: [], pending_removed: [] });
      const count = await recordFailedRun("error", "stripe_call_failed");
      await audit("stripe_countries.sync_suspicious", { reason: "stripe_call_failed", by, current: count });
      return json({ status: "error", count, added: [], removed: [], unknown: [] });
    }

    const codes = new Set(
      fromStripe.map((c) => String(c).trim().toUpperCase()).filter((c) => /^[A-Z]{2}$/.test(c)),
    );
    codes.add(PLATFORM_COUNTRY);
    const target = new Set<string>();
    const unknown: string[] = [];
    for (const c of codes) {
      if (byCode.has(c)) target.add(c);
      else unknown.push(c);
    }
    unknown.sort();

    const added = [...target].filter((c) => !byCode.get(c)!.stripe_connect_supported).sort();
    const removed = currentlySupported.filter((c) => !target.has(c)).sort();

    // Check mode: store the difference, change no country.
    if (mode === "check") {
      const looksWrong = fromStripe.length === 0 || target.size <= 1 ||
        (currentlySupported.length > 0 && removed.length > currentlySupported.length * MAX_REMOVED_SHARE);
      const { data: prev } = await adminClient.from("platform_settings").select("value").eq("key", SETTINGS_KEY).maybeSingle();
      const pending = { added, removed, checked_at: new Date().toISOString(), looks_wrong: looksWrong };
      const { error: pendErr } = await adminClient.from("platform_settings").upsert({
        key: SETTINGS_KEY,
        value: { ...(prev?.value ?? {}), platform_country: PLATFORM_COUNTRY, pending },
      }, { onConflict: "key" });
      if (pendErr) console.error("sync-stripe-countries: pending write failed");
      return json({ status: "ok", mode, count: currentlySupported.length, pending_added: added, pending_removed: removed, looks_wrong: looksWrong });
    }

    // 3. Safety. Stripe's list is only FR once everything else was dropped.
    if (fromStripe.length === 0 || target.size <= 1) {
      return await suspicious(by, "empty_list", { added, removed, unknown, proposed: target.size });
    }
    if (currentlySupported.length > 0 && removed.length > currentlySupported.length * MAX_REMOVED_SHARE) {
      return await suspicious(by, "too_many_removed", { added, removed, unknown, proposed: target.size });
    }

    // 4. Apply, only rows that differ, so countries_audit logs real changes.
    // Supported -> confirmed. Unsupported -> pending, never not_supported:
    // a country outside Stripe's list is "not yet", not a permanent refusal.
    const toEnable = [...target].filter((c) => {
      const r = byCode.get(c)!;
      return !r.stripe_connect_supported || r.stripe_approval_status !== "confirmed";
    });
    if (toEnable.length) {
      const { error } = await adminClient.from("countries")
        .update({ stripe_connect_supported: true, stripe_approval_status: "confirmed", last_verified_at: new Date().toISOString() })
        .in("iso2", toEnable);
      if (error) throw new Error("enable failed");
    }
    if (removed.length) {
      const { error } = await adminClient.from("countries")
        .update({ stripe_connect_supported: false, stripe_approval_status: "pending" })
        .in("iso2", removed);
      if (error) throw new Error("disable failed");
    }

    // 5. Record.
    const countries = [...target].sort();
    const { error: settingsError } = await adminClient.from("platform_settings").upsert({
      key: SETTINGS_KEY,
      value: {
        synced_at: new Date().toISOString(),
        platform_country: PLATFORM_COUNTRY,
        count: countries.length,
        countries,
        status: "ok",
        added,
        removed,
        unknown,
        // Applied: nothing left to sync until Stripe changes again.
        pending: { added: [], removed: [], checked_at: new Date().toISOString(), looks_wrong: false },
      },
    }, { onConflict: "key" });
    if (settingsError) console.error("sync-stripe-countries: settings write failed");
    if (added.length || removed.length) {
      await audit("stripe_countries.sync", { added, removed, count: countries.length, by });
    }

    return json({ status: "ok", count: countries.length, added, removed, unknown });
  } catch (err) {
    console.error("sync-stripe-countries failed", (err as Error)?.message);
    try {
      const count = await recordFailedRun("error", "sync_failed");
      await audit("stripe_countries.sync_suspicious", { reason: "sync_failed", by, current: count });
      return json({ status: "error", count, added: [], removed: [], unknown: [] });
    } catch {
      return json({ status: "error", count: 0, added: [], removed: [], unknown: [] });
    }
  }
});
