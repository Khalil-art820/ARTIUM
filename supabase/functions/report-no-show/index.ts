// A learner reports that the teacher didn't show up. NOTHING IS REFUNDED HERE
// (owner decision 2026-11-30: no-show claims are investigated first).
//
// POST { sessionId } with the learner's JWT. Same window as before (the session's
// start to 48 hours after), same eligibility, same abuse cap
// (learner_limits: 3 reports in 90 days by default).
//
// What it does, in ONE database transaction (SQL function open_no_show_claim,
// service role only):
//   * a session_reviews row: kind 'no_show_claim' (stage awaiting_teacher,
//     respond_by = now + 48 h), or, if the teacher had ALREADY marked the learner
//     absent (a learner_absent review exists), kind 'no_show_disputed' (stage
//     awaiting_admin: straight to Artium, no 48 h window);
//   * the session goes to status 'no_show';
//   * a payment whose transfer is not sent yet is held
//     (transfer_status 'held', last_transfer_error 'no_show_claim' /
//     'no_show_disputed'); a transfer already sent is left alone and reversed
//     only if the learner wins;
//   * for a claim, the cancellation_events 'no_show_report' row (the abuse cap
//     counts it). For a disputed one it is added only if an admin says the teacher
//     was right (resolve_session_review), as before.
// The money moves later, in respond-no-show (teacher admits), settle-no-show-claims
// (no reply in 48 h) or admin-payment-action resolve_review, all through
// _shared/noShowSettlement.ts.
//
// Response 200: { status: 'under_review', kind, review_id, respond_by, payout_already_sent }
//   respond_by is an ISO time for a claim and null for a disputed one.
// Errors (JSON { error }): Unauthorized (401), Invalid sessionId (400), Forbidden (403),
// Session not found (404), 'Only a confirmed, paid session can be reported this way.' (400),
// session_confirmed (409), 'This session hasn't started yet.' (400),
// 'This session is too old to report ...' (400), booking_restricted (403),
// 'Payment record not found for this session.' (404), 'This session's payment has already
// been refunded.' (409), 'No payment intent on record for this session.' (400),
// payment_disputed (409, a bank dispute is open on the payment), not_eligible_no_show (409),
// already_reported (409), server_error (500).
import Stripe from "https://esm.sh/stripe@14?target=deno";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { formatLessonDate } from "../_shared/lessonDate.ts";

const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY")!, {
  apiVersion: "2024-06-20",
  httpClient: Stripe.createFetchHttpClient(),
});

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}

// ---------------------------------------------------------------------
// Timezone handling — copied verbatim from cancel-session/index.ts. Same
// reasoning applies here: lesson_sessions stores plain Europe/Paris
// wall-clock values, and a "did the session's start time already pass"
// check needs the same real-instant conversion the refund-tier check does.
// Keep this block identical to cancel-session's if either ever changes.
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

// A learner can report a no-show only in a 48-hour window that opens the
// instant the session was due to start — before that, the lesson simply
// hasn't happened yet; indefinitely after, the report stops being credible.
const NO_SHOW_WINDOW_MS = 48 * 60 * 60 * 1000;

// Paris wall clock for an instant, e.g. "Mon 4 Jan 2027, 18:30 (Paris time)".
function parisInstantLabel(iso: string): string {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return iso;
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Paris", weekday: "short", day: "numeric", month: "short", year: "numeric",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(d);
  const g = (t: string) => parts.find((x) => x.type === t)?.value ?? "";
  return `${g("weekday")} ${g("day")} ${g("month")} ${g("year")}, ${g("hour")}:${g("minute")} (Paris time)`;
}

