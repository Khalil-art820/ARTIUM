// Cancels a lesson (teacher or learner, JWT). POST { sessionId }.
// Errors (JSON { error }): Unauthorized (401), Invalid sessionId (400), Forbidden (403),
// Session not found (404), already_closed (409), 'Payment record not found for this
// session.' (404), payment_disputed (409, a bank dispute is open on the payment: nothing
// is refunded or changed), 'This session's payment has already been refunded.' (409),
// 'No payment intent on record for this session.' (400), teacher_cancel_started (409),
// server_error (500).
import Stripe from "https://esm.sh/stripe@14?target=deno";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { formatLessonDate } from "../_shared/lessonDate.ts";
import { markLockedFullyRefunded } from "../_shared/lockedFlow.ts";

const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY")!, {
  apiVersion: "2024-06-20",
  httpClient: Stripe.createFetchHttpClient(),
});

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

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

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}

// ---------------------------------------------------------------------
// Timezone handling.
//
// lesson_sessions stores session_date ("YYYY-MM-DD") and session_time
// ("HH:MM") as plain wall-clock values with no timezone attached — same as
// every other date math in this codebase (see LessonRoom/TeacherLessonRoom's
// `new Date(s.date + "T" + s.time)`, which lets the *browser's* local
// timezone decide). A server has no "local" timezone to fall back on, and
// this is a conservatory platform whose lessons are, in practice, on Paris
// time, so that's the zone this function commits to explicitly.
//
// Europe/Paris is UTC+1 in winter (CET) and UTC+2 in summer (CEST) — a fixed
// offset would be wrong for roughly half the year. Instead: ask the
// platform's Intl implementation what Europe/Paris's UTC offset is *at the
// instant closest to the wall-clock time in question* (by first treating the
// wall-clock string as if it were UTC, which is at most a couple of hours off
// from the real instant — nowhere near a DST transition boundary in the vast
// majority of cases, and even exactly on one, being off by an hour only
// shifts the cutoff by an hour on the two days a year that happens).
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


// ---------------------------------------------------------------------
// Stage 5 (separate charges and transfers). A payment with teacher_account_id
// set is "new flow": the refund comes out of Artium's own balance, so there
// is no destination transfer to reverse on it (no reverse_transfer, no
// refund_application_fee). If the teacher's share was ALREADY transferred
// (release-transfers, 48 hours + 10 minutes after the lesson's start), take back the
// proportional share with a transfer reversal. If it was not, nothing is
// clawed back: a full refund marks the payment 'not_applicable' (no transfer
// will ever happen; 'reversed' is kept for transfers that were taken back),
// and a partial refund just lowers what release-transfers will pay. A transfer
// being sent at this very moment ('processing') re-checks Stripe's refund
// total itself once it lands, and the charge.refunded webhook backs this up.
// Old-flow payments (no teacher_account_id) keep today's Stripe parameters.
// Keep syncTransferReversal identical to the copy in stripe-webhook.
async function audit(adminClient: ReturnType<typeof createClient>, action: string, entityId: string, changes: Record<string, unknown>) {
  const { error } = await adminClient.rpc("write_audit_log", { p_action: action, p_entity: "payments", p_entity_id: entityId, p_changes: changes });
  if (error) console.error("audit write failed", action, error.message);
}

type TransferRow = { id: string; transfer_id: string | null; teacher_amount_cents: number; gross_amount_cents: number };

