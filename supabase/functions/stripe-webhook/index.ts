// Called directly by Stripe, never by the app, so there is no user JWT to
// verify — this function must be deployed with:
//   supabase functions deploy stripe-webhook --no-verify-jwt
// (or with `verify_jwt = false` for this function in supabase/config.toml,
// depending on which the project uses). Signature verification below is
// what actually authenticates the caller.
import Stripe from "npm:stripe@14.25.0";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { sendStripeAlert } from "../_shared/adminAlert.ts";
import { payoutStatusesFor } from "../_shared/payoutStatus.ts";
import { entitledCents, giveBackShare, isBusinessStripeError, lockedNetCents, lockedTransferIdFor, markLockedFullyRefunded, syncLockedReversed, takeBackShare, TOLERANCE_CENTS, type LockedRow } from "../_shared/lockedFlow.ts";

const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY")!, {
  apiVersion: "2024-06-20",
  httpClient: Stripe.createFetchHttpClient(),
});

const webhookSecret = Deno.env.get("STRIPE_WEBHOOK_SECRET")!;
// Second signing secret, for the "Connected accounts" event destination that
// points at this same URL. Unset = only the platform destination is accepted.
const connectWebhookSecret = Deno.env.get("STRIPE_CONNECT_WEBHOOK_SECRET") || "";

const adminClient = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
);

async function markPayment(sessionOrPaymentId: { sessionId?: string; paymentId?: string }, update: Record<string, unknown>) {
  const query = adminClient.from("payments").update({ ...update, updated_at: new Date().toISOString() });
  if (sessionOrPaymentId.paymentId) {
    return query.eq("id", sessionOrPaymentId.paymentId);
  }
  return query.eq("checkout_session_id", sessionOrPaymentId.sessionId);
}

// Cancels the linked lesson when its money is gone. Only a 'confirmed' row is
// touched (never overwrite cancelled / no_show), and not while another live
// payment still covers the session (e.g. the duplicate-payment refund below
// must not cancel the lesson the first payment legitimately bought).
async function cancelSessionIfUnfunded(lessonSessionId: string | null | undefined) {
  if (!lessonSessionId) return;
  const { data: live } = await adminClient
    .from("payments")
    .select("id")
    .eq("lesson_session_id", lessonSessionId)
    .in("status", ["paid", "partially_refunded", "disputed"])
    .limit(1);
  if (live && live.length) return;
  await adminClient
    .from("lesson_sessions")
    .update({ status: "cancelled", updated_at: new Date().toISOString() })
    .eq("id", lessonSessionId)
    .eq("status", "confirmed");
}


// ---------------------------------------------------------------------
// Stage 5: separate charges and transfers.
//
// A payment is "new flow" when teacher_account_id is set (stripe-checkout sets
// it; destination charges never had it). The platform charge holds the money;
// release-transfers sends the teacher's share 48 hours + 10 minutes after the lesson starts.
// transfer_status: scheduled -> processing -> transferred -> (partially_)reversed.
// Old-flow payments ('not_applicable') keep Stripe's reverse_transfer behaviour.
//
// LOCKED flow (payments.charge_flow = 'locked', see _shared/chargeFlow.ts): the
// charge is a destination charge, so Stripe has ALREADY moved the teacher's
// share to the teacher's account (charge.transfer, stored in transfer_id) and
// release-transfers must never create another transfer for it. scheduleTransfer
// records the charge, that transfer and the release time, runs the same
// completion-time dispute / fraud-warning checks, and leaves the row 'scheduled'
// for the payout-release step in release-transfers. transfer_status 'transferred'
// then means "released as a payout" (payout_status / payout_id say how far it is;
// the payout.* events below keep them current).
//
// What happens to a locked row's money (Stripe holds the teacher's share on the
// teacher's own account, so every step is a REVERSAL of that share, never a new
// charge; _shared/lockedFlow.ts has the arithmetic, always read from Stripe):
//   refund        a refund made with reverse_transfer + refund_application_fee takes
//                 the proportional share back by itself. Here only the EXCESS over the
//                 teacher's entitlement is reversed (a refund made from the Stripe
//                 Dashboard, say), never the same refund twice. A full refund before
//                 the payout closes the row ('not_applicable').
//   dispute open  the teacher's whole current share is reversed to Artium at once and
//                 the row is held ('dispute_open'); after the payout it is reversed too
//                 (the teacher's balance may go negative, accepted) and marked 'reversed'.
//   dispute won   (or any outcome where Artium keeps the money) the share goes back to
//                 the teacher as a new transfer tied to the charge, and the row is queued
//                 for the normal release (release_at = max(original, now)).
//   dispute lost  nothing to give back; the row is closed.
//
// Events can arrive in any order: a fraud warning or dispute may land before
// checkout.session.completed, when no row has the payment intent yet. So
// scheduleTransfer looks for both on the charge: an open dispute marks the row
// 'disputed' + held 'dispute_open', a fraud warning holds it 'early_fraud_warning'.
// charge.dispute.closed (any outcome but lost) re-reads Stripe's refund total, since
// charge.refunded only records refunded_cents (not the status) on a disputed row.

// Lesson start (Paris wall clock) -> UTC. Same conversion as report-no-show /
// cancel-session; keep the three in step.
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
// 48 h complaint window + 10 min so a report filed in its last seconds opens its claim (and holds the payment) first.
const RELEASE_DELAY_MS = (48 * 60 + 10) * 60 * 1000;

async function audit(action: string, entityId: string, changes: Record<string, unknown>) {
  const { error } = await adminClient.rpc("write_audit_log", { p_action: action, p_entity: "payments", p_entity_id: entityId, p_changes: changes });
  if (error) console.error("audit write failed", action, error.message);
}

