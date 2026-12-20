// ONE copy of the money side of a no-show decision. Imported by report-no-show
// (nothing moves there any more), respond-no-show (teacher admits),
// settle-no-show-claims (cron: no reply in 48 h, and the retry sweep) and
// admin-payment-action (resolve_review).
//
// A review that needs money to move carries session_reviews.settlement:
//   'pending'      decided (by the teacher, the clock or an admin), money not yet moved
//   'done'         moved (refund + transfer reversal, or the payout re-queued)
//   'needs_admin'  can't be done automatically (payment disputed / missing / 5 failed
//                  tries); an admin uses Refund / Release in Admin > Payments
// settleReview() is idempotent: the refund carries a Stripe idempotency key,
// every payment update is guarded by the status it expects, and a review is
// only ever settled while settlement = 'pending'. Calling it twice, or from the
// cron while an admin click is still running, never refunds twice.
//
// Stage 5 (separate charges and transfers). A payment with teacher_account_id
// set is "new flow": the refund comes out of Artium's own balance, so there
// is no destination transfer to reverse on it (no reverse_transfer, no
// refund_application_fee). If the teacher's share was ALREADY transferred
// (release-transfers, 48 hours + 10 minutes after the lesson's start), take back the
// proportional share with a transfer reversal. If it was not, nothing is
// clawed back: a full refund marks the payment 'not_applicable' (no transfer
// will ever happen; 'reversed' is kept for transfers that were taken back).
// A transfer being sent at this very moment ('processing') re-checks Stripe's
// refund total itself once it lands, and the charge.refunded webhook backs
// this up. Old-flow payments (no teacher_account_id) keep reverse_transfer +
// refund_application_fee.
import type Stripe from "https://esm.sh/stripe@14?target=deno";
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

import { markLockedFullyRefunded } from "./lockedFlow.ts";

type Db = SupabaseClient;

export type SettleResult = { settlement: "done" | "pending" | "needs_admin" | "none"; detail?: string };

const MAX_SETTLE_ATTEMPTS = 5;
// Why a payment can be 'held' because of a no-show: report-no-show holds it
// itself ('no_show_claim' / 'no_show_disputed'); release-transfers holds a
// payment it claimed just before the report ('session_no_show'). Any other hold
// reason (country closed, dispute open, ...) is not ours to lift.
const NO_SHOW_HOLD_REASONS = ["no_show_claim", "no_show_disputed", "session_no_show"];
const SETTLED = ["paid", "partially_refunded"];

// Returns false when the audit row could not be written.
export async function audit(db: Db, action: string, entity: string, entityId: string, changes: Record<string, unknown>): Promise<boolean> {
  const { error } = await db.rpc("write_audit_log", { p_action: action, p_entity: entity, p_entity_id: entityId, p_changes: changes });
  if (error) console.error("audit write failed", action, error.message);
  return !error;
}

type TransferRow = { id: string; transfer_id: string | null; teacher_amount_cents: number; gross_amount_cents: number };

// Keep identical to the copy in stripe-webhook (release-transfers' copy only adds a retry attempt number).
async function syncTransferReversal(db: Db, stripe: Stripe, p: TransferRow, opts: { refundedCents?: number; full?: boolean }) {
  if (!p.transfer_id) return;
  let target = -1;
  const record = async (paid: number, reversed: number) => {
    const status = reversed >= paid ? "reversed" : reversed > 0 ? "partially_reversed" : "transferred";
    await db.from("payments")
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
    // The refund already happened: don't fail the request over this.
    // release-transfers retries rows flagged 'reversal_failed'.
    console.error("transfer reversal failed for payment", p.id, (err as Error)?.message);
    await db.from("payments").update({ last_transfer_error: "reversal_failed", updated_at: new Date().toISOString() }).eq("id", p.id);
    await audit(db, "payment.reversal_failed", "payments", p.id, { code: "reversal_failed" });
  }
}