async function syncTransferReversal(adminClient: ReturnType<typeof createClient>, p: TransferRow, opts: { refundedCents?: number; full?: boolean }) {
  if (!p.transfer_id) return;
  let target = -1;
  const record = async (paid: number, reversed: number) => {
    const status = reversed >= paid ? "reversed" : reversed > 0 ? "partially_reversed" : "transferred";
    await adminClient.from("payments")
      .update({ transfer_status: status, transfer_reversed_cents: reversed, last_transfer_error: null, reversal_attempts: 0, updated_at: new Date().toISOString() })
      .eq("id", p.id)
      .in("transfer_status", ["transferred", "partially_reversed", "reversed"]);
  };
  try {
    const transfer = await stripe.transfers.retrieve(p.transfer_id);
    const paid = transfer.amount;
    const entitled = opts.full
      ? 0
      : Math.max(0, p.teacher_amount_cents - Math.round(p.teacher_amount_cents * (opts.refundedCents ?? 0) / p.gross_amount_cents));
    target = Math.min(paid, Math.max(0, paid - entitled));
    let reversed = transfer.amount_reversed;
    if (target > reversed) {
      await stripe.transfers.createReversal(
        transfer.id,
        { amount: target - reversed, metadata: { payment_id: p.id } },
        { idempotencyKey: `reversal-${p.id}-${target}` },
      );
      reversed = target;
    }
    await record(paid, reversed);
  } catch (err) {
    // An idempotency / in-progress error can mean the reversal actually
    // happened (a parallel call): only flag a failure if Stripe still shows
    // less reversed than the target.
    try {
      const again = await stripe.transfers.retrieve(p.transfer_id);
      if (target >= 0 && again.amount_reversed >= target) {
        await record(again.amount, again.amount_reversed);
        return;
      }
    } catch { /* fall through to the failure path */ }
    // The refund / dispute already happened: don't fail the request over this.
    // release-transfers retries rows flagged 'reversal_failed'.
    console.error("transfer reversal failed for payment", p.id, (err as Error)?.message);
    await adminClient.from("payments").update({ last_transfer_error: "reversal_failed", updated_at: new Date().toISOString() }).eq("id", p.id);
    await audit.bind(null, adminClient)("payment.reversal_failed", p.id, { code: "reversal_failed" });
  }
}

// After a refund of `refundedTotalCents` (cumulative) on a new-flow payment.
async function settleTransferAfterRefund(adminClient: ReturnType<typeof createClient>, paymentId: string, grossCents: number, refundedTotalCents: number) {
  const { data: fresh } = await adminClient
    .from("payments")
    .select("id, transfer_status, transfer_id, teacher_amount_cents, gross_amount_cents")
    .eq("id", paymentId)
    .maybeSingle();
  if (!fresh) return;
  if (["none", "scheduled", "held", "failed"].includes(fresh.transfer_status)) {
    if (refundedTotalCents >= grossCents) {
      await adminClient.from("payments")
        .update({ transfer_status: "not_applicable", updated_at: new Date().toISOString() })
        .eq("id", paymentId).in("transfer_status", ["none", "scheduled", "held", "failed"]);
    }
  } else if (["transferred", "partially_reversed"].includes(fresh.transfer_status)) {
    await syncTransferReversal(adminClient, fresh, { refundedCents: refundedTotalCents });
  }
}