// A paid lesson payment: store the charge id and schedule the teacher's
// transfer. Idempotent (only acts while transfer_status is 'none'), so it is
// safe on every replay of the paid event.
async function scheduleTransfer(match: { paymentId?: string; sessionId?: string }, paymentIntentId: string | undefined) {
  const { data: p } = await adminClient
    .from("payments")
    .select("id, kind, status, teacher_account_id, transfer_status, lesson_session_id, charge_flow, charge_id, transfer_id, last_transfer_error, currency, teacher_amount_cents, gross_amount_cents, release_at, payout_id, payout_status")
    .match(match.paymentId ? { id: match.paymentId } : { checkout_session_id: match.sessionId })
    .maybeSingle();
  if (!p || p.kind !== "lesson") return;
  if (p.transfer_status !== "none") {
    // A replay for a locked row held 'dispute_open' at completion whose share could not
    // be taken back then (the destination transfer did not exist yet): finish that now.
    if (p.charge_flow === "locked" && p.transfer_status === "held" && p.last_transfer_error === "dispute_open") {
      await lockedOnDisputeOpen(p as unknown as LockedPayment, "at-completion");
    }
    return;
  }
  // A locked row whose dispute opened before it was scheduled is already 'disputed'
  // (its first completion event failed, or the dispute got there first): it still needs
  // its bookkeeping, and the open dispute below holds it.
  if (p.status !== "paid" && p.status !== "partially_refunded" && !(p.charge_flow === "locked" && p.status === "disputed")) return;

  if (!p.teacher_account_id) {
    // Old flow: the teacher was paid by the destination charge itself.
    await adminClient.from("payments").update({ transfer_status: "not_applicable", updated_at: new Date().toISOString() })
      .eq("id", p.id).eq("transfer_status", "none");
    return;
  }
  if (!paymentIntentId) throw new Error("paid lesson without payment intent");

  const intent = await stripe.paymentIntents.retrieve(paymentIntentId, { expand: ["latest_charge"] });
  const charge = typeof intent.latest_charge === "string" || !intent.latest_charge ? null : intent.latest_charge;
  const chargeId = typeof intent.latest_charge === "string" ? intent.latest_charge : intent.latest_charge?.id;
  if (!chargeId) throw new Error("paid lesson without charge");

  // Locked flow: the destination charge's automatic transfer to the teacher. Stripe
  // creates it about 3 seconds AFTER this event, so it is usually not there yet: the
  // row is scheduled without it (transfer_id stays null) and lockedTransferIdFor
  // fills it in the first time anything needs it (release, a refund, a dispute).
  const locked = p.charge_flow === "locked";
  const chargeTransfer = charge?.transfer;
  const lockedTransferId = locked ? (typeof chargeTransfer === "string" ? chargeTransfer : chargeTransfer?.id ?? null) : null;
  const lockedCols = locked && lockedTransferId ? { transfer_id: lockedTransferId } : {};

  // A dispute or fraud warning can arrive before this event (the webhook found
  // no row to mark then), so look for one now. Open dispute wins over a warning.
  let openDispute = false;
  if (charge?.disputed) {
    const disputes = await stripe.disputes.list({ charge: chargeId, limit: 10 });
    openDispute = disputes.data.some((d) => ["needs_response", "under_review", "warning_needs_response", "warning_under_review"].includes(d.status));
  }
  const fraudWarning = openDispute ? null : (await stripe.radar.earlyFraudWarnings.list({ charge: chargeId, limit: 1 })).data[0] ?? null;

  const { data: lesson } = p.lesson_session_id
    ? await adminClient.from("lesson_sessions").select("session_date, session_time").eq("id", p.lesson_session_id).maybeSingle()
    : { data: null };
  if (!lesson) {
    // No start time to count from: an admin must look at it.
    await adminClient.from("payments").update({ charge_id: chargeId, ...lockedCols, transfer_status: "held", updated_at: new Date().toISOString() })
      .eq("id", p.id).eq("transfer_status", "none");
    await audit("payment.transfer_blocked", p.id, { reason: "no_session" });
    return;
  }
  const startMs = parisWallClockToUtc(lesson.session_date, lesson.session_time).getTime();
  if (!Number.isFinite(startMs)) {
    // A malformed time can't be counted from: an admin must look at it.
    await adminClient.from("payments").update({ charge_id: chargeId, ...lockedCols, transfer_status: "held", updated_at: new Date().toISOString() })
      .eq("id", p.id).eq("transfer_status", "none");
    await audit("payment.transfer_blocked", p.id, { reason: "bad_session_time" });
    return;
  }
  const releaseAt = new Date(startMs + RELEASE_DELAY_MS);
  // A release time already in the past is fine: the next cron run pays it.
  // lesson_start_at is the start as it was when paid: a reschedule can only
  // delay the payout, never bring it before this + 48 h 10 min.
  const times = { charge_id: chargeId, ...lockedCols, release_at: releaseAt.toISOString(), lesson_start_at: new Date(startMs).toISOString(), updated_at: new Date().toISOString() };
  if (openDispute) {
    // Same marks charge.dispute.created would have set; dispute.closed resolves them.
    const { data: marked } = await adminClient.from("payments")
      .update({ ...times, status: "disputed", transfer_status: "held", last_transfer_error: "dispute_open" })
      .eq("id", p.id).eq("transfer_status", "none").in("status", locked ? ["paid", "partially_refunded", "disputed"] : ["paid", "partially_refunded"])
      .select("id");
    if (marked?.length) await audit("payment.transfer_blocked", p.id, { reason: "dispute_open", found_at: "payment_completed" });
    if (marked?.length && locked) {
      // Same as a dispute opening later: the teacher's share goes back to Artium.
      // The transfer may not exist yet: wait for it a few seconds (it follows this event
      // by about 3 s). If it still isn't there the row stays held 'dispute_open' and the
      // error makes Stripe replay this event; the catch-up at the top finishes the take-back.
      const ref: LockedRow = { id: p.id, teacher_account_id: p.teacher_account_id, transfer_id: lockedTransferId, lesson_session_id: p.lesson_session_id, charge_id: chargeId };
      for (let i = 0; i < 4 && !ref.transfer_id; i++) {
        ref.transfer_id = await lockedTransferIdFor(stripe, adminClient, ref);
        if (!ref.transfer_id) await new Promise((r) => setTimeout(r, 3000));
      }
      if (!ref.transfer_id) throw new Error("locked payment without destination transfer yet");
      await parkIfRefused(p.id, "share_reversal_failed", async () => {
        const taken = await takeBackShare(stripe, ref, await lockedNetCents(stripe, ref), `lk-dispute-${p.id}-at-completion`);
        if (taken > 0) await audit("payment.dispute_share_taken_back", p.id, { amount_cents: taken, found_at: "payment_completed" });
      });
      await syncLockedReversed(stripe, adminClient, { ...ref, teacher_amount_cents: p.teacher_amount_cents });
    }
    return;
  }
  if (fraudWarning) {
    // Only an admin lifts this hold (Release / Refund / Close without payout).
    const { data: marked } = await adminClient.from("payments")
      .update({ ...times, transfer_status: "held", last_transfer_error: "early_fraud_warning" })
      .eq("id", p.id).eq("transfer_status", "none")
      .select("id");
    if (marked?.length) {
      await audit("payment.early_fraud_warning", p.id, {
        warning_id: fraudWarning.id,
        fraud_type: fraudWarning.fraud_type,
        actionable: fraudWarning.actionable,
        transfer_status: "held",
        was_transfer_status: "none",
        found_at: "payment_completed",
      });
    }
    return;
  }
  await adminClient.from("payments")
    .update({ ...times, transfer_status: "scheduled" })
    .eq("id", p.id).eq("transfer_status", "none");
}

type TransferRow = { id: string; transfer_id: string | null; teacher_amount_cents: number; gross_amount_cents: number };

// Bring the reversal of a payment's transfer to what it should be, from
// Stripe's own figures. `full` takes back everything still with the teacher
// (dispute); otherwise the teacher keeps teacher_amount_cents minus the
// proportional share of what was refunded: round(T * refunded / gross).
// Idempotent: the Stripe key encodes the target total, and the delta is
// measured against transfer.amount_reversed. Never throws: the refund or
// dispute is already real, a failed reversal is logged, flagged 'reversal_failed' and retried by release-transfers.
async function syncTransferReversal(p: TransferRow, opts: { refundedCents?: number; full?: boolean }) {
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
    await audit("payment.reversal_failed", p.id, { code: "reversal_failed" });
  }
}

const NEW_FLOW_COLUMNS = "id, teacher_account_id, transfer_status, transfer_id, teacher_amount_cents, gross_amount_cents, charge_flow, charge_id, lesson_session_id, release_at, currency, last_transfer_error, payout_id, payout_status";