// After a refund of `refundedTotalCents` (cumulative) on a new-flow payment.
export async function settleTransferAfterRefund(db: Db, stripe: Stripe, paymentId: string, grossCents: number, refundedTotalCents: number) {
  const { data: fresh } = await db
    .from("payments")
    .select("id, transfer_status, transfer_id, teacher_amount_cents, gross_amount_cents")
    .eq("id", paymentId)
    .maybeSingle();
  if (!fresh) return;
  if (["none", "scheduled", "held", "failed"].includes(fresh.transfer_status)) {
    if (refundedTotalCents >= grossCents) {
      await db.from("payments")
        .update({ transfer_status: "not_applicable", updated_at: new Date().toISOString() })
        .eq("id", paymentId).in("transfer_status", ["none", "scheduled", "held", "failed"]);
    }
  } else if (["transferred", "partially_reversed"].includes(fresh.transfer_status)) {
    await syncTransferReversal(db, stripe, fresh, { refundedCents: refundedTotalCents });
  }
}

type PaymentRow = {
  id: string; kind: string; status: string; payment_intent_id: string | null;
  gross_amount_cents: number; refunded_cents: number; teacher_account_id: string | null; transfer_status: string;
  charge_flow?: string;
};

// Refund what is left of the payment, then take back the teacher's share.
// 'skipped' = nothing can be done automatically (reason is an internal code).
async function refundInFull(db: Db, stripe: Stripe, reviewId: string, p: PaymentRow): Promise<{ skipped: false; detail: string } | { skipped: true; reason: string }> {
  const gross = p.gross_amount_cents;
  if (p.status === "refunded") {
    // Already refunded (an admin Refund, the webhook): only make sure the teacher's share is back.
    if (p.charge_flow === "locked") await markLockedFullyRefunded(db, p.id);
    else if (p.teacher_account_id) await settleTransferAfterRefund(db, stripe, p.id, gross, gross);
    return { skipped: false, detail: "already_refunded" };
  }
  if (!SETTLED.includes(p.status)) return { skipped: true, reason: `payment_${p.status}` };
  const remaining = gross - p.refunded_cents;
  if (remaining <= 0) {
    if (p.charge_flow === "locked") await markLockedFullyRefunded(db, p.id);
    else if (p.teacher_account_id) await settleTransferAfterRefund(db, stripe, p.id, gross, gross);
    return { skipped: false, detail: "already_refunded" };
  }
  if (!p.payment_intent_id) return { skipped: true, reason: "no_payment_intent" };

  // Audit first: no record, no refund.
  const ok = await audit(db, "payment.no_show_refund_requested", "payments", p.id, {
    review_id: reviewId, amount_cents: remaining, transfer_status: p.transfer_status,
  });
  if (!ok) throw new Error("audit write failed");

  // Locked-flow payments are destination charges too: reverse the share and the commission.
  const oldFlow = p.kind === "lesson" && (!p.teacher_account_id || p.charge_flow === "locked");
  await stripe.refunds.create(
    {
      payment_intent: p.payment_intent_id,
      amount: remaining,
      ...(oldFlow ? { reverse_transfer: true, refund_application_fee: true } : {}),
      metadata: { payment_id: p.id, review_id: reviewId, source: "no_show" },
    },
    // The same decision replayed (cron retry, double click) never refunds twice:
    // the key moves only when the refunded total does.
    { idempotencyKey: `noshow-refund-${p.id}-${p.refunded_cents}` },
  );

  await db.from("payments")
    .update({ refunded_cents: gross, status: "refunded", updated_at: new Date().toISOString() })
    .eq("id", p.id).in("status", SETTLED);
  if (p.charge_flow === "locked") await markLockedFullyRefunded(db, p.id);
  else if (p.teacher_account_id) await settleTransferAfterRefund(db, stripe, p.id, gross, gross);
  await audit(db, "payment.no_show_refund", "payments", p.id, { review_id: reviewId, amount_cents: remaining, refunded_before_cents: p.refunded_cents });
  return { skipped: false, detail: "refunded" };
}

