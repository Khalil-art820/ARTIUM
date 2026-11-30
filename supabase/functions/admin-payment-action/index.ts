// Admin actions on one payment (Stage 6, Admin > Payments).
//
// POST { payment_id, action, note? } with the admin's user JWT. The JWT is
// verified with the anon client's getUser(), then profiles.is_admin is read
// with the service role; anything else is 403 forbidden. Deploy with JWT
// verification left on (the default):
//   supabase functions deploy admin-payment-action
//
// Actions:
//   release          held / failed -> scheduled, release_at = now, attempts 0,
//                    error cleared. Paid or partially refunded, never disputed.
//                    release-transfers re-checks everything (lesson, refunds,
//                    disputes, the teacher's account) before it pays.
//   refund           Refunds to the learner what is left (gross - refunded)
//                    through Stripe. Transfer status is NOT touched here: the
//                    charge.refunded webhook reverses the teacher's share and
//                    updates the statuses. Not for a fully refunded or
//                    disputed payment. A lesson paid under the old destination-
//                    charge flow (no teacher_account_id) is refunded with
//                    reverse_transfer + refund_application_fee, like
//                    cancel-session and the webhook do; a new-flow lesson or a
//                    promotion gets a plain refund.
//   close_no_payout  held -> not_applicable: the admin decides to neither pay
//                    nor refund (rare, e.g. a fraud review). Needs note (1..200
//                    characters), stored in the audit entry.
//   resolve_review   POST { action: 'resolve_review', review_id, note, outcome? } (no payment_id).
//                    note 1..500 characters. outcome 'teacher_right' | 'learner_right'
//                    is REQUIRED for kinds no_show_claim, no_show_contest and no_show_disputed
//                    (else outcome_required, 400); optional for learner_absent.
//                    Audit 'session_review.resolve' (entity 'session_reviews') is
//                    written first, then the SQL function resolve_session_review does the
//                    bookkeeping in one transaction (claim + resolve the review; on
//                    teacher_right the learner's warning: 'contest_upheld' for a contest
//                    or a claim, 'no_show_report' for a disputed no-show), and the MONEY
//                    then moves automatically through _shared/noShowSettlement.ts for
//                    no_show_claim and no_show_disputed:
//                      learner_right  full refund + the teacher's transfer reversed if it
//                                     was already sent (audited before Stripe is called)
//                      teacher_right  a payout held for the no-show goes back in the queue
//                                     (release-transfers pays it); a payout already sent
//                                     needs nothing
//                    A legacy no_show_contest (the learner was already refunded) and a
//                    learner_absent move no money: a warning / a record only.
//                    A claim still awaiting the teacher's 48 h reply can't be decided
//                    (awaiting_teacher, 409). If the money step fails the decision stays
//                    saved with settlement 'pending' and settle-no-show-claims retries it.
//                    Errors: review_not_found (404), already_resolved (409), awaiting_teacher (409),
//                    note_required, outcome_required (400).
//                    Response: { ok, action, review_id, outcome, settlement, money } with
//                    settlement 'none' (no money step) | 'done' | 'pending' (retried by the
//                    cron) | 'needs_admin' (use Refund / Release in Admin > Payments) and
//                    money one of 'refunded' | 'already_refunded' | 'requeued' |
//                    'nothing_to_release' | 'held_for_other_reason' | 'nothing' |
//                    a reason code (needs_admin) | null.
//
// Response: 200 { ok: true, action, payment_id } (refund adds amount_cents).
// Errors: { error: <code> } with codes forbidden (403), not_found (404),
// invalid_action, not_releasable, not_refundable, not_closable, note_required (400 / 409),
// review_not_found (404), already_resolved (409) for resolve_review,
// server_error (500). Never Stripe's own text.
//
// Audit (entity 'payments', entity id = payment id, changes.by = the admin's
// user id; the actor column is empty: this function acts as the service role).
// The audit comes BEFORE money or status moves, and a failed write aborts with
// server_error: refund writes 'payment.admin_refund_requested' before Stripe is
// called, then 'payment.admin_refund' (best effort); release and close write
// 'payment.admin_<action>' first, and if the conditional update then matches
// nothing, 'payment.admin_action_noop' follows.
import Stripe from "https://esm.sh/stripe@14?target=deno";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { settleReview } from "../_shared/noShowSettlement.ts";