type LockedPayment = LockedRow & {
  currency: string | null; teacher_amount_cents: number; gross_amount_cents: number;
  transfer_status: string; release_at: string | null; last_transfer_error: string | null;
  payout_id: string | null; payout_status: string | null;
};

// Stripe can refuse a reversal (the docs allow one only while the teacher's
// available balance covers it, or the platform has connected-account reserves) or a
// give-back. Retrying the webhook forever helps nobody: park the payment in a state
// Admin can see (held, with a clear reason, and an audit row) and carry on. A
// failure that is NOT a refusal (network, 5xx) is rethrown so Stripe retries.
async function parkIfRefused(paymentId: string, reason: string, fn: () => Promise<void>) {
  try {
    await fn();
  } catch (err) {
    if (!isBusinessStripeError(err)) throw err;
    const code = (err as { code?: string })?.code ?? "refused";
    console.error("locked flow step refused by Stripe", reason, code);
    const now = new Date().toISOString();
    await adminClient.from("payments")
      .update({ transfer_status: "held", last_transfer_error: reason, updated_at: now })
      .eq("id", paymentId).in("transfer_status", ["scheduled", "failed"]);
    // Already held: replace only a hold this step explains better (none, or 'dispute_open'),
    // never another reason (fraud warning, no-show, ...).
    await adminClient.from("payments")
      .update({ last_transfer_error: reason, updated_at: now })
      .eq("id", paymentId).eq("transfer_status", "held").or("last_transfer_error.is.null,last_transfer_error.eq.dispute_open");
    // Already paid out: the status stays 'transferred' (so nothing can ever pay it
    // again) and only the reason is set; admin_payments' attention filter lists it.
    await adminClient.from("payments")
      .update({ last_transfer_error: reason, updated_at: now })
      .eq("id", paymentId).in("transfer_status", ["transferred", "partially_reversed"]);
    await audit("payment.share_move_refused", paymentId, { reason, code });
  }
}

// A locked row with its destination transfer id filled in (see lockedTransferIdFor), or
// an error so the webhook is retried a little later: money is never moved without it.
async function lockedRef(nf: LockedPayment, chargeId?: string): Promise<LockedPayment> {
  const row = { ...nf, charge_id: nf.charge_id ?? chargeId ?? null };
  const id = await lockedTransferIdFor(stripe, adminClient, row);
  if (!id) throw new Error("locked payment without destination transfer yet");
  return { ...row, transfer_id: id };
}

// Locked flow: a refund landed on the charge. The refund itself may already have
// reversed the teacher's share (reverse_transfer); only what is still above the
// teacher's entitlement is reversed here. A full refund closes an unpaid row.
async function lockedAfterRefund(nfIn: LockedPayment, charge: Stripe.Charge, fullyRefunded: boolean) {
  const nf = await lockedRef(nfIn, charge.id);
  const net = await lockedNetCents(stripe, nf, charge);
  const entitled = fullyRefunded ? 0 : entitledCents(nf, charge.amount_refunded);
  if (net - entitled > TOLERANCE_CENTS) {
    // Its own reason (not 'share_reversal_failed'): a won dispute must not re-queue it.
    await parkIfRefused(nf.id, "refund_reversal_failed", async () => {
      const taken = await takeBackShare(stripe, nf, net - entitled, `lk-refund-${nf.id}-${charge.amount_refunded}`);
      await audit("payment.refund_share_taken_back", nf.id, { amount_cents: taken, refunded_cents: charge.amount_refunded });
    });
  }
  await syncLockedReversed(stripe, adminClient, nf);
  if (["none", "scheduled", "held", "failed"].includes(nf.transfer_status)) {
    if (fullyRefunded) await markLockedFullyRefunded(adminClient, nf.id);
  } else if (["transferred", "partially_reversed"].includes(nf.transfer_status)) {
    // Already paid out: the refund came back out of the teacher's balance.
    await adminClient.from("payments")
      .update({ transfer_status: fullyRefunded ? "reversed" : "partially_reversed", updated_at: new Date().toISOString() })
      .eq("id", nf.id).in("transfer_status", ["transferred", "partially_reversed"]);
  }
}

// Locked flow: a dispute opened. Take the teacher's whole current share back to
// Artium at once (the bank has already taken the money from Artium, and a dispute
// can outlast Stripe's 90-day limit). Idempotent per dispute: the amount is read
// from Stripe, so a replay finds nothing left to reverse. 'processing' (a payout
// being made right now) is left to release-transfers, which checks right after.
async function lockedOnDisputeOpen(nfIn: LockedPayment, disputeId: string, paymentIntentId?: string) {
  // A row still 'none' (the dispute landed before the payment was scheduled): scheduling
  // it is what puts it in a consistent state (charge, start, release time) AND holds it
  // 'dispute_open' and takes the share back, because scheduleTransfer finds the open
  // dispute itself. If the payment isn't even confirmed paid yet, nothing happens here
  // and the completion event does the same later.
  if (nfIn.transfer_status === "none") {
    if (paymentIntentId) await scheduleTransfer({ paymentId: nfIn.id }, paymentIntentId);
    return;
  }
  if (!["scheduled", "held", "failed", "transferred", "partially_reversed"].includes(nfIn.transfer_status)) return;
  const nf = await lockedRef(nfIn);
  if (["scheduled", "failed"].includes(nf.transfer_status)) {
    await adminClient.from("payments")
      .update({ transfer_status: "held", last_transfer_error: "dispute_open", updated_at: new Date().toISOString() })
      .eq("id", nf.id).in("transfer_status", ["scheduled", "failed"]);
  } else if (nf.transfer_status === "held" && !nf.last_transfer_error) {
    await adminClient.from("payments")
      .update({ last_transfer_error: "dispute_open", updated_at: new Date().toISOString() })
      .eq("id", nf.id).eq("transfer_status", "held").is("last_transfer_error", null);
  }
  await parkIfRefused(nf.id, "share_reversal_failed", async () => {
    const net = await lockedNetCents(stripe, nf);
    const taken = await takeBackShare(stripe, nf, net, `lk-dispute-${nf.id}-${disputeId}`);
    if (["transferred", "partially_reversed"].includes(nf.transfer_status)) {
      await adminClient.from("payments")
        .update({ transfer_status: "reversed", updated_at: new Date().toISOString() })
        .eq("id", nf.id).in("transfer_status", ["transferred", "partially_reversed"]);
    }
    if (taken > 0) await audit("payment.dispute_share_taken_back", nf.id, { dispute_id: disputeId, amount_cents: taken, was_transfer_status: nf.transfer_status });
  });
  await syncLockedReversed(stripe, adminClient, nf);
}