// The teacher was right: a payout held for this no-show goes back in the queue
// (release-transfers re-checks the lesson, the charge, the country and the
// account before it pays). A payout already sent needs nothing.
async function requeueHeldPayout(db: Db, reviewId: string, p: PaymentRow & { last_transfer_error: string | null }): Promise<string> {
  if (p.transfer_status !== "held") return "nothing_to_release";
  if (!NO_SHOW_HOLD_REASONS.includes(p.last_transfer_error ?? "") || !SETTLED.includes(p.status)) {
    await audit(db, "payment.no_show_release_skipped", "payments", p.id, {
      review_id: reviewId, transfer_status: p.transfer_status, last_transfer_error: p.last_transfer_error, status: p.status,
    });
    return "held_for_other_reason";
  }
  if (!await audit(db, "payment.no_show_release_requested", "payments", p.id, { review_id: reviewId, from: "held", to: "scheduled" })) {
    throw new Error("audit write failed");
  }
  const now = new Date().toISOString();
  await db.from("payments")
    .update({ transfer_status: "scheduled", release_at: now, transfer_attempts: 0, last_transfer_error: null, updated_at: now })
    .eq("id", p.id).eq("transfer_status", "held").in("last_transfer_error", NO_SHOW_HOLD_REASONS).in("status", SETTLED);
  return "requeued";
}

// Moves the money for one decided review, once. Safe to call repeatedly.
export async function settleReview(db: Db, stripe: Stripe, reviewId: string): Promise<SettleResult> {
  const { data: r, error } = await db
    .from("session_reviews")
    .select("id, kind, outcome, settlement, settlement_attempts, lesson_session_id")
    .eq("id", reviewId)
    .maybeSingle();
  if (error || !r) throw new Error("review read failed");
  if (r.settlement !== "pending") return { settlement: (r.settlement ?? "none") as SettleResult["settlement"] };

  const finish = async (state: "done" | "needs_admin", detail: string): Promise<SettleResult> => {
    await db.from("session_reviews").update({ settlement: state }).eq("id", r.id).eq("settlement", "pending");
    return { settlement: state, detail };
  };

  try {
    const { data: payment, error: paymentError } = await db
      .from("payments")
      .select("id, kind, status, payment_intent_id, gross_amount_cents, refunded_cents, teacher_account_id, transfer_status, last_transfer_error, charge_flow")
      .eq("lesson_session_id", r.lesson_session_id)
      .eq("kind", "lesson")
      .in("status", ["paid", "partially_refunded", "refunded", "disputed"])
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (paymentError) throw new Error("payment read failed");
    if (!payment) {
      await audit(db, "session_review.settle_needs_admin", "session_reviews", r.id, { reason: "no_payment" });
      return await finish("needs_admin", "no_payment");
    }

    if (r.outcome === "learner_right") {
      const res = await refundInFull(db, stripe, r.id, payment);
      if (res.skipped) {
        await audit(db, "session_review.settle_needs_admin", "session_reviews", r.id, { reason: res.reason, payment_id: payment.id });
        return await finish("needs_admin", res.reason);
      }
      return await finish("done", res.detail);
    }
    if (r.outcome === "teacher_right") {
      return await finish("done", await requeueHeldPayout(db, r.id, payment));
    }
    return await finish("done", "nothing");
  } catch (err) {
    // Only a BUSINESS failure counts toward the 5 tries (Stripe refused the refund:
    // card / invalid request / permission). Transport trouble (network, Stripe 5xx,
    // rate limit, our own database or audit hiccup) retries on the 10-minute cron
    // indefinitely without counting. Never Stripe's own text.
    const type = (err as { type?: string })?.type;
    const business = type === "StripeCardError" || type === "StripeInvalidRequestError" || type === "StripePermissionError";
    console.error("settleReview failed", r.id, type ?? (err as Error)?.message);
    if (!business) return { settlement: "pending", detail: "retry" };
    const attempts = (r.settlement_attempts ?? 0) + 1;
    const giveUp = attempts >= MAX_SETTLE_ATTEMPTS;
    await db.from("session_reviews")
      .update({ settlement_attempts: attempts, ...(giveUp ? { settlement: "needs_admin" } : {}) })
      .eq("id", r.id).eq("settlement", "pending");
    if (giveUp) await audit(db, "session_review.settle_needs_admin", "session_reviews", r.id, { reason: "too_many_failures" });
    return { settlement: giveUp ? "needs_admin" : "pending", detail: "retry" };
  }
}
