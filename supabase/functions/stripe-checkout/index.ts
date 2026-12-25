import Stripe from "npm:stripe@14.25.0";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { readChargeFlow } from "../_shared/chargeFlow.ts";
import { markOldFlowPayoutsOwed } from "../_shared/lockedFlow.ts";

const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY")!, {
  apiVersion: "2024-06-20",
  httpClient: Stripe.createFetchHttpClient(),
});

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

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

// Same figure PROMO_RATE * 5 works out to in src/App.jsx (€13 * 5). Fixed
// here, server-side, rather than trusted from the client.
// Fallback only — the live price is the platform_settings row
// 'promo_total_cents', changeable in the DB without a deploy.
const PROMO_TOTAL_CENTS_FALLBACK = 65 * 100;

async function promoTotalCents(adminClient: ReturnType<typeof createClient>) {
  const { data } = await adminClient
    .from("platform_settings")
    .select("value")
    .eq("key", "promo_total_cents")
    .maybeSingle();
  const cents = data?.value?.cents;
  return Number.isInteger(cents) && cents > 0 ? cents : PROMO_TOTAL_CENTS_FALLBACK;
}

// lesson_sessions holds Paris wall-clock date and time (see report-no-show for
// the long version). Keep this identical to the copy there.
function parisOffsetMinutesAt(utcMs: number): number {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone: "Europe/Paris",
    timeZoneName: "longOffset",
    hour: "2-digit",
  });
  const part = dtf.formatToParts(new Date(utcMs)).find((p) => p.type === "timeZoneName")?.value || "GMT+1";
  const m = part.match(/GMT([+-]\d{1,2})(?::(\d{2}))?/);
  if (!m) return 60;
  const h = parseInt(m[1], 10);
  const mm = m[2] ? parseInt(m[2], 10) : 0;
  return h * 60 + (h < 0 ? -mm : mm);
}

// Wall-clock Europe/Paris -> the real UTC instant, agreeing with Postgres
// `at time zone 'Europe/Paris'` including the DST hours: the offset is taken at
// the candidate instant and corrected in two passes. A time that doesn't exist
// (spring gap) resolves to the later valid instant; an ambiguous one (autumn)
// to standard time. NaN in, NaN out. Keep identical in every function that
// has this copy.
function parisWallClockToUtc(dateStr: string, timeStr: string): Date {
  const wallMs = Date.parse(`${dateStr}T${timeStr}:00Z`);
  if (!Number.isFinite(wallMs)) return new Date(NaN);
  let guess = wallMs - parisOffsetMinutesAt(wallMs) * 60 * 1000;
  guess = wallMs - parisOffsetMinutesAt(guess) * 60 * 1000;
  return new Date(guess);
}
// A lesson can only be bought while it is still at least this far away.
const MIN_LEAD_MS = 15 * 60 * 1000;