// Closes the Stripe Checkout pages still open for a cancelled unpaid lesson, so
// the learner can't pay on a page they left open. Best effort: the webhook
// still refunds a payment that lands anyway, so a failure here is only logged.
async function expireOpenCheckouts(adminClient: ReturnType<typeof createClient>, sessionId: string) {
  try {
    const { data: rows } = await adminClient
      .from("payments")
      .select("id, checkout_session_id")
      .eq("lesson_session_id", sessionId)
      .eq("kind", "lesson")
      .eq("status", "pending")
      .not("checkout_session_id", "is", null);
    for (const row of rows ?? []) {
      try {
        const checkout = await stripe.checkout.sessions.retrieve(row.checkout_session_id);
        if (checkout.status === "open") {
          await stripe.checkout.sessions.expire(row.checkout_session_id);
        } else if (checkout.status === "complete") {
          // Paid (or settling): leave the row to the webhook.
          continue;
        }
        // Expired by us or already by Stripe: the row is dead. Guarded so a
        // row the webhook just marked paid is never touched.
        await adminClient
          .from("payments")
          .update({ status: "expired", updated_at: new Date().toISOString() })
          .eq("id", row.id)
          .eq("status", "pending");
      } catch (err) {
        console.error("cancel-session: checkout expiry failed for payment", row.id, (err as Error)?.message);
      }
    }
  } catch (err) {
    console.error("cancel-session: checkout expiry lookup failed for session", sessionId, (err as Error)?.message);
  }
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
      .select("id, teacher_id, learner_id, session_date, session_time, status, paid, details")
      .eq("id", sessionId)
      .maybeSingle();
    if (lessonSessionError || !lessonSession) return json({ error: "Session not found" }, 404);

    const isTeacher = user.id === lessonSession.teacher_id;
    const isLearner = user.id === lessonSession.learner_id;
    if (!isTeacher && !isLearner) return json({ error: "Forbidden" }, 403);

    // A live session: confirmed, or (2026-12-12) one whose time is being
    // changed — a proposal from either side, including on a paid lesson
    // the teacher moved, which nobody could cancel before.
    const LIVE = ["confirmed", "teacher_proposed", "student_proposed"];
    // Who cancelled and when, kept on the session (details) so the other side
    // can be told in their bell and see the card (2026-12-12).
    const cancelDetails = (at: string) => ({
      ...((lessonSession.details as Record<string, unknown> | null) || {}),
      cancelled_by: isTeacher ? "teacher" : "learner",
      cancelled_at: at,
    });
    // A learner's pending suggestion (student_proposed): the time they had booked is
    // details.changed_from. Messages name that time, and a paid lesson gets it written
    // back when cancelled so the payout date is worked from it, not the suggestion.
    const wasFrom = lessonSession.status === "student_proposed"
      ? (lessonSession.details as { changed_from?: { date?: unknown; time?: unknown } } | null)?.changed_from
      : null;
    // A date that only looks right (2027-02-30) is "no original": the round trip must give it back.
    const realDate = (d: unknown) => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d)
      && Number.isFinite(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;
    const original = realDate(wasFrom?.date) && typeof wasFrom?.date === "string"
      && typeof wasFrom?.time === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(wasFrom.time)
      ? { date: wasFrom.date, time: wasFrom.time } : null;
    // "Sat 9 Jan, 18:00": the suggested time, in the short form.
    const suggestedNote = original && isLearner
      ? ` They had suggested moving it to ${formatLessonDate(lessonSession.session_date, lessonSession.session_time).replace(/ \d{4}/, "").replace(" (Paris time)", "")}.`
      : "";
    if (!LIVE.includes(lessonSession.status)) {
      return json({ error: "already_closed", code: "already_closed" }, 409);
    }

    // Unpaid (2026-12-12): no money moved. Marked cancelled rather than deleted
    // (the app used to delete it), so a payment still in flight for it — the
    // learner on the Checkout page while it was cancelled — is refunded by
    // stripe-webhook (payment on a cancelled session) instead of landing on a
    // session that no longer exists. The other party is told in the chat.
    if (!lessonSession.paid) {
      const nowIsoUnpaid = new Date().toISOString();
      const { data: closed } = await adminClient
        .from("lesson_sessions")
        .update({ status: "cancelled", details: cancelDetails(nowIsoUnpaid), updated_at: nowIsoUnpaid })
        .eq("id", sessionId)
        .eq("status", lessonSession.status)
        .eq("paid", false)
        .select("id");
      if (!closed || closed.length === 0) return json({ error: "already_closed", code: "already_closed" }, 409);
      await adminClient.from("direct_messages").insert({
        sender_id: user.id,
        recipient_id: isTeacher ? lessonSession.learner_id : lessonSession.teacher_id,
        body: isTeacher
          ? `This lesson on ${formatLessonDate(lessonSession.session_date, lessonSession.session_time)} was cancelled by your teacher.`
          : `This lesson on ${formatLessonDate(original?.date ?? lessonSession.session_date, original?.time ?? lessonSession.session_time)} was cancelled by your student.${suggestedNote}`,
      });
      await expireOpenCheckouts(adminClient, sessionId);
      return json({ refundedCents: 0, status: "cancelled_unpaid" });
    }

    const { data: payment, error: paymentError } = await adminClient
      .from("payments")
      .select("id, status, payment_intent_id, gross_amount_cents, commission_cents, teacher_amount_cents, refunded_cents, teacher_account_id, late_fee_pct, charge_flow")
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

    // The fee was fixed on the payment when the learner booked
    // (payments.late_fee_pct). Payments made before that column existed have
    // NULL and fall back to the teacher's current rule, as before.
    // cancel_lock_hours and modify_lock_hours still exist as columns but are
    // no longer read here; the ladder's boundaries are platform-fixed (see
    // CANCEL_FULL_H / CANCEL_ZERO_H just below).
    let lateFeePct: number;
    if (payment.late_fee_pct !== null && payment.late_fee_pct !== undefined) {
      lateFeePct = payment.late_fee_pct;
    } else {
      const { data: rules } = await adminClient
        .from("teacher_rules")
        .select("late_fee_pct")
        .eq("profile_id", lessonSession.teacher_id)
        .maybeSingle();
      lateFeePct = rules?.late_fee_pct ?? 50;
    }

    // Platform-fixed three-tier cancellation ladder (mirrors CANCEL_FULL_H /
    // CANCEL_ZERO_H in src/App.jsx — keep the two in sync by hand, there's
    // no shared import between the client and an edge function).
    //   >= CANCEL_FULL_H hours before start → 100% refund
    //   CANCEL_ZERO_H .. CANCEL_FULL_H      → (100 − teacher's late_fee_pct)%
    //   < CANCEL_ZERO_H hours before start  → 0% refund, no Stripe call
    const CANCEL_FULL_H = 24;
    const CANCEL_ZERO_H = 12;

    const grossCents = payment.gross_amount_cents;
    let refundCents: number;
    // "full" | "late" | "zero" | "teacher" | "moved" — teacher's own cancellation is
    // always a full refund and never counts as a late cancellation against
    // the learner (there's no learner fault to log).
    let tier: "full" | "late" | "zero" | "teacher" | "moved";
    let teacherHoursBefore: number | null = null;

    if (isTeacher) {
      // Rule: teacher cancels a paid session → full refund, everything
      // returned, no fee — but (2026-12-12) only before it starts. After the
      // start the lesson either took place or one side missed it, which the
      // no-show reports handle; a cancel then would refund the learner from
      // Artium's balance after the teacher may already have been paid out.
      const startUtc = parisWallClockToUtc(lessonSession.session_date, lessonSession.session_time);
      const hoursBefore = (startUtc.getTime() - Date.now()) / (60 * 60 * 1000);
      if (!Number.isFinite(hoursBefore)) {
        console.error("cancel-session: unreadable session time for session", sessionId);
        return json({ error: "server_error", message: "Something went wrong. Please try again." }, 500);
      }
      if (hoursBefore <= 0) {
        return json({ error: "teacher_cancel_started", code: "teacher_cancel_started" }, 409);
      }
      teacherHoursBefore = hoursBefore;
      refundCents = grossCents;
      tier = "teacher";
    } else if (lessonSession.status === "teacher_proposed") {
      // The teacher moved this paid lesson and the learner hasn't accepted
      // the new time: the change is the teacher's, so a full refund.
      refundCents = grossCents;
      tier = "moved";
    } else {
      // Confirmed: the ladder on the lesson's time. The learner's own pending
      // counter-proposal (student_proposed) is priced on the time they had
      // agreed (details.changed_from), so proposing a far-off time can't turn
      // a late cancellation into a free one.
      // An unreadable changed_from counts as missing (see "original" above).
      const ladderDate = original?.date || lessonSession.session_date;
      const ladderTime = original?.time || lessonSession.session_time;
      const sessionInstantUtc = parisWallClockToUtc(ladderDate, ladderTime);
      const hoursUntil = (sessionInstantUtc.getTime() - Date.now()) / (60 * 60 * 1000);
      // A malformed time gives NaN, which would fall through every comparison
      // below into the zero-refund tier. Refuse instead, and say nothing.
      if (!Number.isFinite(hoursUntil)) {
        console.error("cancel-session: unreadable session time for session", sessionId);
        return json({ error: "server_error", message: "Something went wrong. Please try again." }, 500);
      }
      if (hoursUntil >= CANCEL_FULL_H) {
        refundCents = grossCents;
        tier = "full";
      } else if (hoursUntil >= CANCEL_ZERO_H) {
        // Old flow: Stripe itself prorates the teacher/platform split on a
        // partial refund via reverse_transfer + refund_application_fee. New
        // flow: the teacher's share is prorated here (see
        // settleTransferAfterRefund) and by release-transfers.
        refundCents = Math.round(grossCents * (100 - lateFeePct) / 100);
        tier = "late";
      } else {
        refundCents = 0;
        tier = "zero";
      }
    }
    const late = tier === "late" || tier === "zero";

    if (refundCents > 0) {
      // A locked-flow payment is a destination charge too (the teacher's share is
      // already on their account): the refund takes the proportional share and
      // commission back, exactly like the old flow. After a payout the teacher's
      // balance may go negative; that is accepted.
      const refundParams: Stripe.RefundCreateParams = payment.teacher_account_id && payment.charge_flow !== "locked"
        ? { payment_intent: payment.payment_intent_id }
        : { payment_intent: payment.payment_intent_id, reverse_transfer: true, refund_application_fee: true };
      // Omit `amount` entirely for a full refund — passing the full gross
      // amount explicitly is equivalent, but Stripe treats a genuinely
      // absent `amount` as "refund everything remaining", which is the
      // safer of the two if grossCents and the charge ever drifted apart.
      if (refundCents < grossCents) refundParams.amount = refundCents;
      await stripe.refunds.create(refundParams);
    }

    const fullyRefunded = refundCents === grossCents;
    const nowIso = new Date().toISOString();

    // The zero tier moves no money at all — leave the payment row exactly
    // as "paid" rather than writing a no-op "partially_refunded" with
    // refunded_cents unchanged; there's nothing to reconcile.
    if (refundCents > 0) {
      await adminClient
        .from("payments")
        .update({
          refunded_cents: payment.refunded_cents + refundCents,
          status: fullyRefunded ? "refunded" : "partially_refunded",
          updated_at: nowIso,
        })
        .eq("id", payment.id).eq("status", "paid");

      if (payment.charge_flow === "locked") {
        // The refund's reverse_transfer did the clawback; a full refund also closes the unpaid row.
        if (fullyRefunded) await markLockedFullyRefunded(adminClient, payment.id);
      } else if (payment.teacher_account_id) {
        await settleTransferAfterRefund(adminClient, payment.id, grossCents, payment.refunded_cents + refundCents);
      }
    }

    // Logged BEFORE the session becomes cancelled: release-transfers looks for this
    // row the moment it sees a cancelled session, so the two must never be seen
    // in the opposite order.
    if (isLearner && late) {
      // release-transfers pays the kept late fee to the teacher only when it
      // finds this row, so a failed insert must at least be visible.
      const { error: lateInsertError } = await adminClient.from("cancellation_events").insert({
        learner_id: user.id,
        session_id: sessionId,
        kind: "late_cancel",
      });
      if (lateInsertError) console.error("cancel-session: late_cancel event not saved for session", sessionId, lateInsertError.message);
    }

    // A teacher's cancellation less than 24 hours before the start
    // (2026-12-12): recorded for the admins (teacher_cancellation_events). It
    // never affects the refund. A failed insert is logged, never fatal.
    if (isTeacher && teacherHoursBefore !== null && teacherHoursBefore < CANCEL_FULL_H) {
      const { error: tceError } = await adminClient.from("teacher_cancellation_events").insert({
        teacher_id: lessonSession.teacher_id,
        session_id: sessionId,
        hours_before: Math.round(teacherHoursBefore * 10) / 10,
      });
      if (tceError) console.error("cancel-session: teacher late cancel not saved for session", sessionId, tceError.message);
    }

    // paid stays true — it's the historical record of "this session was
    // paid for"; status carries the fact that it's since been cancelled.
    const closeRow = (restoreTime: boolean) => adminClient
      .from("lesson_sessions")
      .update({
        status: "cancelled", details: cancelDetails(nowIso), updated_at: nowIso,
        // A pending suggestion that is cancelled: the lesson goes back to the time it had, so
        // release-transfers (which reads the row's own time) counts the payout from that.
        ...(restoreTime && original && isLearner ? { session_date: original.date, session_time: original.time } : {}),
      })
      .eq("id", sessionId)
      // Only the live row as read above: never overwrite another outcome.
      .eq("status", lessonSession.status);
    const { error: closeError } = await closeRow(true);
    if (closeError) {
      console.error("cancel-session: closing the session failed for", sessionId, closeError.message);
      const { error: retryError } = await closeRow(false);
      if (retryError) console.error("cancel-session: retry without the original time failed for", sessionId, retryError.message);
    }

    // Abuse guard (cancellation_events): every learner-caused late tier —
    // whether a partial or a zero refund — logs one row. stripe-checkout
    // reads this table to temporarily restrict a serial late-canceller's
    // future bookings, together with 'contest_upheld' (a lost no-show claim).
    // 'no_show_report' (report-no-show) is NOT counted here.

    // Hand back this learner's trailing-30-day late-cancel count so the
    // frontend can show a heads-up warning before the count reaches the
    // threshold stripe-checkout actually enforces (see there).
    let lateCancelCount: number | undefined;
    let bookingBlockEvents: number | undefined;
    let bookingBlockDays: number | undefined;
    if (isLearner) {
      // Window and block threshold come from learner_limits (defaults 30 days /
      // 5 events), the same values stripe-checkout enforces.
      const limits = await learnerLimits(adminClient);
      bookingBlockEvents = limits.booking_block_events;
      bookingBlockDays = limits.booking_block_days;
      const thirtyDaysAgoIso = new Date(Date.now() - limits.booking_block_days * 24 * 60 * 60 * 1000).toISOString();
      const { count } = await adminClient
        .from("cancellation_events")
        .select("id", { count: "exact", head: true })
        .eq("learner_id", user.id)
        // Same kinds as stripe-checkout's booking block.
        .in("kind", ["late_cancel", "contest_upheld"])
        .gte("created_at", thirtyDaysAgoIso);
      lateCancelCount = count ?? 0;
    }

    const otherPartyId = isTeacher ? lessonSession.learner_id : lessonSession.teacher_id;
    const refundEuros = (refundCents / 100).toFixed(2);
    const dateLabel = formatLessonDate(isLearner && original ? original.date : lessonSession.session_date, isLearner && original ? original.time : lessonSession.session_time);
    let body: string;
    if (isTeacher) {
      body = `This session on ${dateLabel} was cancelled by your teacher. €${refundEuros} has been refunded to you.`;
    } else if (tier === "full" || tier === "moved") {
      body = `This session on ${dateLabel} was cancelled. €${refundEuros} has been refunded.${suggestedNote}`;
    } else if (tier === "late") {
      body = `This session on ${dateLabel} was cancelled inside the 24h window, so a ${lateFeePct}% late fee was kept. €${refundEuros} has been refunded.${suggestedNote}`;
    } else {
      body = `This session on ${dateLabel} was cancelled late; per policy no refund was due.${suggestedNote}`;
    }
    await adminClient.from("direct_messages").insert({
      sender_id: user.id,
      recipient_id: otherPartyId,
      body,
    });

    return json({
      refundedCents: refundCents,
      status: refundCents === 0 ? "paid" : fullyRefunded ? "refunded" : "partially_refunded",
      lateCancelCount,
      bookingBlockEvents,
      bookingBlockDays,
    });
  } catch (err) {
    // Never hand Stripe / Postgres text to the client.
    console.error("cancel-session failed", err?.message);
    return json({ error: "server_error", message: "Something went wrong. Please try again." }, 500);
  }
});