const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY")!, {
  apiVersion: "2024-06-20",
  httpClient: Stripe.createFetchHttpClient(),
});

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACTIONS = ["release", "refund", "close_no_payout", "resolve_review"];
const SETTLED = ["paid", "partially_refunded"];

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405, headers: CORS });

  const authHeader = req.headers.get("Authorization");
  if (!authHeader) return json({ error: "forbidden" }, 403);

  const anonClient = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_ANON_KEY")!,
    { global: { headers: { Authorization: authHeader } } },
  );
  const { data: { user }, error: userError } = await anonClient.auth.getUser();
  if (userError || !user) return json({ error: "forbidden" }, 403);

  const adminClient = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  );

  try {
    const { data: caller, error: callerError } = await adminClient
      .from("profiles").select("is_admin").eq("id", user.id).maybeSingle();
    if (callerError) throw new Error("caller read failed");
    if (caller?.is_admin !== true) return json({ error: "forbidden" }, 403);

    let body: any;
    try {
      body = await req.json();
    } catch {
      return json({ error: "invalid_action" }, 400);
    }
    const action = body?.action;
    const paymentId = body?.payment_id;
    if (typeof action !== "string" || !ACTIONS.includes(action)) return json({ error: "invalid_action" }, 400);

    if (action === "resolve_review") {
      const reviewId = body?.review_id;
      if (typeof reviewId !== "string" || !UUID_RE.test(reviewId)) return json({ error: "review_not_found" }, 404);
      const reviewNote = typeof body.note === "string" ? body.note.trim() : "";
      if (reviewNote.length < 1 || reviewNote.length > 500) return json({ error: "note_required" }, 400);
      const outcome = body.outcome === "teacher_right" || body.outcome === "learner_right" ? body.outcome : null;
      const { data: review, error: reviewReadError } = await adminClient
        .from("session_reviews").select("id, kind, status, stage, lesson_session_id").eq("id", reviewId).maybeSingle();
      if (reviewReadError) throw new Error("review read failed");
      if (!review) return json({ error: "review_not_found" }, 404);
      if (review.status !== "open") return json({ error: "already_resolved" }, 409);
      // The teacher's 48 hours come first (respond-no-show / the cron end them).
      if (review.stage === "awaiting_teacher") return json({ error: "awaiting_teacher" }, 409);
      // A contest or a disputed no-show is decided one way or the other.
      if (["no_show_claim", "no_show_contest", "no_show_disputed"].includes(review.kind) && !outcome) {
        return json({ error: "outcome_required" }, 400);
      }
      const { error: reviewAuditError } = await adminClient.rpc("write_audit_log", {
        p_action: "session_review.resolve",
        p_entity: "session_reviews",
        p_entity_id: review.id,
        p_changes: { by: user.id, kind: review.kind, lesson_session_id: review.lesson_session_id, outcome, note: reviewNote },
      });
      if (reviewAuditError) {
        console.error("admin-payment-action audit failed", "session_review.resolve");
        throw new Error("audit write failed");
      }
      // One transaction in SQL: claim the review, resolve it and, if the teacher
      // was right, add the learner's strike / warning (see resolve_session_review).
      const { error: resolveError } = await adminClient.rpc("resolve_session_review", {
        p_review: review.id, p_outcome: outcome, p_note: reviewNote, p_admin: user.id,
      });
      if (resolveError) {
        const msg = resolveError.message ?? "";
        if (msg.includes("already_resolved")) return json({ error: "already_resolved" }, 409);
        if (msg.includes("review_not_found")) return json({ error: "review_not_found" }, 404);
        if (msg.includes("awaiting_teacher")) return json({ error: "awaiting_teacher" }, 409);
        if (msg.includes("outcome_required")) return json({ error: "outcome_required" }, 400);
        if (msg.includes("note_required")) return json({ error: "note_required" }, 400);
        throw new Error("review resolve failed");
      }
      // The decision is saved. Move the money (no-op for kinds without a money step).
      // A failure here is not an error for the admin: settlement stays 'pending' and
      // settle-no-show-claims retries; after 5 tries it shows as 'needs_admin'.
      let settlement = "none";
      let money: string | null = null;
      if (review.kind === "no_show_claim" || review.kind === "no_show_disputed") {
        try {
          const settled = await settleReview(adminClient, stripe, review.id);
          settlement = settled.settlement;
          money = settled.detail ?? null;
        } catch (err) {
          console.error("admin-payment-action settle failed", (err as Error)?.message);
          settlement = "pending";
        }
      }
      return json({ ok: true, action, review_id: review.id, outcome, settlement, money });
    }

    if (typeof paymentId !== "string" || !UUID_RE.test(paymentId)) return json({ error: "not_found" }, 404);

    const { data: p, error: readError } = await adminClient
      .from("payments")
      .select("id, kind, status, transfer_status, gross_amount_cents, refunded_cents, payment_intent_id, teacher_account_id")
      .eq("id", paymentId)
      .maybeSingle();
    if (readError) throw new Error("payment read failed");
    if (!p) return json({ error: "not_found" }, 404);

    // Returns false when the audit row could not be written.
    const audit = async (name: string, changes: Record<string, unknown>) => {
      const { error } = await adminClient.rpc("write_audit_log", {
        p_action: `payment.${name}`,
        p_entity: "payments",
        p_entity_id: p.id,
        p_changes: { by: user.id, ...changes },
      });
      if (error) console.error("admin-payment-action audit failed", name);
      return !error;
    };

    if (action === "release") {
      if (!["held", "failed"].includes(p.transfer_status) || !SETTLED.includes(p.status)) {
        return json({ error: "not_releasable" }, 409);
      }
      if (!await audit("admin_release", { from: p.transfer_status, to: "scheduled" })) throw new Error("audit write failed");
      // Conditional update: two clicks, or a webhook landing meanwhile, can't
      // re-queue a payment that is no longer held / failed.
      const { data: updated, error } = await adminClient
        .from("payments")
        .update({
          transfer_status: "scheduled",
          release_at: new Date().toISOString(),
          transfer_attempts: 0,
          last_transfer_error: null,
          updated_at: new Date().toISOString(),
        })
        .eq("id", p.id)
        .in("transfer_status", ["held", "failed"])
        .in("status", SETTLED)
        .select("id");
      if (error) throw new Error("release update failed");
      if (!updated || updated.length === 0) {
        await audit("admin_action_noop", { action });
        return json({ error: "not_releasable" }, 409);
      }
      return json({ ok: true, action, payment_id: p.id });
    }

    if (action === "refund") {
      const remaining = p.gross_amount_cents - p.refunded_cents;
      if (!SETTLED.includes(p.status) || remaining <= 0 || !p.payment_intent_id) {
        return json({ error: "not_refundable" }, 409);
      }
      // Audit first: no record, no refund.
      if (!await audit("admin_refund_requested", { amount_cents: remaining })) throw new Error("audit write failed");
      // Old-flow lesson (destination charge): the teacher's transfer and
      // Artium's fee come back with the refund. New flow and promotions: plain.
      const oldFlow = p.kind === "lesson" && !p.teacher_account_id;
      try {
        await stripe.refunds.create(
          {
            payment_intent: p.payment_intent_id,
            amount: remaining,
            ...(oldFlow ? { reverse_transfer: true, refund_application_fee: true } : {}),
            metadata: { payment_id: p.id, source: "admin" },
          },
          // Same click twice (or a retry) never refunds twice: the key moves
          // only when the refunded total does.
          { idempotencyKey: `admin-refund-${p.id}-${p.refunded_cents}` },
        );
      } catch (err) {
        console.error("admin-payment-action refund failed", (err as Stripe.errors.StripeError)?.code ?? "error");
        return json({ error: "server_error" }, 500);
      }
      await audit("admin_refund", { amount_cents: remaining, refunded_before_cents: p.refunded_cents, transfer_status: p.transfer_status, old_flow: oldFlow });
      return json({ ok: true, action, payment_id: p.id, amount_cents: remaining });
    }

    // close_no_payout
    const note = typeof body.note === "string" ? body.note.trim() : "";
    if (note.length < 1 || note.length > 200) return json({ error: "note_required" }, 400);
    // A disputed payment can't be closed: the dispute outcome decides it.
    if (p.transfer_status !== "held" || !SETTLED.includes(p.status)) return json({ error: "not_closable" }, 409);
    if (!await audit("admin_close_no_payout", { from: "held", to: "not_applicable", note })) throw new Error("audit write failed");
    const { data: closed, error: closeError } = await adminClient
      .from("payments")
      .update({ transfer_status: "not_applicable", updated_at: new Date().toISOString() })
      .eq("id", p.id)
      .eq("transfer_status", "held")
      .in("status", SETTLED)
      .select("id");
    if (closeError) throw new Error("close update failed");
    if (!closed || closed.length === 0) {
      await audit("admin_action_noop", { action });
      return json({ error: "not_closable" }, 409);
    }
    return json({ ok: true, action, payment_id: p.id });
  } catch (err) {
    console.error("admin-payment-action failed", (err as Error)?.message);
    return json({ error: "server_error" }, 500);
  }
});