// Learner-protection limits: platform_settings row 'learner_limits', editable by
// admins. Each value falls back to its default when missing or invalid
// (whole number, events/reports 1..50, days 1..365). Keep identical in
// stripe-checkout and report-no-show.
const LEARNER_LIMIT_DEFAULTS = {
  no_show_reports_max: 3,
  no_show_reports_days: 90,
  booking_block_events: 5,
  booking_block_days: 30,
};
async function learnerLimits(adminClient: ReturnType<typeof createClient>) {
  const { data } = await adminClient
    .from("platform_settings")
    .select("value")
    .eq("key", "learner_limits")
    .maybeSingle();
  const v = (data?.value ?? {}) as Record<string, unknown>;
  const pick = (k: keyof typeof LEARNER_LIMIT_DEFAULTS, max: number) => {
    const n = v[k];
    return Number.isInteger(n) && (n as number) >= 1 && (n as number) <= max ? (n as number) : LEARNER_LIMIT_DEFAULTS[k];
  };
  return {
    no_show_reports_max: pick("no_show_reports_max", 50),
    no_show_reports_days: pick("no_show_reports_days", 365),
    booking_block_events: pick("booking_block_events", 50),
    booking_block_days: pick("booking_block_days", 365),
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function commissionRateFor(adminClient: ReturnType<typeof createClient>, teacherId: string | null, category: string) {
  if (teacherId) {
    const { data: teacherAndCategory } = await adminClient
      .from("commission_overrides")
      .select("rate")
      .eq("teacher_id", teacherId)
      .eq("category", category)
      .maybeSingle();
    if (teacherAndCategory) return teacherAndCategory.rate as number;

    const { data: teacherOnly } = await adminClient
      .from("commission_overrides")
      .select("rate")
      .eq("teacher_id", teacherId)
      .is("category", null)
      .maybeSingle();
    if (teacherOnly) return teacherOnly.rate as number;
  }

  const { data: categoryOnly } = await adminClient
    .from("commission_overrides")
    .select("rate")
    .is("teacher_id", null)
    .eq("category", category)
    .maybeSingle();
  if (categoryOnly) return categoryOnly.rate as number;

  const { data: platform } = await adminClient
    .from("platform_settings")
    .select("value")
    .eq("key", "artium_commission_rate")
    .single();
  return (platform?.value as { rate?: number })?.rate ?? 0.10;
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

  try {
    const { kind, teacherId, sessionId, successUrl, cancelUrl, preflight } = await req.json();
    // preflight: true = run the learner and teacher checks only, then answer
    // { ok: true } (no payments row, no Checkout). No redirect URLs needed.
    const isPreflight = preflight === true;

    if (!isPreflight && (!isAllowedUrl(successUrl) || !isAllowedUrl(cancelUrl))) {
      return new Response(JSON.stringify({ error: "Invalid redirect URL" }), { status: 400, headers: { ...CORS, "Content-Type": "application/json" } });
    }
    if (kind !== "lesson" && kind !== "promotion") {
      return new Response(JSON.stringify({ error: "Invalid kind" }), { status: 400, headers: { ...CORS, "Content-Type": "application/json" } });
    }

    if (isPreflight && kind === "promotion") {
      // Nothing to check ahead of a promotion payment.
      return new Response(JSON.stringify({ ok: true }), { headers: { ...CORS, "Content-Type": "application/json" } });
    }

    const currency = "eur";
    const sessionParams: Stripe.Checkout.SessionCreateParams = {
      mode: "payment",
      success_url: successUrl,
      cancel_url: cancelUrl,
    };

    let grossCents: number;
    let commissionCents: number;
    let teacherProfileId: string | null = null;
    let teacherAccountId: string | null = null;
    let sessionDueMs: number | null = null;
    let sessionStartMs: number | null = null;
    // Late-cancellation fee fixed at booking (lesson payments only).
    let lateFeePct: number | null = null;
    let productName: string;
    // Locked flow (see _shared/chargeFlow.ts), decided once per lesson payment.
    let locked = false;
    // The connected account to put on manual payouts just before the payment row is
    // created (set in the lesson branch when it is on any other schedule).
    let healManualFor: string | null = null;

    if (kind === "lesson") {
      if (!teacherId) {
        return new Response(JSON.stringify({ error: "invalid_session" }), { status: 400, headers: { ...CORS, "Content-Type": "application/json" } });
      }

      // A teacher can't book (and pay) their own lesson: card testing, chargebacks on Artium.
      if (String(teacherId).toLowerCase() === user.id.toLowerCase()) {
        return new Response(JSON.stringify({ error: "self_booking", code: "self_booking" }), { status: 400, headers: { ...CORS, "Content-Type": "application/json" } });
      }

      // Abuse guard: repeated late cancellations (12–24h or <12h before a
      // paid session — see cancel-session) log a 'late_cancel' row in
      // cancellation_events and a lost no-show claim logs 'contest_upheld'
      // (no-show reports log 'no_show_report', which only feeds report-no-show's cap). At
      // learner_limits.booking_block_events or more in the trailing
      // booking_block_days (default 5 in 30) this account is temporarily
      // restricted from booking a new paid lesson. cancel-session's response
      // separately surfaces a heads-up warning to the learner once their count
      // reaches 3, well before this refusal.
      const limits = await learnerLimits(adminClient);
      const windowStartIso = new Date(Date.now() - limits.booking_block_days * 24 * 60 * 60 * 1000).toISOString();
      const { count: lateCancelCount } = await adminClient
        .from("cancellation_events")
        .select("id", { count: "exact", head: true })
        .eq("learner_id", user.id)
        .in("kind", ["late_cancel", "contest_upheld"])
        .gte("created_at", windowStartIso);
      if ((lateCancelCount ?? 0) >= limits.booking_block_events) {
        return new Response(JSON.stringify({ error: "booking_restricted" }), { status: 403, headers: { ...CORS, "Content-Type": "application/json" } });
      }

      const { data: teacher, error: teacherError } = await adminClient
        .from("profiles")
        .select("id, name, teaching_open, teaching_price")
        .eq("id", teacherId)
        .single();
      if (teacherError || !teacher) {
        return new Response(JSON.stringify({ error: "teacher_not_ready" }), { status: 404, headers: { ...CORS, "Content-Type": "application/json" } });
      }
      const price = parseFloat(String(teacher.teaching_price ?? "").replace(/[^0-9.]/g, ""));
      if (!teacher.teaching_open || !price) {
        return new Response(JSON.stringify({ error: "teacher_not_ready" }), { status: 400, headers: { ...CORS, "Content-Type": "application/json" } });
      }

      const { data: payout } = await adminClient
        .from("teacher_payout_accounts")
        .select("stripe_account_id, payout_status")
        .eq("profile_id", teacherId)
        .maybeSingle();
      if (!payout || payout.payout_status !== "ready" || !payout.stripe_account_id) {
        return new Response(JSON.stringify({ error: "teacher_not_ready" }), { status: 400, headers: { ...CORS, "Content-Type": "application/json" } });
      }

      // Stage 5: paid lessons need more than a ready Stripe account. The
      // teacher must have submitted the payout profile (legal identity, DAC7
      // certification) and work from a country an admin has opened for paid
      // lessons. Same code as every other "can't be paid" case, so the app
      // shows one message.
      const [{ data: payoutProfile, error: payoutProfileError }, { data: compliance, error: complianceError }] = await Promise.all([
        adminClient.from("teacher_payout_profile").select("submitted_at").eq("profile_id", teacherId).maybeSingle(),
        adminClient.from("teacher_compliance").select("establishment_country").eq("profile_id", teacherId).maybeSingle(),
      ]);
      if (payoutProfileError || complianceError) {
        console.error("stripe-checkout teacher eligibility lookup failed");
        return new Response(JSON.stringify({ error: "server_error" }), { status: 500, headers: { ...CORS, "Content-Type": "application/json" } });
      }
      if (!payoutProfile?.submitted_at || !compliance?.establishment_country) {
        return new Response(JSON.stringify({ error: "teacher_not_ready" }), { status: 400, headers: { ...CORS, "Content-Type": "application/json" } });
      }
      const { data: establishmentCountry, error: establishmentError } = await adminClient
        .from("countries")
        .select("teacher_paid_lessons_enabled")
        .eq("iso2", compliance.establishment_country)
        .maybeSingle();
      if (establishmentError) {
        console.error("stripe-checkout establishment country lookup failed");
        return new Response(JSON.stringify({ error: "server_error" }), { status: 500, headers: { ...CORS, "Content-Type": "application/json" } });
      }
      if (establishmentCountry?.teacher_paid_lessons_enabled !== true) {
        return new Response(JSON.stringify({ error: "teacher_not_ready" }), { status: 400, headers: { ...CORS, "Content-Type": "application/json" } });
      }

      // Locked flow (platform_settings 'charge_flow'; see _shared/chargeFlow.ts):
      // a destination charge puts the teacher's share on the teacher's own
      // Stripe balance at once, so the account must be able to receive
      // transfers, and must be on manual payouts: on any other schedule the
      // money would be paid out to the teacher's bank on its own, and the lock
      // would be gone. Read live from Stripe: payout_status above only says
      // charges + payouts are enabled. In separate mode none of this runs.
      const flow = await readChargeFlow(adminClient);
      locked = flow.mode === "locked";
      if (locked) {
        let account: Stripe.Account;
        try {
          account = await stripe.accounts.retrieve(payout.stripe_account_id);
        } catch (acctErr) {
          console.error("stripe-checkout connected account read failed", acctErr?.code ?? "error");
          return new Response(JSON.stringify({ error: "server_error" }), { status: 500, headers: { ...CORS, "Content-Type": "application/json" } });
        }
        if (account.capabilities?.transfers !== "active") {
          return new Response(JSON.stringify({ error: "teacher_not_ready" }), { status: 400, headers: { ...CORS, "Content-Type": "application/json" } });
        }
        // An account still on a schedule (created before the switch, and not yet
        // moved by admin-payment-action) is put on manual before a real payment,
        // but only once every other check has passed (see just before the payments
        // insert below): a refused request must not change a teacher's account.
        if (!isPreflight && account.settings?.payouts?.schedule?.interval !== "manual") healManualFor = payout.stripe_account_id;
      }

      // Preflight stops here: everything above holds whether or not the
      // lesson is confirmed yet. The checks below need the confirmed lesson.
      if (isPreflight) {
        // Already paid (in another tab or on another device): say so, so the
        // app accepts the lesson without opening a second payment (2026-12-25).
        if (typeof sessionId === "string" && UUID_RE.test(sessionId)) {
          const { data: paidCheck } = await adminClient
            .from("lesson_sessions")
            .select("paid")
            .eq("id", sessionId)
            .eq("teacher_id", teacherId)
            .eq("learner_id", user.id)
            .maybeSingle();
          if (paidCheck?.paid) {
            return new Response(JSON.stringify({ error: "already_paid" }), { status: 409, headers: { ...CORS, "Content-Type": "application/json" } });
          }
        }
        if (!locked) {
          return new Response(JSON.stringify({ ok: true }), { headers: { ...CORS, "Content-Type": "application/json" } });
        }
        // Locked flow: tell the app when payment opens (null = open now, or
        // unknown). Never a refusal: a far-ahead lesson can still be approved.
        let paymentOpensAt: string | null = null;
        if (typeof sessionId === "string" && UUID_RE.test(sessionId)) {
          const { data: preSession } = await adminClient
            .from("lesson_sessions")
            .select("session_date, session_time")
            .eq("id", sessionId)
            .eq("teacher_id", teacherId)
            .eq("learner_id", user.id)
            .maybeSingle();
          if (preSession) {
            const preStartMs = parisWallClockToUtc(preSession.session_date, preSession.session_time).getTime();
            const opensMs = preStartMs - flow.windowDays * 24 * 60 * 60 * 1000;
            if (Number.isFinite(opensMs) && opensMs > Date.now()) paymentOpensAt = new Date(opensMs).toISOString();
          }
        }
        return new Response(JSON.stringify({ ok: true, payment_opens_at: paymentOpensAt }), { headers: { ...CORS, "Content-Type": "application/json" } });
      }

      // A lesson charge is always tied to one lesson_sessions row — an
      // untracked charge has nothing for the webhook to flip paid=true on and
      // nothing for cancel-session / report-no-show to refund against. The
      // session must be a real uuid, belong to this teacher/learner pair, be
      // confirmed by both sides, and not already be paid.
      if (typeof sessionId !== "string" || !UUID_RE.test(sessionId)) {
        return new Response(JSON.stringify({ error: "invalid_session" }), { status: 400, headers: { ...CORS, "Content-Type": "application/json" } });
      }
      const { data: lessonSession, error: lessonSessionError } = await adminClient
        .from("lesson_sessions")
        .select("id, paid, status, session_date, session_time, payment_due_at")
        .eq("id", sessionId)
        .eq("teacher_id", teacherId)
        .eq("learner_id", user.id)
        .maybeSingle();
      if (lessonSessionError || !lessonSession) {
        return new Response(JSON.stringify({ error: "invalid_session" }), { status: 400, headers: { ...CORS, "Content-Type": "application/json" } });
      }
      if (lessonSession.paid) {
        return new Response(JSON.stringify({ error: "already_paid" }), { status: 400, headers: { ...CORS, "Content-Type": "application/json" } });
      }
      // A session the unpaid-lesson job cancelled (or any cancelled one), or
      // one past its payment deadline, can't be paid anymore.
      if (lessonSession.status === "cancelled"
          || (lessonSession.payment_due_at && Date.now() > Date.parse(lessonSession.payment_due_at))) {
        return new Response(JSON.stringify({ error: "payment_deadline_passed", code: "payment_deadline_passed" }), { status: 409, headers: { ...CORS, "Content-Type": "application/json" } });
      }
      if (lessonSession.status !== "confirmed") {
        return new Response(JSON.stringify({ error: "invalid_session" }), { status: 400, headers: { ...CORS, "Content-Type": "application/json" } });
      }

      // A session in the past, or about to start, can't be bought (a learner
      // could otherwise pay for a slot that has already gone). An unreadable
      // time fails closed as well (!(x >= y) is true for NaN).
      const startMs = parisWallClockToUtc(lessonSession.session_date, lessonSession.session_time).getTime();
      sessionStartMs = startMs;
      sessionDueMs = lessonSession.payment_due_at ? Date.parse(lessonSession.payment_due_at) : null;
      if (!(startMs - Date.now() >= MIN_LEAD_MS)) {
        return new Response(JSON.stringify({ error: "session_too_soon", code: "session_too_soon" }), { status: 400, headers: { ...CORS, "Content-Type": "application/json" } });
      }

      // Locked flow: the money is held for the teacher on Stripe, which must pay
      // it out within 90 days, so a lesson can be paid only from windowDays
      // before it starts. Refused before any payments row exists. The lesson
      // stays confirmed and unpaid until the window opens (the payment deadline
      // above is unchanged).
      if (locked) {
        const opensMs = startMs - flow.windowDays * 24 * 60 * 60 * 1000;
        if (opensMs > Date.now()) {
          return new Response(JSON.stringify({ error: "payment_not_open", code: "payment_not_open", opens_at: new Date(opensMs).toISOString() }), { status: 409, headers: { ...CORS, "Content-Type": "application/json" } });
        }
      }

      // Country gate on the paying learner. A null country_code (every
      // learner from before countries existed) is unrestricted; a country an
      // admin has set to learner_payment_enabled = false stops the payment.
      // Fails closed: if either lookup errors, or a set country has no row,
      // we can't tell whether this payment is allowed, so it is refused.
      // Checked before any pending row is resumed so a country closed
      // mid-checkout can't be paid through an old Stripe page.
      const { data: learnerProfile, error: learnerProfileError } = await adminClient
        .from("profiles")
        .select("country_code")
        .eq("id", user.id)
        .maybeSingle();
      if (learnerProfileError) {
        console.error("stripe-checkout country lookup failed", learnerProfileError.message);
        return new Response(JSON.stringify({ error: "country_check_failed", code: "country_check_failed" }), { status: 503, headers: { ...CORS, "Content-Type": "application/json" } });
      }
      if (learnerProfile?.country_code) {
        const { data: learnerCountry, error: learnerCountryError } = await adminClient
          .from("countries")
          .select("learner_payment_enabled")
          .eq("iso2", learnerProfile.country_code)
          .maybeSingle();
        if (learnerCountryError || !learnerCountry) {
          console.error("stripe-checkout country check failed", learnerCountryError?.message ?? "no countries row");
          return new Response(JSON.stringify({ error: "country_check_failed", code: "country_check_failed" }), { status: 503, headers: { ...CORS, "Content-Type": "application/json" } });
        }
        if (learnerCountry.learner_payment_enabled !== true) {
          return new Response(JSON.stringify({ error: "country_payment_restricted", code: "country_payment_restricted" }), { status: 403, headers: { ...CORS, "Content-Type": "application/json" } });
        }
      }

      // One live checkout per session: a second click on "Pay" resumes the
      // open Stripe page instead of creating another payments row.
      const { data: pendingRows } = await adminClient
        .from("payments")
        .select("id, status, checkout_session_id, created_at")
        .eq("lesson_session_id", sessionId)
        .eq("kind", "lesson")
        // 'failed' too: one failed card attempt doesn't close the Stripe
        // page (the customer can retry there), so its row may still be live.
        .in("status", ["pending", "failed"]);
      for (const row of pendingRows ?? []) {
        if (row.checkout_session_id) {
          let existingCheckout: Stripe.Checkout.Session | null = null;
          try {
            existingCheckout = await stripe.checkout.sessions.retrieve(row.checkout_session_id);
          } catch (retrieveErr) {
            console.error("stripe-checkout retrieve failed for", row.checkout_session_id, retrieveErr?.message);
            // Only "unknown to Stripe" means the row is dead (nothing can be
            // paid through it; fall through to expire it). Any other failure
            // is a hiccup: the page may well be live, so don't expire its row
            // or open a second one.
            if (retrieveErr?.code !== "resource_missing") {
              return new Response(JSON.stringify({ error: "payment_in_progress" }), { status: 409, headers: { ...CORS, "Content-Type": "application/json" } });
            }
          }
          if (existingCheckout?.status === "open") {
            if (existingCheckout.url) {
              return new Response(JSON.stringify({ url: existingCheckout.url }), { headers: { ...CORS, "Content-Type": "application/json" } });
            }
            // Open but no url to hand back: don't expire a live checkout.
            return new Response(JSON.stringify({ error: "payment_in_progress" }), { status: 409, headers: { ...CORS, "Content-Type": "application/json" } });
          }
          if (existingCheckout?.status === "complete" && row.status === "pending") {
            // Paid (or an async method still settling) and the webhook hasn't
            // landed yet. Marking it expired would race the webhook, and a
            // second charge is exactly what this must prevent.
            return new Response(JSON.stringify({ error: "payment_in_progress" }), { status: 409, headers: { ...CORS, "Content-Type": "application/json" } });
          }
        } else if (Date.now() - new Date(row.created_at).getTime() < 2 * 60 * 1000) {
          // Another request is still between inserting the row and creating
          // its Stripe session; leave it alone.
          return new Response(JSON.stringify({ error: "payment_in_progress" }), { status: 409, headers: { ...CORS, "Content-Type": "application/json" } });
        }
        // Expired, or a row whose Stripe session was never created.
        await adminClient
          .from("payments")
          .update({ status: "expired", updated_at: new Date().toISOString() })
          .eq("id", row.id)
          .in("status", ["pending", "failed"]);
      }

      // The fee the learner agrees to is the teacher's rule AT BOOKING; it is
      // stored on the payment row and cancel-session uses that, not the rule
      // as it stands at cancellation time. No rules row = the default, 50.
      const { data: feeRule, error: feeRuleError } = await adminClient
        .from("teacher_rules")
        .select("late_fee_pct")
        .eq("profile_id", teacherId)
        .maybeSingle();
      if (feeRuleError) {
        console.error("stripe-checkout late fee lookup failed");
        return new Response(JSON.stringify({ error: "server_error" }), { status: 500, headers: { ...CORS, "Content-Type": "application/json" } });
      }
      lateFeePct = feeRule?.late_fee_pct ?? 50;

      grossCents = Math.round(price * 100);
      const rate = await commissionRateFor(adminClient, teacherId, "lesson");
      commissionCents = Math.round(grossCents * rate);
      teacherProfileId = teacherId;
      teacherAccountId = payout.stripe_account_id;
      productName = `Lesson with ${teacher.name}`;

      sessionParams.line_items = [{
        price_data: { currency, product_data: { name: productName }, unit_amount: grossCents },
        quantity: 1,
      }];
      // Separate charges and transfers (Stage 5): a plain charge on Artium's
      // own account, no transfer_data and no application fee. The teacher's
      // share (teacher_amount_cents, stored below) is transferred by
      // release-transfers 48 hours + 10 minutes after the lesson starts; the transfer_group
      // ties the later transfer to this charge.
      sessionParams.payment_intent_data = {
        transfer_group: `lesson_${sessionId}`,
      };
      if (locked) {
        // Locked flow: a destination charge. Stripe moves the teacher's share
        // (amount minus Artium's fee) to the teacher's account as soon as the
        // charge settles, and the account's manual payouts keep it there until
        // Artium releases it. No on_behalf_of: Artium stays the merchant and
        // the statement name. application_fee_amount is the same commission as
        // the separate flow (omitted when 0: nothing to take).
        sessionParams.payment_intent_data = {
          ...sessionParams.payment_intent_data,
          transfer_data: { destination: payout.stripe_account_id },
          ...(commissionCents > 0 ? { application_fee_amount: commissionCents } : {}),
        };
      }
    } else {
      // One paid promotion per account. The UI hides the button once paid,
      // but the ledger is the enforcement: a crafted request gets refused too.
      const { data: alreadyPaid } = await adminClient
        .from("payments")
        .select("id")
        .eq("payer_user_id", user.id)
        .eq("kind", "promotion")
        .eq("status", "paid")
        .limit(1);
      if (alreadyPaid && alreadyPaid.length) {
        return new Response(JSON.stringify({ error: "already_paid" }), { status: 409, headers: { ...CORS, "Content-Type": "application/json" } });
      }
      grossCents = await promoTotalCents(adminClient);
      const rate = await commissionRateFor(adminClient, null, "promotion");
      commissionCents = Math.round(grossCents * rate);
      productName = "aclassicaltone promotion";

      sessionParams.line_items = [{
        price_data: { currency, product_data: { name: productName }, unit_amount: grossCents },
        quantity: 1,
      }];
      // Promotion is a pure platform charge — no transfer_data, the whole
      // amount belongs to Artium. commissionCents equals grossCents unless a
      // (currently empty) "promotion" category override says otherwise.
    }

    const teacherAmountCents = grossCents - commissionCents;

    // Locked flow: the teacher's account goes to manual payouts now, after the
    // session, window and country checks, just before the payment row exists. If
    // Stripe refuses, the payment is refused. Their recent separate-flow transfers
    // get paid out by release-transfers (see markOldFlowPayoutsOwed).
    if (healManualFor) {
      try {
        await stripe.accounts.update(healManualFor, { settings: { payouts: { schedule: { interval: "manual" } } } });
        await markOldFlowPayoutsOwed(adminClient, healManualFor);
      } catch (schedErr) {
        console.error("stripe-checkout could not set manual payouts", schedErr?.code ?? "error");
        return new Response(JSON.stringify({ error: "teacher_not_ready" }), { status: 400, headers: { ...CORS, "Content-Type": "application/json" } });
      }
    }

    const { data: payment, error: paymentError } = await adminClient
      .from("payments")
      .insert({
        payer_user_id: user.id,
        teacher_profile_id: teacherProfileId,
        // Set only on the new flow; release-transfers pays this account. Null
        // marks a destination charge (old flow) or a promotion.
        teacher_account_id: teacherAccountId,
        // Locked flow only; separate-flow rows keep the column's default
        // ('separate'), so that insert is unchanged.
        ...(kind === "lesson" && locked ? { charge_flow: "locked" } : {}),
        kind,
        currency,
        gross_amount_cents: grossCents,
        commission_cents: commissionCents,
        teacher_amount_cents: teacherAmountCents,
        lesson_session_id: kind === "lesson" ? sessionId : null,
        late_fee_pct: kind === "lesson" ? lateFeePct : null,
        status: "pending",
      })
      .select()
      .single();
    if (paymentError?.code === "23505") {
      // The partial unique index on pending payments: a concurrent click won.
      return new Response(JSON.stringify({ error: "payment_in_progress" }), { status: 409, headers: { ...CORS, "Content-Type": "application/json" } });
    }
    if (paymentError || !payment) {
      console.error("stripe-checkout payment insert failed", paymentError?.message);
      return new Response(JSON.stringify({ error: "server_error" }), { status: 500, headers: { ...CORS, "Content-Type": "application/json" } });
    }

    sessionParams.metadata = { payment_id: payment.id, kind, teacherId: teacherId || "" };
    // So payment_intent.payment_failed (which carries no checkout session id)
    // can find this row before checkout.session.completed has ever run.
    sessionParams.payment_intent_data = {
      ...sessionParams.payment_intent_data,
      metadata: kind === "lesson" ? { payment_id: payment.id, session_id: sessionId } : { payment_id: payment.id },
    };
    // Stripe's minimum is 30 minutes after creation; 31 leaves room for the
    // time between computing this and Stripe receiving the request.
    // Where Stripe's 30-minute minimum allows, the page expires before the
    // lesson starts: max(now + 30 min 20 s, min(now + 31 min, start - 1 min)); the 20 s keeps it
    // above Stripe's minimum whatever the request latency.
    const nowMs = Date.now();
    let expiresMs = sessionStartMs === null
      ? nowMs + 31 * 60 * 1000
      : Math.max(nowMs + 30 * 60 * 1000 + 20 * 1000, Math.min(nowMs + 31 * 60 * 1000, sessionStartMs - 60 * 1000));
    // The page also shouldn't outlive the payment deadline, but Stripe's
    // minimum wins: with the deadline closer than 30 min the page lives its
    // minimum, and cancel_unpaid_sessions skips the session while this
    // payment is pending, so the learner can finish.
    if (sessionDueMs !== null && Number.isFinite(sessionDueMs)) {
      expiresMs = Math.max(nowMs + 30 * 60 * 1000 + 20 * 1000, Math.min(expiresMs, sessionDueMs));
    }
    sessionParams.expires_at = Math.floor(expiresMs / 1000);

    let session: Stripe.Checkout.Session;
    try {
      session = await stripe.checkout.sessions.create(sessionParams);
    } catch (createErr) {
      // Don't leave a pending row with no Stripe session behind: it would
      // hold the one-pending-per-session slot.
      await adminClient
        .from("payments")
        .update({ status: "expired", updated_at: new Date().toISOString() })
        .eq("id", payment.id);
      throw createErr;
    }

    const { error: linkError } = await adminClient
      .from("payments")
      .update({ checkout_session_id: session.id, updated_at: new Date().toISOString() })
      .eq("id", payment.id);
    if (linkError) console.error("stripe-checkout could not store checkout_session_id for payment", payment.id, linkError.message);

    return new Response(JSON.stringify({ url: session.url }), {
      headers: { ...CORS, "Content-Type": "application/json" },
    });
  } catch (err) {
    console.error("stripe-checkout failed", err?.message);
    return new Response(JSON.stringify({ error: "server_error" }), {
      status: 500,
      headers: { ...CORS, "Content-Type": "application/json" },
    });
  }
});