// Locked flow: Artium keeps the money (dispute won / warning closed / ...): give the
// teacher's entitlement back (a new transfer tied to the charge, only the shortfall),
// and queue the row for the normal release. A hold for another reason stays.
async function lockedAfterDisputeWon(nfIn: LockedPayment, disputeId: string, refundedCents: number, chargeId?: string) {
  // A 'none' row never had its share taken back unless the transfer was already there.
  let nf: LockedPayment;
  try {
    nf = await lockedRef(nfIn, chargeId);
  } catch (err) {
    if (nfIn.transfer_status === "none") return;
    throw err;
  }
  const net = await lockedNetCents(stripe, nf);
  const give = entitledCents(nf, refundedCents) - net;
  if (give > TOLERANCE_CENTS) {
    let gaveBack = false;
    await parkIfRefused(nf.id, "giveback_failed", async () => {
      await giveBackShare(stripe, nf, give, `lk-giveback-${nf.id}-${disputeId}`);
      await audit("payment.dispute_share_given_back", nf.id, { dispute_id: disputeId, amount_cents: give });
      gaveBack = true;
    });
    // Refused: the row is held 'giveback_failed' for Admin (the share has to be sent
    // to the teacher by hand); never re-queue a payout the balance can't fund.
    if (!gaveBack) {
      await adminClient.from("payments")
        .update({ transfer_status: "held", last_transfer_error: "giveback_failed", updated_at: new Date().toISOString() })
        .eq("id", nf.id).eq("transfer_status", "reversed");
      return;
    }
    await syncLockedReversed(stripe, adminClient, nf);
  }
  const now = new Date().toISOString();
  if (nf.transfer_status === "reversed") {
    if (nf.payout_id && ["pending", "in_transit", "paid"].includes(nf.payout_status ?? "")) {
      // The payout had already gone out (or is on its way) when the dispute opened:
      // the bank gets it, the reversal only emptied the teacher's balance, and the
      // give-back above has just restored it. Nothing more to pay: back to
      // 'transferred', never re-queued (that would pay the same money twice).
      const { data: kept } = await adminClient.from("payments")
        .update({ transfer_status: "transferred", last_transfer_error: null, updated_at: now })
        .eq("id", nf.id).eq("transfer_status", "reversed").in("status", ["paid", "partially_refunded"])
        .select("id");
      await audit(kept?.length ? "payment.dispute_won_payout_kept" : "payment.dispute_won_needs_review", nf.id, { dispute_id: disputeId, payout_id: nf.payout_id, payout_status: nf.payout_status });
    } else {
      // No payout went out, or it failed / was cancelled: a fresh payout is due. The
      // old payout id stays on the row (it is part of the next payout's idempotency
      // key, so Stripe never serves the first payout's cached answer).
      const { data: requeued } = await adminClient.from("payments")
        .update({ transfer_status: "scheduled", release_at: now, transfer_attempts: 0, last_transfer_error: null, updated_at: now })
        .eq("id", nf.id).eq("transfer_status", "reversed").in("status", ["paid", "partially_refunded"])
        .select("id");
      if (requeued?.length) await audit("payment.dispute_won_requeued", nf.id, { dispute_id: disputeId });
      else await audit("payment.dispute_won_needs_review", nf.id, { dispute_id: disputeId, transfer_status: "reversed" });
    }
  } else if (["transferred", "partially_reversed"].includes(nf.transfer_status) && nf.last_transfer_error === "share_reversal_failed") {
    // The dispute's reversal had been refused, so the share never left the teacher: nothing to restore.
    await adminClient.from("payments")
      .update({ last_transfer_error: null, updated_at: now })
      .eq("id", nf.id).in("transfer_status", ["transferred", "partially_reversed"]).eq("last_transfer_error", "share_reversal_failed");
  } else if (nf.transfer_status === "held" && (!nf.last_transfer_error || ["dispute_open", "share_reversal_failed"].includes(nf.last_transfer_error))) {
    const keepAt = nf.release_at && new Date(nf.release_at).getTime() > Date.now() ? nf.release_at : now;
    await adminClient.from("payments")
      .update({ transfer_status: "scheduled", release_at: keepAt, last_transfer_error: null, updated_at: now })
      .eq("id", nf.id).eq("transfer_status", "held").in("status", ["paid", "partially_refunded"]);
  }
}

// payout.* events (connected-accounts destination): keep the payment row in step
// with the payout. A failed or cancelled payout puts the money back in the
// teacher's Stripe balance: a locked row is held ('payout_failed', counted as an
// attempt) so Admin sees it; a Release by Admin, or the account becoming ready
// again (account.updated, see syncConnectedAccount), queues a new payout.
async function syncPayout(accountId: string, eventPayout: Stripe.Payout) {
  const now = new Date().toISOString();
  // Events can arrive out of order (a late payout.updated after payout.paid): write
  // what Stripe says NOW, read from the teacher's account, not the event's copy.
  const payout = await stripe.payouts.retrieve(eventPayout.id, { stripeAccount: accountId });
  const { data: rows, error } = await adminClient.from("payments")
    .update({
      payout_status: payout.status,
      payout_arrival_at: payout.arrival_date ? new Date(payout.arrival_date * 1000).toISOString() : null,
      payout_failure_code: payout.failure_code ?? null,
      updated_at: now,
    })
    .eq("payout_id", payout.id)
    // Only the account that owns the row may move it.
    .eq("teacher_account_id", accountId)
    .select("id, charge_flow, transfer_status, transfer_attempts");
  if (error) throw new Error("payout update failed");
  if (payout.status !== "failed" && payout.status !== "canceled") return;
  for (const r of rows ?? []) {
    await audit("payment.payout_failed", r.id, { payout_id: payout.id, status: payout.status, failure_code: payout.failure_code ?? null });
    if (r.charge_flow !== "locked") continue;
    await adminClient.from("payments")
      .update({ transfer_status: "held", last_transfer_error: "payout_failed", transfer_attempts: (r.transfer_attempts ?? 0) + 1, updated_at: now })
      .eq("id", r.id).eq("transfer_status", "transferred");
  }
}

// Brings teacher_payout_accounts in line with what Stripe says right now, with
// the same rule and fields as stripe-connect-status. Idempotent. An account id
// we don't know (no row) updates nothing and is a no-op.
async function syncConnectedAccount(accountId: string, deauthorized: boolean) {
  const now = new Date().toISOString();
  let account: Stripe.Account | null = null;
  try {
    account = await stripe.accounts.retrieve(accountId);
  } catch (err) {
    // Access revoked, or an account Stripe says isn't ours / doesn't exist
    // (e.g. the Dashboard's test events): it can't be paid, so mark any row
    // we hold for it disabled (none = no-op) and acknowledge. Anything else
    // (network, rate limit) is rethrown so Stripe retries.
    const e = err as { code?: string; statusCode?: number };
    const permanent = e?.code === "resource_missing" || e?.statusCode === 404 || e?.statusCode === 403;
    if (!deauthorized && !permanent) throw err;
  }
  if (!account || deauthorized) {
    await adminClient.from("teacher_payout_accounts")
      .update({ payout_status: "disabled", updated_at: now })
      .eq("stripe_account_id", accountId);
    return;
  }
  const { onboarding, payout } = payoutStatusesFor(account);
  const update: Record<string, unknown> = {
    stripe_onboarding_status: onboarding,
    payout_status: payout,
    country: account.country || null,
    requirements_due: account.requirements?.currently_due ?? [],
    updated_at: now,
  };
  // external_accounts may be absent; then leave the stored bank details alone.
  if (account.external_accounts?.data) {
    const bank = account.external_accounts.data.find((x: any) => x.object === "bank_account") as any;
    update.payout_method_last4 = bank?.last4 ?? null;
    update.payout_method_bank = bank?.bank_name ?? null;
  }
  const { error } = await adminClient.from("teacher_payout_accounts").update(update).eq("stripe_account_id", accountId);
  if (error) throw new Error("payout account update failed");
  // A locked payout that failed (bank rejected it) goes back in the queue once the
  // account can be paid again; at most 5 failures, and not within 10 minutes of the
  // failure itself, so a bank that keeps rejecting can't loop.
  if (payout === "ready") {
    await adminClient.from("payments")
      .update({ transfer_status: "scheduled", release_at: now, last_transfer_error: null, updated_at: now })
      .eq("teacher_account_id", accountId).eq("charge_flow", "locked")
      .eq("transfer_status", "held").eq("last_transfer_error", "payout_failed")
      .lt("transfer_attempts", 5)
      .lt("updated_at", new Date(Date.now() - 10 * 60 * 1000).toISOString());
  }
}