// Same Resend setup as notify-decision / send-conservatory-code (RESEND_API_KEY, MAIL_FROM).
// Throws on any failure; the caller logs it and carries on.
async function emailTeacher(teacherId: string, sessionDate: string, sessionTime: string, respondBy: string) {
  const key = Deno.env.get("RESEND_API_KEY");
  const from = Deno.env.get("MAIL_FROM");
  if (!key || !from) throw new Error("mail not configured");
  const adminClient = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const { data: teacherUser, error: userErr } = await adminClient.auth.admin.getUserById(teacherId);
  const to = teacherUser?.user?.email;
  if (userErr || !to) throw new Error("teacher email not found");
  const lesson = formatLessonDate(sessionDate, sessionTime);
  const deadline = parisInstantLabel(respondBy);
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    signal: AbortSignal.timeout(8000),
    body: JSON.stringify({
      from,
      to: [to],
      subject: "A student reported a missed lesson on Artium",
      text: [
        `A student reported that you didn't attend your lesson on ${lesson}.`,
        ``,
        `The payment is on hold. Please reply in Artium (Sessions) by ${deadline}. If you don't reply by then, the student is refunded automatically.`,
        ``,
        `Open Artium: https://art-ium.com`,
      ].join("\n"),
    }),
  });
  if (!res.ok) throw new Error(`resend ${res.status}`);
}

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
    const { sessionId } = await req.json();
    if (typeof sessionId !== "string" || !UUID_RE.test(sessionId)) {
      return json({ error: "Invalid sessionId" }, 400);
    }

    const { data: lessonSession, error: lessonSessionError } = await adminClient
      .from("lesson_sessions")
      .select("id, teacher_id, learner_id, session_date, session_time, status, paid")
      .eq("id", sessionId)
      .maybeSingle();
    if (lessonSessionError || !lessonSession) return json({ error: "Session not found" }, 404);

    // Only the learner who booked it may report a no-show — a teacher
    // reporting their own no-show makes no sense, and isn't what this
    // endpoint is for (a teacher can just cancel via cancel-session, always
    // a full refund anyway).
    if (user.id !== lessonSession.learner_id) return json({ error: "Forbidden" }, 403);

    if (lessonSession.status !== "confirmed" || !lessonSession.paid) {
      return json({ error: "Only a confirmed, paid session can be reported this way." }, 400);
    }

    // The learner themself confirmed "The session took place" (session_confirmations):
    // they can't then claim it didn't. Checked before any review insert or money movement.
    const { data: confirmation, error: confirmationError } = await adminClient
      .from("session_confirmations")
      .select("learner_confirmed_at")
      .eq("session_id", sessionId)
      .maybeSingle();
    if (confirmationError) throw new Error("confirmation lookup failed");
    if (confirmation?.learner_confirmed_at) return json({ error: "session_confirmed" }, 409);

    const sessionInstantUtc = parisWallClockToUtc(lessonSession.session_date, lessonSession.session_time);
    const msSinceStart = Date.now() - sessionInstantUtc.getTime();
    // NaN (malformed time) would slip past both window checks below.
    if (!Number.isFinite(msSinceStart)) {
      console.error("report-no-show: unreadable session time for session", sessionId);
      return json({ error: "server_error", message: "Something went wrong. Please try again." }, 500);
    }
    if (msSinceStart < 0) {
      return json({ error: "This session hasn't started yet." }, 400);
    }
    if (msSinceStart > NO_SHOW_WINDOW_MS) {
      return json({ error: "This session is too old to report — no-shows must be reported within 48 hours of the lesson start." }, 400);
    }

    // Abuse cap: learner_limits.no_show_reports_max reports in
    // no_show_reports_days (default 3 in 90) and further reports are refused
    // (the booking guard in stripe-checkout no longer counts them).
    const limits = await learnerLimits(adminClient);
    const reportsSinceIso = new Date(Date.now() - limits.no_show_reports_days * 24 * 60 * 60 * 1000).toISOString();
    // Only reports NOT found justified count: a report whose claim closed learner_right
    // (admin decision, teacher admitted, teacher silent) is excluded; pending ones count.
    const { data: recentReports, error: recentReportsError } = await adminClient.rpc("count_unjustified_no_show_reports", {
      p_learner: user.id, p_since: reportsSinceIso,
    });
    if (recentReportsError) {
      console.error("report-no-show cap check failed", recentReportsError.message);
      return json({ error: "server_error", message: "Something went wrong. Please try again." }, 500);
    }
    if ((recentReports ?? 0) >= limits.no_show_reports_max) return json({ error: "booking_restricted" }, 403);

    const { data: payment, error: paymentError } = await adminClient
      .from("payments")
      .select("id, status, payment_intent_id, gross_amount_cents, refunded_cents, teacher_account_id, transfer_status")
      .eq("lesson_session_id", sessionId)
      .eq("kind", "lesson")
      // Only the live charge: a stale pending/expired/failed checkout row
      // for the same session must not shadow (or break) the paid one.
      .in("status", ["paid", "partially_refunded", "disputed"])
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (paymentError || !payment) return json({ error: "Payment record not found for this session." }, 404);
    // A bank dispute is open on the charge: nothing may move until it closes.
    if (payment.status === "disputed") return json({ error: "payment_disputed", code: "payment_disputed" }, 409);
    if (payment.status !== "paid") {
      return json({ error: "This session's payment has already been refunded." }, 409);
    }
    if (!payment.payment_intent_id) {
      return json({ error: "No payment intent on record for this session." }, 400);
    }

    // A lesson paid for at or after its start time can't have been "missed"
    // by the teacher: that is the learner booking a past slot, paying, and
    // claiming a refund. Payment time is the Stripe charge's creation time
    // — payments.updated_at is also touched later by the fee backfill, and
    // created_at is when the checkout was opened, so neither is reliable.
    const intent = await stripe.paymentIntents.retrieve(payment.payment_intent_id, { expand: ["latest_charge"] });
    const charge = intent.latest_charge as Stripe.Charge | null;
    const paidAtMs = (charge?.created ?? intent.created) * 1000;
    if (paidAtMs >= sessionInstantUtc.getTime()) return json({ error: "not_eligible_no_show" }, 409);

    // One transaction: lock the session, create the review, hold the payment,
    // move the session to no_show, record the abuse-cap event.
    const { data: opened, error: openError } = await adminClient.rpc("open_no_show_claim", {
      p_session: sessionId,
      p_learner: user.id,
    });
    if (openError) {
      const msg = openError.message ?? "";
      if (msg.includes("already_reported")) return json({ error: "already_reported" }, 409);
      if (msg.includes("session_confirmed")) return json({ error: "session_confirmed" }, 409);
      if (msg.includes("wrong_state")) return json({ error: "Only a confirmed, paid session can be reported this way." }, 400);
      if (msg.includes("payment_not_found")) return json({ error: "Payment record not found for this session." }, 404);
      if (msg.includes("not_allowed")) return json({ error: "Forbidden" }, 403);
      throw new Error("claim open failed");
    }
    const claim = opened as { review_id: string; kind: string; respond_by: string | null; payout_already_sent: boolean };

    // Tell the teacher (best effort: the claim is already saved). The teacher may
    // have deleted their account since (lesson_sessions.teacher_id is then null).
    if (lessonSession.teacher_id) {
      const body = claim.kind === "no_show_claim"
        ? `The learner reported that the ${formatLessonDate(lessonSession.session_date, lessonSession.session_time)} session didn't take place. The payment is on hold. You have 48 hours to reply in your Sessions: either say you didn't make it (the learner is refunded in full) or say you were there and add your side; the Artium team then decides. If you don't reply, the learner is refunded automatically.`
        : `The learner reported that the ${formatLessonDate(lessonSession.session_date, lessonSession.session_time)} session didn't take place, but you said the learner didn't come. The payment is on hold while the Artium team reviews it; you don't need to do anything.`;
      const { error: dmError } = await adminClient.from("direct_messages").insert({
        sender_id: user.id,
        recipient_id: lessonSession.teacher_id,
        body,
      });
      if (dmError) console.error("report-no-show: teacher notice not sent for session", sessionId, dmError.message);

      // Also by email (best effort, never fails the report): a teacher who doesn't open the
      // app would otherwise be refunded against automatically. Only for a claim with a reply
      // deadline; the student's statement is never in the mail.
      if (claim.kind === "no_show_claim" && claim.respond_by) {
        try {
          await emailTeacher(lessonSession.teacher_id, lessonSession.session_date, lessonSession.session_time, claim.respond_by);
        } catch (mailErr) {
          console.error("report-no-show: teacher email failed for session", sessionId, (mailErr as Error)?.message);
        }
      }
    }

    return json({
      status: "under_review",
      kind: claim.kind,
      review_id: claim.review_id,
      respond_by: claim.respond_by,
      payout_already_sent: claim.payout_already_sent,
    });
  } catch (err) {
    // Never hand Stripe / Postgres text to the client.
    console.error("report-no-show failed", err?.message);
    return json({ error: "server_error", message: "Something went wrong. Please try again." }, 500);
  }
});