Deno.serve(async (req) => {
  if (req.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  const signature = req.headers.get("stripe-signature");
  if (!signature) {
    return new Response("Missing signature", { status: 400 });
  }

  const body = await req.text();
  let event: Stripe.Event;
  try {
    // constructEventAsync, not constructEvent: Deno's SubtleCrypto is async,
    // and the sync verifier in stripe-node doesn't work in this runtime.
    try {
      event = await stripe.webhooks.constructEventAsync(body, signature, webhookSecret);
    } catch (platformErr) {
      if (!connectWebhookSecret) throw platformErr;
      event = await stripe.webhooks.constructEventAsync(body, signature, connectWebhookSecret);
    }
  } catch (err) {
    return new Response(`Webhook signature verification failed: ${err.message}`, { status: 400 });
  }

  // Events from a teacher's own Stripe account (event.account set) may only
  // refresh that account's status. Artium's payments live on the platform, so
  // a charge/refund/dispute from a connected account must never reach the
  // payment handlers below, even if extra events get ticked in the Dashboard.
  const ACCOUNT_EVENTS = ["account.updated", "capability.updated", "account.application.deauthorized", "payout.paid", "payout.failed", "payout.canceled", "payout.updated"];
  if (event.account && !ACCOUNT_EVENTS.includes(event.type)) {
    return new Response(JSON.stringify({ received: true, ignored: true }), { headers: { "Content-Type": "application/json" } });
  }

  let handlingFailed = false;
  try {
    switch (event.type) {
      case "checkout.session.completed":
      case "checkout.session.async_payment_succeeded": {
        const session = event.data.object as Stripe.Checkout.Session;
        // Delayed methods (SEPA debit, etc.) complete the Checkout while the
        // money is still 'unpaid'; the row stays pending until
        // async_payment_succeeded (same handler) or async_payment_failed.
        if (session.payment_status !== "paid") break;
        const paymentId = session.metadata?.payment_id;
        const paymentIntentId = typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id;

        // Mark paid only from a not-yet-settled state, so a replayed or late
        // event can never resurrect a refunded / disputed payment. Matched by
        // metadata.payment_id, falling back to the Checkout id for older rows.
        const paidQuery = adminClient
          .from("payments")
          .update({ status: "paid", payment_intent_id: paymentIntentId || null, updated_at: new Date().toISOString() })
          .in("status", ["pending", "failed", "expired"]);
        const { data: updatedRows, error: paidError } = await (paymentId
          ? paidQuery.eq("id", paymentId)
          : paidQuery.eq("checkout_session_id", session.id)
        ).select("id, lesson_session_id, teacher_account_id, charge_flow");

        if (paidError) {
          if (paidError.code === "23505") {
            // A second payment for a session that is already paid (two
            // Checkouts completed). The money is real, so give it back, and
            // do NOT touch lesson_sessions.paid on its behalf.
            console.error("DUPLICATE PAYMENT for a session already paid — refunding", { paymentId, checkout: session.id, paymentIntentId });
            // New-flow duplicates are plain platform charges (nothing to
            // reverse); a duplicate opened before Stage 5 is a destination
            // charge and keeps reverse_transfer.
            const { data: dupRow } = await adminClient
              .from("payments")
              .select("teacher_account_id, charge_flow")
              .match(paymentId ? { id: paymentId } : { checkout_session_id: session.id })
              .maybeSingle();
            if (paymentIntentId) {
              // A locked-flow duplicate IS a destination charge (the teacher's
              // account already holds the share): it needs reverse_transfer too.
              await stripe.refunds.create(dupRow?.teacher_account_id && dupRow.charge_flow !== "locked"
                ? { payment_intent: paymentIntentId }
                : { payment_intent: paymentIntentId, reverse_transfer: true, refund_application_fee: true });
            }
            await adminClient
              .from("payments")
              .update({ status: "refunded", payment_intent_id: paymentIntentId || null, refunded_cents: session.amount_total ?? 0, transfer_status: "not_applicable", updated_at: new Date().toISOString() })
              .match(paymentId ? { id: paymentId } : { checkout_session_id: session.id });
            break;
          }
          throw new Error(paidError.message);
        }

        // Flip the lesson_sessions row itself — this is the only place
        // lesson_sessions.paid is ever set (the client's UPDATE grant on
        // that column was revoked; see 20260902400000_payments_link_session).
        // Idempotent across Stripe retries: a replay updates no payment row
        // above, so look the row up again and only flip when it is this
        // payment's own, still-'paid' row.
        {
          let lessonSessionId: string | null | undefined = updatedRows?.[0]?.lesson_session_id;
          let paidRowId: string | undefined = updatedRows?.[0]?.id;
          // A plain platform charge (separate flow) has a teacher_account_id and
          // is refunded plainly; a destination charge (old flow: no account id;
          // locked flow: charge_flow 'locked') needs reverse_transfer.
          let paidRowAccount: string | null | undefined = updatedRows?.[0]?.charge_flow === "locked" ? null : updatedRows?.[0]?.teacher_account_id;
          if (!updatedRows || updatedRows.length === 0) {
            const { data: existingRow } = await adminClient
              .from("payments")
              .select("id, lesson_session_id, teacher_account_id, charge_flow, status, payment_intent_id")
              .match(paymentId ? { id: paymentId } : { checkout_session_id: session.id })
              .maybeSingle();
            lessonSessionId = existingRow && existingRow.status === "paid" && existingRow.payment_intent_id === (paymentIntentId || null)
              ? existingRow.lesson_session_id : null;
            paidRowId = existingRow?.id;
            paidRowAccount = existingRow?.charge_flow === "locked" ? null : existingRow?.teacher_account_id;
          }
          // The money arrived on a session that is already cancelled (the
          // unpaid-lesson job got there first: an async payment, or a Checkout
          // completed right at the deadline). Refund it in full and never pay
          // the teacher; the session stays cancelled. Idempotent: a replay
          // finds the row 'refunded' and skips this. If the refund fails the
          // error propagates, Stripe retries, and the row (still 'paid') comes
          // back through here with the same idempotency key.
          if (lessonSessionId && paidRowId) {
            const { data: cancelledSession } = await adminClient
              .from("lesson_sessions")
              .select("status, cancel_reason")
              .eq("id", lessonSessionId)
              .maybeSingle();
            if (cancelledSession?.status === "cancelled") {
              console.error("PAYMENT ON A CANCELLED SESSION — refunding", { paymentId: paidRowId, lessonSessionId, reason: cancelledSession.cancel_reason });
              if (!paymentIntentId) {
                // Nothing to refund against: never mark it refunded without a
                // real refund. Leave the row 'paid' (session stays cancelled, no
                // transfer is scheduled) for an admin to refund by hand.
                await audit("payment.paid_on_cancelled_needs_admin", paidRowId, { lesson_session_id: lessonSessionId });
                break;
              }
              {
                await stripe.refunds.create(
                  paidRowAccount
                    ? { payment_intent: paymentIntentId, metadata: { reason: "session_cancelled_unpaid" } }
                    : { payment_intent: paymentIntentId, reverse_transfer: true, refund_application_fee: true, metadata: { reason: "session_cancelled_unpaid" } },
                  { idempotencyKey: `unpaid-cancel-refund-${paidRowId}` },
                );
              }
              await adminClient
                .from("payments")
                .update({ status: "refunded", refunded_cents: session.amount_total ?? 0, transfer_status: "not_applicable", updated_at: new Date().toISOString() })
                .eq("id", paidRowId);
              await audit("payment.refunded_session_cancelled", paidRowId, { lesson_session_id: lessonSessionId, cancel_reason: cancelledSession.cancel_reason ?? null, amount_cents: session.amount_total ?? 0 });
              break;
            }
          }
          if (lessonSessionId) {
            await adminClient
              .from("lesson_sessions")
              .update({ paid: true, updated_at: new Date().toISOString() })
              .eq("id", lessonSessionId)
              .eq("paid", false);
          }
        }

        // New flow: store the charge and schedule the teacher's transfer.
        // Throws (so Stripe retries) if the charge can't be read.
        await scheduleTransfer({ paymentId, sessionId: session.id }, paymentIntentId);

        // Backfill the actual processing fee from the balance transaction —
        // this is never estimated or hard-coded elsewhere in the codebase.
        if (paymentIntentId) {
          // The balance transaction lags the completed event — on destination
          // charges by more than the few seconds a webhook can afford to
          // block (Stripe times the delivery out). So: answer Stripe now,
          // keep hunting the fee in the background. EdgeRuntime.waitUntil
          // keeps the isolate alive after the response is returned.
          const huntFee = async () => {
            for (let attempt = 0; attempt < 8; attempt++) {
              try {
                const intent = await stripe.paymentIntents.retrieve(paymentIntentId, { expand: ["latest_charge.balance_transaction"] });
                const charge = intent.latest_charge as Stripe.Charge | null;
                const balanceTxn = charge?.balance_transaction as Stripe.BalanceTransaction | null;
                if (balanceTxn && typeof balanceTxn === "object") {
                  await markPayment({ paymentId, sessionId: session.id }, { stripe_fee_cents: balanceTxn.fee });
                  return;
                }
              } catch (feeErr) {
                console.error("fee lookup attempt", attempt + 1, "failed for", session.id, feeErr.message);
              }
              await new Promise((r) => setTimeout(r, 8000));
            }
            console.error("fee never resolved for", session.id);
          };
          try {
            // deno-lint-ignore no-explicit-any
            (globalThis as any).EdgeRuntime?.waitUntil ? (globalThis as any).EdgeRuntime.waitUntil(huntFee()) : await huntFee();
          } catch { await huntFee(); }
        }
        break;
      }

      case "checkout.session.async_payment_failed": {
        const session = event.data.object as Stripe.Checkout.Session;
        await markPayment({ paymentId: session.metadata?.payment_id, sessionId: session.id }, { status: "failed" });
        break;
      }

      case "checkout.session.expired": {
        const session = event.data.object as Stripe.Checkout.Session;
        // Only a row still waiting: never downgrade a paid/refunded one.
        await adminClient
          .from("payments")
          .update({ status: "expired", updated_at: new Date().toISOString() })
          .eq("checkout_session_id", session.id)
          .in("status", ["pending", "failed"]);
        break;
      }

      case "payment_intent.payment_failed": {
        const intent = event.data.object as Stripe.PaymentIntent;
        // payment_intent.payment_failed doesn't carry the checkout session id
        // directly; the payments row is keyed on payment_intent_id once
        // checkout.session.completed has run, but a failure can happen
        // before that — fall back to matching on payment_intent_id, and if
        // nothing matches yet there's nothing to mark (the pending row will
        // simply never be completed).
        // Checkout stamps metadata.payment_id on the PaymentIntent, so a
        // failure before checkout.session.completed can still find its row.
        const failedPaymentId = intent.metadata?.payment_id;
        await adminClient
          .from("payments")
          .update({ status: "failed", payment_intent_id: intent.id, updated_at: new Date().toISOString() })
          .or(failedPaymentId ? `id.eq.${failedPaymentId},payment_intent_id.eq.${intent.id}` : `payment_intent_id.eq.${intent.id}`)
          // A failed attempt must never overwrite a settled payment.
          .in("status", ["pending", "failed"]);
        break;
      }

      case "charge.refunded": {
        // Fires on every refund, full or partial, and cancel-session already
        // wrote its own definitive status+refunded_cents synchronously
        // before the refund call even returned. This handler exists for
        // refunds Stripe knows about that didn't go through cancel-session
        // (dashboard refunds, disputes, etc.) and as an idempotent
        // reconciliation pass — it always overwrites with what Stripe says
        // is true of the charge as a whole, so it can never leave the ledger
        // out of sync with Stripe even if it fires more than once or after
        // cancel-session already ran.
        const charge = event.data.object as Stripe.Charge;
        const paymentIntentId = typeof charge.payment_intent === "string" ? charge.payment_intent : charge.payment_intent?.id;
        if (paymentIntentId) {
          const fullyRefunded = charge.amount_refunded >= charge.amount;
          await adminClient
            .from("payments")
            .update({
              status: fullyRefunded ? "refunded" : "partially_refunded",
              refunded_cents: charge.amount_refunded,
              updated_at: new Date().toISOString(),
            })
            .eq("payment_intent_id", paymentIntentId)
            // An open dispute keeps its marker until charge.dispute.closed.
            .neq("status", "disputed");
          // A disputed row keeps its status but still records the refund, so
          // charge.dispute.closed (which re-reads Stripe anyway) and the admin
          // screens never see a stale 0.
          await adminClient
            .from("payments")
            .update({ refunded_cents: charge.amount_refunded, updated_at: new Date().toISOString() })
            .eq("payment_intent_id", paymentIntentId)
            .eq("status", "disputed");

          // A refund issued from the Stripe dashboard must not leave a live
          // paid session behind: once the whole charge is back, the lesson
          // is cancelled (only if still confirmed, so cancel-session's own
          // 'cancelled' / 'no_show' outcome is never overwritten).
          if (fullyRefunded) {
            const { data: refundedRow } = await adminClient
              .from("payments")
              .select("lesson_session_id")
              .eq("payment_intent_id", paymentIntentId)
              .limit(1)
              .maybeSingle();
            await cancelSessionIfUnfunded(refundedRow?.lesson_session_id);
          }

          // New flow. The refund came out of Artium's balance, not the
          // teacher's. Before the transfer there is nothing to claw back:
          // release-transfers pays the reduced share, so only a FULL refund
          // needs a mark (nothing will ever be transferred). After the
          // transfer, take back the teacher's proportional share. A transfer
          // being sent right now ('processing') re-checks Stripe's refund
          // total itself once it lands.
          const { data: nf } = await adminClient
            .from("payments")
            .select(NEW_FLOW_COLUMNS)
            .eq("payment_intent_id", paymentIntentId)
            .maybeSingle();
          if (nf?.charge_flow === "locked") {
            await lockedAfterRefund(nf as unknown as LockedPayment, charge, fullyRefunded);
          } else if (nf?.teacher_account_id) {
            if (["none", "scheduled", "held", "failed"].includes(nf.transfer_status)) {
              if (fullyRefunded) {
                await adminClient.from("payments")
                  .update({ transfer_status: "not_applicable", updated_at: new Date().toISOString() })
                  .eq("id", nf.id).in("transfer_status", ["none", "scheduled", "held", "failed"]);
              }
            } else if (["transferred", "partially_reversed"].includes(nf.transfer_status)) {
              await syncTransferReversal(nf, { refundedCents: charge.amount_refunded });
            }
          }
        }
        break;
      }

      case "radar.early_fraud_warning.created": {
        // Stripe's issuer-reported fraud signal on a charge, usually days before a
        // dispute. Owner rule: no teacher is paid while a complaint is possible.
        // Only a payout still waiting ('scheduled', new flow) is frozen; money
        // already moving or sent is never touched, and nothing is refunded (an
        // admin decides: Refund, Release or Close without payout). Platform events
        // only: the connected-account guard above never lets this reach here with
        // event.account set.
        const warning = event.data.object as Stripe.Radar.EarlyFraudWarning;
        let paymentIntentId = typeof warning.payment_intent === "string" ? warning.payment_intent : warning.payment_intent?.id;
        if (!paymentIntentId) {
          const chargeId = typeof warning.charge === "string" ? warning.charge : warning.charge?.id;
          try {
            const charge = await stripe.charges.retrieve(chargeId);
            paymentIntentId = typeof charge.payment_intent === "string" ? charge.payment_intent : charge.payment_intent?.id;
          } catch (err) {
            // A charge Stripe doesn't know (a Dashboard test event) can never match
            // a row: acknowledge. Anything else is retried.
            const e = err as { code?: string; statusCode?: number };
            if (!(e?.code === "resource_missing" || e?.statusCode === 404)) throw err;
          }
        }
        if (!paymentIntentId) break;
        const { data: p } = await adminClient
          .from("payments")
          .select("id, teacher_account_id, transfer_status, last_transfer_error")
          .eq("payment_intent_id", paymentIntentId)
          .maybeSingle();
        if (!p) break;
        // Redelivery: already frozen by this warning, nothing more to do or log.
        if (p.transfer_status === "held" && p.last_transfer_error === "early_fraud_warning") break;
        let transferStatus: string = p.transfer_status;
        if (p.teacher_account_id && p.transfer_status === "scheduled") {
          const { data: held } = await adminClient.from("payments")
            .update({ transfer_status: "held", last_transfer_error: "early_fraud_warning", updated_at: new Date().toISOString() })
            .eq("id", p.id).eq("transfer_status", "scheduled")
            .select("id");
          if (held?.length) transferStatus = "held";
        } else if (p.teacher_account_id && p.transfer_status === "held" && ["country_closed", "payout_not_ready"].includes(p.last_transfer_error ?? "")) {
          // Held for a reason release-transfers resumes by itself: relabel it so
          // only an admin can lift it. No-show holds keep their reason string
          // (the no-show settlement depends on it; an admin already reviews them).
          await adminClient.from("payments")
            .update({ last_transfer_error: "early_fraud_warning", updated_at: new Date().toISOString() })
            .eq("id", p.id).eq("transfer_status", "held")
            .in("last_transfer_error", ["country_closed", "payout_not_ready"]);
        }
        await audit("payment.early_fraud_warning", p.id, {
          warning_id: warning.id,
          fraud_type: warning.fraud_type,
          actionable: warning.actionable,
          transfer_status: transferStatus,
          was_transfer_status: p.transfer_status,
          was_last_transfer_error: p.last_transfer_error,
        });
        break;
      }

      case "charge.dispute.created":
      // The same handler: funds_withdrawn is a second delivery of the same fact (the
      // money actually left Artium's balance). Everything below is idempotent.
      case "charge.dispute.funds_withdrawn": {
        const dispute = event.data.object as Stripe.Dispute;
        const paymentIntentId = typeof dispute.payment_intent === "string" ? dispute.payment_intent : dispute.payment_intent?.id;
        if (paymentIntentId) {
          // A late or retried created / funds_withdrawn event can arrive after the
          // dispute was closed (won, say). For a locked payment that must not flip it
          // back to disputed and reverse the share again: look at the dispute NOW and
          // do nothing unless it is still open. funds_withdrawn is a locked-flow
          // signal only; separate rows are handled by dispute.created exactly as before.
          const { data: pre } = await adminClient.from("payments").select("charge_flow").eq("payment_intent_id", paymentIntentId).maybeSingle();
          const preLocked = pre?.charge_flow === "locked";
          if (event.type === "charge.dispute.funds_withdrawn" && !preLocked) break;
          if (preLocked) {
            const current = await stripe.disputes.retrieve(dispute.id);
            if (!["needs_response", "under_review", "warning_needs_response", "warning_under_review"].includes(current.status)) break;
          }
          await adminClient
            .from("payments")
            .update({ status: "disputed", updated_at: new Date().toISOString() })
            .eq("payment_intent_id", paymentIntentId)
            .in("status", ["paid", "partially_refunded"]);

          // New flow (read after the update, and independent of whether this
          // delivery flipped the status, so a retry finishes the job).
          // Not yet transferred: freeze it. Already transferred: take back
          // everything still with the teacher. A transfer in flight
          // ('processing') sees charge.disputed on Stripe and reverses itself.
          const { data: nf } = await adminClient
            .from("payments")
            .select(NEW_FLOW_COLUMNS)
            .eq("payment_intent_id", paymentIntentId)
            .maybeSingle();
          if (nf?.charge_flow === "locked") {
            await lockedOnDisputeOpen(nf as unknown as LockedPayment, dispute.id, paymentIntentId);
          } else if (nf?.teacher_account_id) {
            if (nf.transfer_status === "scheduled") {
              await adminClient.from("payments")
                .update({ transfer_status: "held", updated_at: new Date().toISOString() })
                .eq("id", nf.id).eq("transfer_status", "scheduled");
            } else if (["transferred", "partially_reversed"].includes(nf.transfer_status)) {
              await syncTransferReversal(nf, { full: true });
            }
          }
        }
        break;
      }

      case "charge.dispute.closed": {
        const dispute = event.data.object as Stripe.Dispute;
        const paymentIntentId = typeof dispute.payment_intent === "string" ? dispute.payment_intent : dispute.payment_intent?.id;
        if (paymentIntentId) {
          const { data: row } = await adminClient
            .from("payments")
            .select(`refunded_cents, ${NEW_FLOW_COLUMNS}`)
            .eq("payment_intent_id", paymentIntentId)
            .maybeSingle();
          // Locked rows have their own handling (their money is reversals, not transfers).
          const lockedRow = row?.charge_flow === "locked";
          const newFlow = !!row?.teacher_account_id && !lockedRow;
          // Every outcome except lost: Stripe's own refund figures decide, not the
          // row's (a refund made while the dispute was open may not be on it).
          const notLost = dispute.status === "won" || dispute.status === "warning_closed" || dispute.status === "charge_refunded";
          let stripeRefunded = row?.refunded_cents ?? 0;
          let fullyRefunded = false;
          if (notLost && row) {
            const disputedChargeId = typeof dispute.charge === "string" ? dispute.charge : dispute.charge?.id;
            const charge = await stripe.charges.retrieve(disputedChargeId);
            stripeRefunded = charge.amount_refunded;
            fullyRefunded = charge.amount_refunded >= charge.amount;
          }
          if (notLost && fullyRefunded) {
            // Everything went back to the learner: never re-queue the payout.
            await adminClient
              .from("payments")
              .update({ status: "refunded", refunded_cents: stripeRefunded, updated_at: new Date().toISOString() })
              .eq("payment_intent_id", paymentIntentId)
              .in("status", ["disputed", "paid", "partially_refunded"]);
            if (newFlow) {
              if (["none", "scheduled", "held", "failed"].includes(row!.transfer_status)) {
                await adminClient.from("payments")
                  .update({ transfer_status: "not_applicable", updated_at: new Date().toISOString() })
                  .eq("id", row!.id).in("transfer_status", ["none", "scheduled", "held", "failed"]);
              } else if (["transferred", "partially_reversed"].includes(row!.transfer_status)) {
                await syncTransferReversal(row as TransferRow, { refundedCents: stripeRefunded });
              }
            } else if (lockedRow) {
              // Everything went back to the learner: never pay out (an unpaid row closes;
              // a paid-out one was already taken back when the dispute opened).
              await markLockedFullyRefunded(adminClient, row!.id);
            }
            // The money is gone, so the lesson can't stay a live paid one.
            await cancelSessionIfUnfunded(row?.lesson_session_id);
          } else if (notLost) {
            // Funds stay with us (a closed warning never became a dispute).
            // Any refund Stripe shows (even a partial one made as a settlement) stays.
            await adminClient
              .from("payments")
              .update({ status: stripeRefunded > 0 ? "partially_refunded" : "paid", refunded_cents: stripeRefunded, updated_at: new Date().toISOString() })
              .eq("payment_intent_id", paymentIntentId)
              .eq("status", "disputed");
            if (lockedRow) {
              // Gives the share back first if it was taken (a 'none' row whose dispute opened
              // before it was scheduled), then schedules a row that still isn't.
              await lockedAfterDisputeWon(row as unknown as LockedPayment, dispute.id, stripeRefunded, typeof dispute.charge === "string" ? dispute.charge : dispute.charge?.id);
              if (row!.transfer_status === "none") await scheduleTransfer({ paymentId: row!.id }, paymentIntentId);
            } else if (newFlow) {
              if (row!.transfer_status === "held") {
                // Won while the transfer was frozen: back in the queue,
                // release_at unchanged (a past time pays on the next run).
                await adminClient.from("payments")
                  .update({ transfer_status: "scheduled", last_transfer_error: null, updated_at: new Date().toISOString() })
                  .eq("id", row!.id).eq("transfer_status", "held")
                  // Never clear a reversal_failed marker (the retry sweep reads it).
                  .or("last_transfer_error.is.null,last_transfer_error.neq.reversal_failed");
              } else if (row!.transfer_status === "none") {
                // The dispute arrived before the payment was scheduled
                // (nothing to hold at the time): schedule it now, with the
                // charge and release time scheduleTransfer works out. The
                // payment status was restored to paid just above.
                await scheduleTransfer({ paymentId: row!.id }, paymentIntentId);
              } else if (row!.transfer_status === "reversed") {
                // The transfer was taken back when the dispute opened. Re-queue it
                // (the ADMIN RUNBOOK steps in release-transfers). release-transfers
                // re-checks the lesson, Stripe's refunds and disputes, the country
                // and the payout account before paying, and ignores a fully
                // reversed transfer, so it creates a fresh one. Only while the
                // payment is paid / partially refunded again (a refunded one is
                // never paid). Guarded: a redelivery finds it no longer 'reversed'.
                const { data: requeued } = await adminClient.from("payments")
                  .update({
                    transfer_status: "scheduled",
                    transfer_id: null,
                    transfer_reversed_cents: 0,
                    release_at: new Date().toISOString(),
                    transfer_attempts: 0,
                    last_transfer_error: null,
                    updated_at: new Date().toISOString(),
                  })
                  .eq("id", row!.id).eq("transfer_status", "reversed")
                  .in("status", ["paid", "partially_refunded"])
                  .select("id");
                if (requeued?.length) await audit("payment.dispute_won_requeued", row!.id, { dispute_id: dispute.id });
                else await audit("payment.dispute_won_needs_review", row!.id, { dispute_id: dispute.id, transfer_status: "reversed" });
              }
            }
          } else if (dispute.status === "lost") {
            await adminClient
              .from("payments")
              .update({ status: "refunded", refunded_cents: dispute.amount, updated_at: new Date().toISOString() })
              .eq("payment_intent_id", paymentIntentId)
              .in("status", ["disputed", "paid", "partially_refunded"]);
            // Locked flow: the share was taken back when the dispute opened (a
            // 'reversed' row stays so); an unpaid row is simply closed.
            if (lockedRow) await markLockedFullyRefunded(adminClient, row!.id);
            // New flow: nothing will be transferred for money Artium lost; a
            // transfer already sent is taken back.
            if (newFlow) {
              if (["none", "scheduled", "held", "failed"].includes(row!.transfer_status)) {
                await adminClient.from("payments")
                  .update({ transfer_status: "not_applicable", updated_at: new Date().toISOString() })
                  .eq("id", row!.id).in("transfer_status", ["none", "scheduled", "held", "failed"]);
              } else if (["transferred", "partially_reversed"].includes(row!.transfer_status)) {
                await syncTransferReversal(row as TransferRow, { full: true });
              }
            }
            // The money is gone, so the lesson can't stay a live paid one.
            await cancelSessionIfUnfunded(row?.lesson_session_id);
          }
        }
        break;
      }

      case "payout.paid":
      case "payout.failed":
      case "payout.canceled":
      case "payout.updated": {
        // Connected-accounts destination only (event.account is the teacher's account).
        if (!event.account) break;
        await syncPayout(event.account, event.data.object as Stripe.Payout);
        break;
      }

      case "account.updated":
      case "capability.updated":
      case "account.application.deauthorized": {
        // Connected-account events carry event.account; a platform-scoped
        // account.updated carries the account as its object. Either way the
        // payload is not trusted: the account is re-fetched from Stripe.
        const accountId = event.account
          || (event.type === "account.updated" ? (event.data.object as Stripe.Account).id : undefined);
        if (!accountId) break;
        await syncConnectedAccount(accountId, event.type === "account.application.deauthorized");
        break;
      }

      default:
        break;
    }

    return new Response(JSON.stringify({ received: true }), { headers: { "Content-Type": "application/json" } });
  } catch (err) {
    handlingFailed = true;
    console.error("stripe-webhook handler error", err.message);
    // Stripe retries on non-2xx, and every handler above is idempotent
    // (keyed on unique ids), so it's safe to ask for a retry here.
    return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: { "Content-Type": "application/json" } });
  } finally {
    // Owner e-mail for a new dispute or fraud warning (ignores other events):
    // after the money handling, in the background, and it never throws, so the
    // response above is unaffected.
    const alert = sendStripeAlert(stripe, adminClient, event, handlingFailed);
    // deno-lint-ignore no-explicit-any
    (globalThis as any).EdgeRuntime?.waitUntil?.(alert);
  }
});
