// Pays teachers: every minute pg_cron (via pg_net) calls this function, which
// transfers the teacher's share of each due lesson payment from Artium's
// balance to the teacher's connected account (Stage 5, separate charges and
// transfers). A payment is due 48 hours + 10 minutes after the lesson's START time
// (payments.release_at; lessons have no length).
//
// Called by the database, never by the app, so there is no user JWT: deploy with
//   supabase functions deploy release-transfers --no-verify-jwt
// The x-cron-secret header is the authentication: it is checked against the
// Vault secret 'release_transfers_secret' through check_release_secret().
//
// Response: { released, failed, skipped, reversals } (counts only; no personal data).
//
// ADMIN RUNBOOK. The actions below are available in Admin > Payments (Release /
// Refund / Close without payout, through the admin-payment-action function,
// which audits each one); the SQL is only a fallback. Cases (payments.transfer_status):
//   * 'failed' (5 transfer attempts)  -> fix the cause (usually the teacher's Stripe
//     account), then re-queue: update payments set transfer_status='scheduled',
//     transfer_attempts=0, release_at=now(), last_transfer_error=null where id=...
//     (a full refund of a 'failed' or 'held' payment makes it 'not_applicable' by itself)
//   * 'held' (audit payment.transfer_blocked / transfer_blocked_country)
//     -> if the payment should be paid, set transfer_status='scheduled',
//     release_at=now() (the lesson is still re-checked at release time). If not,
//     'not_applicable'. A 'payment.proposal_stale' hold means a rescheduled session
//     was never re-confirmed 7 days after its original start: decide, then re-queue
//     or refund.
//   * dispute won after the transfer was reversed: stripe-webhook (charge.dispute.closed,
//     won / warning_closed) re-queues it by itself (audit payment.dispute_won_requeued):
//     transfer_status='scheduled', transfer_id=null, transfer_reversed_cents=0,
//     release_at=now(), transfer_attempts=0, last_transfer_error=null. A transfer that is
//     FULLY reversed is ignored by the "already transferred?" lookup below, so a fresh
//     transfer is created (with a new idempotency key), after every check here is
//     redone (lesson, refunds, disputes, country, payout account). Audit
//     payment.dispute_won_needs_review now only appears if that automatic re-queue
//     found the payment no longer paid / partially refunded: then decide by hand.
//   * 'early_fraud_warning' hold (audit payment.early_fraud_warning, from Stripe's
//     radar.early_fraud_warning.created): never lifted automatically. Admin Release
//     (held -> scheduled, error cleared), Refund, or Close without payout. A dispute
//     won puts it back in the queue by itself (error cleared). A warning arriving on a
//     payment already held as 'country_closed' / 'payout_not_ready' relabels the hold
//     'early_fraud_warning', so the resume sweeps above no longer lift it.
//   * last_transfer_error='reversal_failed' is retried automatically (sweep below,
//     backoff, 8 tries); after that, reverse by hand in the Stripe Dashboard and
//     clear the column.
//
// Also checked at release time (step 4): a fraud warning on the charge holds the
// payout as 'early_fraud_warning' even if the webhook never saw it (it can arrive
// just before checkout.session.completed). Only an admin Release logged AFTER the
// newest warning (admin_audit_log payment.admin_release) lets it through.
//
// LOCKED-FLOW payments (payments.charge_flow = 'locked', destination charges, see
// _shared/chargeFlow.ts and _shared/lockedFlow.ts) are NEVER paid by a transfer:
// Stripe already moved the teacher's share to the teacher's own account when the
// learner paid, so a transfer here would pay the teacher twice. They go through
// every hold rule of processOne below (lesson, no-show, dispute, fraud warning,
// country, payout account, release time) and are then RELEASED AS A PAYOUT: a
// Stripe payout on the teacher's connected account (Stripe-Account header) from
// the balance that already sits there (the account is on manual payouts). The
// amount is the teacher's net share as Stripe sees it at that moment (transfers
// minus reversals minus the application fee still owed), never the database's
// figure. 'transferred' on a locked row means "released"; payout_status says how
// far the bank transfer is (updated by payout.* webhooks). scheduleMissed never
// touches a locked row (the webhook alone schedules it), and the transfers.create
// call below refuses a locked row outright.
//
// Never trusted from the database: whether a lesson is due (live start read each
// time, malformed times fail closed), refunds and disputes (read from Stripe).
//
// Safety rules, in the order they are applied to each payment:
//   1. Atomic claim: scheduled -> processing, so two overlapping runs never
//      handle the same payment. A claim older than 10 minutes (a crashed run)
//      goes back to scheduled at the start of the next run.
//   2. The lesson is re-read right before the transfer: never for a no-show;
//      never for a cancellation, EXCEPT a learner's late cancellation where the
//      refund was partial or zero (cancel-session logs 'late_cancel'): the
//      kept late fee is the teacher's. A session still being rescheduled waits.
//   3. Stripe's own figures decide the amount: charge.amount_refunded and
//      charge.disputed are read just before the transfer, so a refund that
//      landed a second ago is never paid out. Amount =
//      teacher_amount_cents - round(teacher_amount_cents * refunded / gross).
//   4. The transfer uses source_transaction (never ahead of the learner's
//      funds) and the idempotency key 'transfer-' + payment id. Before
//      creating it, transfers already made for this payment are looked up, so a
//      crash after a successful transfer can never pay twice.
//   5. After the transfer, Stripe's refund / dispute state is read once more;
//      anything that arrived meanwhile is reversed straight away.
import Stripe from "https://esm.sh/stripe@14?target=deno";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { readChargeFlow } from "../_shared/chargeFlow.ts";
import { formatLessonDate } from "../_shared/lessonDate.ts";
import { entitledCents, lockedNetCents, lockedReservedCents, lockedTransferIdFor, syncLockedReversed, takeBackShare, type LockedRow } from "../_shared/lockedFlow.ts";

const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY")!, {
  apiVersion: "2024-06-20",
  httpClient: Stripe.createFetchHttpClient(),
});

const adminClient = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
);

const BATCH = 50;
const REVERSAL_SWEEP = 20;
const REVERSAL_MAX_ATTEMPTS = 8;
// Wait before retrying a failed reversal (minutes), by reversal_attempts.
const REVERSAL_BACKOFF_MIN = [5, 30, 120, 360, 720, 720, 720, 720];
const OPEN_DISPUTE = ["needs_response", "under_review", "warning_needs_response", "warning_under_review"];
const MAX_ATTEMPTS = 5;
// 48 h complaint window + 10 min so a report filed in its last seconds opens its claim (and holds the payment) first.
const RELEASE_DELAY_MS = (48 * 60 + 10) * 60 * 1000;
const STUCK_AFTER_MS = 10 * 60 * 1000;
const RUN_BUDGET_MS = 100 * 1000;
// Wait before attempt n+1 (minutes), so a teacher whose Stripe account needs
// attention is not burned through 5 attempts in 5 minutes.
const BACKOFF_MIN = [5, 30, 120, 360, 720];

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

// ---- Paris wall clock -> UTC (same conversion as report-no-show) ----------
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

async function audit(action: string, entityId: string, changes: Record<string, unknown>) {
  const { error } = await adminClient.rpc("write_audit_log", { p_action: action, p_entity: "payments", p_entity_id: entityId, p_changes: changes });
  if (error) console.error("audit write failed", action, error.message);
}

const share = (teacherCents: number, grossCents: number, refundedCents: number) =>
  grossCents > 0 ? Math.round(teacherCents * refundedCents / grossCents) : 0;

// Short internal code from a Stripe / network error. Never the message.
function errorCode(err: unknown): string {
  const code = (err as { code?: unknown })?.code;
  if (typeof code === "string" && /^[a-z0-9_]{1,60}$/.test(code)) return `stripe_${code}`;
  const type = (err as { type?: unknown })?.type;
  if (typeof type === "string" && /^[A-Za-z]{1,40}$/.test(type)) return `stripe_${type}`;
  return "transfer_error";
}

type Payment = {
  id: string;
  lesson_session_id: string | null;
  teacher_account_id: string;
  teacher_profile_id: string | null;
  release_at: string | null;
  lesson_start_at: string | null;
  charge_id: string | null;
  currency: string;
  gross_amount_cents: number;
  teacher_amount_cents: number;
  transfer_attempts: number;
  // Locked flow only (see the header); undefined / 'separate' = today's transfer.
  charge_flow?: string;
  transfer_id?: string | null;
  payout_id?: string | null;
  payout_status?: string | null;
};

// Columns every payment selection needs (due rows, stuck rows).
const PAYMENT_COLUMNS = "id, lesson_session_id, teacher_account_id, teacher_profile_id, charge_id, currency, gross_amount_cents, teacher_amount_cents, transfer_attempts, release_at, lesson_start_at, charge_flow, transfer_id, payout_id, payout_status";
// A balance that is still settling is not a failure: a locked payout waits longer.
const LOCKED_BALANCE_ATTEMPTS = 12;

type Outcome = "released" | "failed" | "skipped";

// Back to the queue after a failed attempt, or 'failed' after the last one.
async function recordFailure(p: Payment, code: string): Promise<Outcome> {
  const attempts = p.transfer_attempts + 1;
  const now = Date.now();
  const cap = p.charge_flow === "locked" && code === "stripe_balance_insufficient" ? LOCKED_BALANCE_ATTEMPTS : MAX_ATTEMPTS;
  if (attempts >= cap) {
    await adminClient.from("payments")
      .update({ transfer_status: "failed", transfer_attempts: attempts, last_transfer_error: code, updated_at: new Date(now).toISOString() })
      .eq("id", p.id).eq("transfer_status", "processing");
    await audit("payment.transfer_failed", p.id, { code, attempts });
  } else {
    const waitMin = BACKOFF_MIN[Math.min(attempts - 1, BACKOFF_MIN.length - 1)];
    await adminClient.from("payments")
      .update({
        transfer_status: "scheduled",
        transfer_attempts: attempts,
        last_transfer_error: code,
        release_at: new Date(now + waitMin * 60 * 1000).toISOString(),
        updated_at: new Date(now).toISOString(),
      })
      .eq("id", p.id).eq("transfer_status", "processing");
  }
  return "failed";
}

// Put a claimed payment back without counting an attempt.
async function release(p: Payment, releaseAt?: Date): Promise<Outcome> {
  await adminClient.from("payments")
    .update({
      transfer_status: "scheduled",
      ...(releaseAt ? { release_at: releaseAt.toISOString() } : {}),
      updated_at: new Date().toISOString(),
    })
    .eq("id", p.id).eq("transfer_status", "processing");
  return "skipped";
}

async function hold(p: Payment, reason: string, action = "payment.transfer_blocked"): Promise<Outcome> {
  // The reason is kept on the row (internal code only) so a country hold can
  // be resumed automatically when the country re-opens (resumeCountryHolds).
  await adminClient.from("payments")
    .update({ transfer_status: "held", last_transfer_error: reason, updated_at: new Date().toISOString() })
    .eq("id", p.id).eq("transfer_status", "processing");
  await audit(action, p.id, { reason });
  return "skipped";
}

// ---- Reversal (keep identical to the copy in stripe-webhook) -------------
type TransferRow = { id: string; transfer_id: string | null; teacher_amount_cents: number; gross_amount_cents: number };

// `attempt` (retry sweep only) goes into the key: Stripe replays a cached error for
// the same key for 24 h. The webhook / cancel-session copies use the plain key.
async function syncTransferReversal(p: TransferRow, opts: { refundedCents?: number; full?: boolean; attempt?: number }) {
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
        { idempotencyKey: `reversal-${p.id}-${target}${opts.attempt ? `-a${opts.attempt}` : ""}` },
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
    console.error("transfer reversal failed for payment", p.id, errorCode(err));
    await adminClient.from("payments").update({ last_transfer_error: "reversal_failed", updated_at: new Date().toISOString() }).eq("id", p.id);
    await audit("payment.reversal_failed", p.id, { code: "reversal_failed" });
  }
}

// What the teacher has to give back, from Stripe: everything while a dispute is
// open or was lost, otherwise the proportional share of the refunds.
async function reversalOpts(charge: Stripe.Charge): Promise<{ refundedCents?: number; full?: boolean }> {
  if (charge.disputed) {
    const disputes = await stripe.disputes.list({ charge: charge.id, limit: 10 });
    if (disputes.data.some((d) => OPEN_DISPUTE.includes(d.status) || d.status === "lost")) return { full: true };
  }
  return { refundedCents: charge.amount_refunded };
}

// A dispute counts only while it is open: charge.disputed stays true after a win.
async function hasOpenDispute(charge: Stripe.Charge): Promise<boolean> {
  if (!charge.disputed) return false;
  const disputes = await stripe.disputes.list({ charge: charge.id, limit: 10 });
  return disputes.data.some((d) => OPEN_DISPUTE.includes(d.status));
}

// A transfer for this payment that is still (at least partly) with the
// teacher. Fully reversed ones are ignored, so a re-queue after a won dispute
// can create a fresh transfer. Also returns how many reversed ones exist, for
// the idempotency key.
async function findTransfer(p: { id: string; lesson_session_id: string | null }) {
  const list = await stripe.transfers.list({ transfer_group: `lesson_${p.lesson_session_id}`, limit: 20 });
  const mine = list.data.filter((t) => t.metadata?.payment_id === p.id);
  return {
    live: mine.find((t) => t.amount_reversed < t.amount) ?? null,
    reversedCount: mine.filter((t) => t.amount_reversed >= t.amount).length,
  };
}

// Record a transfer that exists on Stripe, then take back whatever a refund or
// dispute that arrived meanwhile requires.
async function recordTransfer(p: Payment, transfer: Stripe.Transfer): Promise<boolean> {
  const { data: saved, error: saveError } = await adminClient.from("payments")
    .update({
      transfer_status: "transferred",
      transfer_id: transfer.id,
      transferred_at: new Date().toISOString(),
      transfer_reversed_cents: transfer.amount_reversed ?? 0,
      last_transfer_error: null,
      updated_at: new Date().toISOString(),
    })
    .eq("id", p.id).eq("transfer_status", "processing")
    .select("id").maybeSingle();
  if (saveError || !saved) {
    // The money moved; a later run finds the transfer again and records it.
    console.error("release-transfers: transfer made but not saved for payment", p.id);
    return false;
  }
  const charge = await stripe.charges.retrieve(p.charge_id!);
  await syncTransferReversal(
    { id: p.id, transfer_id: transfer.id, teacher_amount_cents: p.teacher_amount_cents, gross_amount_cents: p.gross_amount_cents },
    await reversalOpts(charge),
  );
  return true;
}

// ---- Locked flow: the payout that releases a payment ----------------------
// A payout already made on the teacher's account for this payment (a run that
// died, or lost Stripe's answer, after the payout was accepted). Matched on the
// payment id in the payout's metadata and on it not having failed, whatever the
// row's release_at now says (a failed attempt pushes it forward). A payout that
// the row already records (payout_id) is the previous release and is skipped:
// a row is only ever re-queued for a new payout once the old one failed or was
// cancelled. Looks back 100 days, 5 pages of 100.
async function findPayout(p: Payment): Promise<Stripe.Payout | null> {
  const since = Math.floor((Date.now() - 100 * 24 * 60 * 60 * 1000) / 1000);
  let startingAfter: string | undefined;
  for (let page = 0; page < 5; page++) {
    const list = await stripe.payouts.list(
      { limit: 100, created: { gte: since }, ...(startingAfter ? { starting_after: startingAfter } : {}) },
      { stripeAccount: p.teacher_account_id },
    );
    const hit = list.data.find((x) => x.metadata?.payment_id === p.id && x.status !== "failed" && x.status !== "canceled" && x.id !== p.payout_id);
    if (hit) return hit;
    if (!list.has_more || !list.data.length) return null;
    startingAfter = list.data[list.data.length - 1].id;
  }
  return null;
}

// Record the payout (released = 'transferred'; payout.* webhooks keep payout_status
// current), then take the share straight back if a dispute opened while it was
// being made. A dispute that opens later is handled by stripe-webhook.
async function recordPayout(p: Payment, payout: Stripe.Payout): Promise<boolean> {
  const { data: saved, error: saveError } = await adminClient.from("payments")
    .update({
      transfer_status: "transferred",
      transferred_at: new Date().toISOString(),
      payout_id: payout.id,
      payout_status: payout.status,
      payout_arrival_at: payout.arrival_date ? new Date(payout.arrival_date * 1000).toISOString() : null,
      payout_failure_code: payout.failure_code ?? null,
      last_transfer_error: null,
      updated_at: new Date().toISOString(),
    })
    .eq("id", p.id).eq("transfer_status", "processing")
    .select("id").maybeSingle();
  if (saveError || !saved) {
    // The payout exists; a later run finds it again (findPayout) and records it.
    console.error("release-transfers: payout made but not saved for payment", p.id);
    return false;
  }
  try {
    const charge = await stripe.charges.retrieve(p.charge_id!);
    if (await hasOpenDispute(charge)) {
      const row = p as unknown as LockedRow;
      const taken = await takeBackShare(stripe, row, await lockedNetCents(stripe, row, charge), `lk-dispute-late-${p.id}`);
      await adminClient.from("payments")
        .update({ transfer_status: "reversed", updated_at: new Date().toISOString() })
        .eq("id", p.id).eq("transfer_status", "transferred");
      await audit("payment.dispute_share_taken_back", p.id, { amount_cents: taken, found_at: "payout_created" });
      await syncLockedReversed(stripe, adminClient, { ...row, teacher_amount_cents: p.teacher_amount_cents });
    }
  } catch (err) {
    // The dispute webhook takes the share back as well (it handles 'transferred').
    console.error("release-transfers: post-payout dispute check failed for payment", p.id, errorCode(err));
  }
  return true;
}

// ---- Transition: a separate-flow transfer to an account on manual payouts ----
// Such a transfer would sit in the teacher's balance for good, so it is paid out
// too. A teacher on a normal (automatic) schedule is not touched: only the one
// account read happens. A failure marks the row payout_failure_code = 'payout_owed'
// (the column is free on these rows until a payout fails) and payoutOwedSweep
// retries it, for 3 days, whenever the balance is still settling. It never pays a
// transfer once the account has made an AUTOMATIC payout since the transfer (the old
// schedule has then probably paid it already): that row is closed as 'payout_auto_paid'.
async function payOutOldFlowShare(paymentId: string, accountId: string, transferId: string, _sessionId: string | null) {
  const clearOwed = () => adminClient.from("payments")
    .update({ payout_failure_code: null, updated_at: new Date().toISOString() })
    .eq("id", paymentId).eq("payout_failure_code", "payout_owed");
  try {
    const account = await stripe.accounts.retrieve(accountId);
    if (account.settings?.payouts?.schedule?.interval !== "manual") { await clearOwed(); return; }
    const t = await stripe.transfers.retrieve(transferId);
    const net = t.amount - t.amount_reversed;
    if (net <= 0) { await clearOwed(); return; }
    // Already paid by the old automatic schedule? Any automatic payout (not failed or
    // cancelled) made on the account since this transfer counts as "yes": on the side of
    // NOT paying a second time. 'payout_auto_paid' (not null) also keeps
    // markOldFlowPayoutsOwed from marking the row again.
    const { data: self } = await adminClient.from("payments").select("transferred_at").eq("id", paymentId).maybeSingle();
    if (self?.transferred_at) {
      const since = Math.floor(new Date(self.transferred_at).getTime() / 1000);
      const recent = await stripe.payouts.list({ limit: 100, created: { gte: since } }, { stripeAccount: accountId });
      if (recent.data.some((x) => x.automatic === true && x.status !== "failed" && x.status !== "canceled")) {
        await adminClient.from("payments")
          .update({ payout_failure_code: "payout_auto_paid", updated_at: new Date().toISOString() })
          .eq("id", paymentId);
        await audit("payment.payout_already_automatic", paymentId, { reason: "automatic_payout_since_transfer" });
        return;
      }
    }
    // Never pay out money that isn't this transfer's: only what the balance holds
    // beyond the locked-flow shares still waiting for release. Short of that (the
    // funds are still settling, or this transfer was already paid out by the old
    // automatic schedule) = not yet: leave the row marked, the sweep tries again.
    const balance = await stripe.balance.retrieve({}, { stripeAccount: accountId });
    const available = balance.available.filter((b) => b.currency === t.currency).reduce((sum, b) => sum + b.amount, 0);
    if (available - await lockedReservedCents(adminClient, accountId) < net) {
      await adminClient.from("payments")
        .update({ payout_failure_code: "payout_owed", updated_at: new Date().toISOString() })
        .eq("id", paymentId);
      return;
    }
    const payout = await stripe.payouts.create(
      { amount: net, currency: t.currency, metadata: { payment_id: paymentId, kind: "separate_transfer" } },
      { stripeAccount: accountId, idempotencyKey: `sep-payout-${paymentId}-${net}` },
    );
    await adminClient.from("payments")
      .update({
        payout_id: payout.id,
        payout_status: payout.status,
        payout_arrival_at: payout.arrival_date ? new Date(payout.arrival_date * 1000).toISOString() : null,
        payout_failure_code: null,
        updated_at: new Date().toISOString(),
      })
      .eq("id", paymentId);
  } catch (err) {
    console.error("release-transfers: payout of a separate transfer failed for payment", paymentId, errorCode(err));
    await adminClient.from("payments")
      .update({ payout_failure_code: "payout_owed", updated_at: new Date().toISOString() })
      .eq("id", paymentId);
  }
}

async function payoutOwedSweep() {
  const { data: rows } = await adminClient
    .from("payments")
    .select("id, teacher_account_id, transfer_id, transferred_at")
    .eq("charge_flow", "separate")
    .eq("payout_failure_code", "payout_owed")
    .is("payout_id", null)
    .in("transfer_status", ["transferred", "partially_reversed"])
    .not("transfer_id", "is", null)
    .lt("updated_at", new Date(Date.now() - 15 * 60 * 1000).toISOString())
    .order("updated_at", { ascending: true })
    .limit(10);
  for (const r of rows ?? []) {
    if (r.transferred_at && Date.now() - new Date(r.transferred_at).getTime() > 3 * 24 * 60 * 60 * 1000) {
      await adminClient.from("payments").update({ payout_failure_code: "payout_gave_up", updated_at: new Date().toISOString() }).eq("id", r.id);
      await audit("payment.payout_gave_up", r.id, { reason: "owed_over_3_days" });
      continue;
    }
    await payOutOldFlowShare(r.id, r.teacher_account_id, r.transfer_id, null);
  }
}

// true / false, or null when the database could not be read (never a reason
// to hold: the caller re-queues).
async function teacherCountryOpen(teacherId: string | null): Promise<boolean | null> {
  if (!teacherId) return false;
  const { data: c, error: cError } = await adminClient.from("teacher_compliance").select("establishment_country").eq("profile_id", teacherId).maybeSingle();
  if (cError) return null;
  if (!c?.establishment_country) return false;
  const { data: country, error: kError } = await adminClient.from("countries").select("teacher_paid_lessons_enabled").eq("iso2", c.establishment_country).maybeSingle();
  if (kError) return null;
  return country?.teacher_paid_lessons_enabled === true;
}

// true / false, or null when the database could not be read. The account
// Stripe can pay: teacher_payout_accounts.payout_status is kept current by the
// connected-account webhook and stripe-connect-status. No row = not payable.
async function payoutReady(accountId: string | null): Promise<boolean | null> {
  if (!accountId) return false;
  const { data, error } = await adminClient.from("teacher_payout_accounts").select("payout_status").eq("stripe_account_id", accountId).maybeSingle();
  if (error) return null;
  return data?.payout_status === "ready";
}

// Payouts held only because the teacher's country was closed go back in the
// queue as soon as the country re-opens (owner decision 2026-11-29). They are
// released at once, and processOne re-checks the lesson, the charge and the
// country again before paying. Holds for any other reason stay for an admin.
async function resumeCountryHolds(): Promise<void> {
  const { data: held, error } = await adminClient
    .from("payments")
    .select("id, teacher_profile_id, teacher_account_id")
    .eq("kind", "lesson")
    .eq("transfer_status", "held")
    .eq("last_transfer_error", "country_closed")
    .order("updated_at", { ascending: true })
    .limit(20);
  if (error) { console.error("release-transfers: country-hold select failed"); return; }
  for (const h of (held ?? []) as { id: string; teacher_profile_id: string | null; teacher_account_id: string | null }[]) {
    const open = await teacherCountryOpen(h.teacher_profile_id);
    if (open !== true) continue; // still closed, or unreadable: try again next run
    // Also needs a payable account, else processOne would only re-hold it as
    // payout_not_ready; it stays here until both are true.
    if ((await payoutReady(h.teacher_account_id)) !== true) continue;
    const { data: moved } = await adminClient.from("payments")
      .update({ transfer_status: "scheduled", release_at: new Date().toISOString(), last_transfer_error: null, updated_at: new Date().toISOString() })
      .eq("id", h.id).eq("transfer_status", "held").eq("last_transfer_error", "country_closed")
      .select("id");
    if (moved?.length) await audit("payment.transfer_resumed_country", h.id, { reason: "country_reopened" });
  }
}

// Payouts held because Stripe can't pay the teacher's account (restricted,
// verification failed, country dropped by Stripe) go back in the queue once the
// account is 'ready' again AND the country rule passes. processOne re-checks
// everything before paying.
async function resumePayoutHolds(): Promise<void> {
  const { data: held, error } = await adminClient
    .from("payments")
    .select("id, teacher_profile_id, teacher_account_id")
    .eq("kind", "lesson")
    .eq("transfer_status", "held")
    .eq("last_transfer_error", "payout_not_ready")
    .order("updated_at", { ascending: true })
    .limit(20);
  if (error) { console.error("release-transfers: payout-hold select failed"); return; }
  for (const h of (held ?? []) as { id: string; teacher_profile_id: string | null; teacher_account_id: string | null }[]) {
    if ((await payoutReady(h.teacher_account_id)) !== true) continue;
    if ((await teacherCountryOpen(h.teacher_profile_id)) !== true) continue;
    const { data: moved } = await adminClient.from("payments")
      .update({ transfer_status: "scheduled", release_at: new Date().toISOString(), last_transfer_error: null, updated_at: new Date().toISOString() })
      .eq("id", h.id).eq("transfer_status", "held").eq("last_transfer_error", "payout_not_ready")
      .select("id");
    if (moved?.length) await audit("payment.transfer_resumed_payout", h.id, { reason: "payout_ready_again" });
  }
}

async function processOne(p: Payment): Promise<Outcome> {
  // 1. Claim.
  const { data: claimed, error: claimError } = await adminClient
    .from("payments")
    .update({ transfer_status: "processing", updated_at: new Date().toISOString() })
    .eq("id", p.id)
    .eq("transfer_status", "scheduled")
    .select("id")
    .maybeSingle();
  if (claimError || !claimed) return "skipped";

  try {
    if (!p.charge_id || !p.teacher_account_id || !p.lesson_session_id) return await hold(p, "missing_charge");

    // 2. Already transferred by an earlier run that died before saving? Checked
    // first, before any hold or zero-amount exit, so such a transfer is always
    // recorded (and reversed if the payment was refunded meanwhile).
    // A locked row has no separate transfer to find: the equivalent is a payout
    // for this payment that already exists on the teacher's account.
    const locked = p.charge_flow === "locked";
    if (locked) {
      // The destination transfer may not be recorded yet (Stripe makes it seconds after
      // the payment): fetch it, or try again in 5 minutes. No money moves without it.
      const tid = await lockedTransferIdFor(stripe, adminClient, p as unknown as { id: string; transfer_id: string | null; charge_id: string | null });
      if (!tid) return await release(p, new Date(Date.now() + 5 * 60 * 1000));
      p.transfer_id = tid;
      const existing = await findPayout(p);
      if (existing) return (await recordPayout(p, existing)) ? "released" : "skipped";
    }
    const found = locked ? { live: null, reversedCount: 0 } : await findTransfer(p);
    if (found.live) return (await recordTransfer(p, found.live)) ? "released" : "skipped";

    // 3. The lesson, as it is right now.
    const { data: lesson, error: lessonError } = await adminClient.from("lesson_sessions")
      .select("status, session_date, session_time").eq("id", p.lesson_session_id).maybeSingle();
    // A read error is not a reason to hold: try again in 5 minutes.
    if (lessonError) return await release(p, new Date(Date.now() + 5 * 60 * 1000));
    if (!lesson) return await hold(p, "no_session");

    // A no-show the teacher contested (no_show_claim: "I was there"; no_show_disputed:
    // the teacher had said the learner was absent), which an admin resolved in the
    // teacher's favour, is paid like a confirmed lesson. Any other no_show (claim still
    // open, learner right, a legacy report) stays held.
    let disputeWon = false;
    if (lesson.status === "no_show") {
      const { data: won, error: wonError } = await adminClient.from("session_reviews")
        .select("id").eq("lesson_session_id", p.lesson_session_id)
        .in("kind", ["no_show_disputed", "no_show_claim"]).eq("status", "resolved").eq("outcome", "teacher_right")
        .limit(1);
      if (wonError) return await release(p, new Date(Date.now() + 5 * 60 * 1000));
      if (!won || won.length === 0) return await hold(p, "session_no_show");
      disputeWon = true;
    }
    if (lesson.status === "cancelled") {
      // Only a learner's late cancellation leaves money that is the teacher's.
      const { count, error: eventError } = await adminClient
        .from("cancellation_events")
        .select("id", { count: "exact", head: true })
        .eq("session_id", p.lesson_session_id)
        .eq("kind", "late_cancel");
      if (eventError) return await release(p, new Date(Date.now() + 5 * 60 * 1000));
      if (!count) return await hold(p, "session_cancelled");
    } else if (lesson.status !== "confirmed" && !disputeWon) {
      // A paid session being rescheduled (proposal pending): wait an hour, but
      // not forever. (A learner's suggestion lapses at the original start, see
      // lapseStaleCounters; this is what is left: teacher-proposed moves and rows
      // without a readable original.) More than 7 days past the ORIGINAL start (frozen at
      // payment) it needs an admin; it is never paid automatically.
      const originalStartMs = p.lesson_start_at
        ? new Date(p.lesson_start_at).getTime()
        : parisWallClockToUtc(lesson.session_date, lesson.session_time).getTime();
      if (!Number.isFinite(originalStartMs)) return await hold(p, "bad_session_time");
      if (Date.now() > originalStartMs + 7 * 24 * 60 * 60 * 1000) {
        return await hold(p, "proposal_stale", "payment.proposal_stale");
      }
      return await release(p, new Date(Date.now() + 60 * 60 * 1000));
    }

    // Due = the latest of: release_at, the start frozen at payment + 48 h 10 min, the
    // live start + 48 h 10 min. A reschedule can only delay a payout. Anything that
    // isn't a finite number fails closed.
    const liveDueMs = parisWallClockToUtc(lesson.session_date, lesson.session_time).getTime() + RELEASE_DELAY_MS;
    const frozenDueMs = p.lesson_start_at ? new Date(p.lesson_start_at).getTime() + RELEASE_DELAY_MS : 0;
    const releaseAtMs = p.release_at ? new Date(p.release_at).getTime() : 0;
    const dueMs = Math.max(releaseAtMs, frozenDueMs, liveDueMs);
    if (!Number.isFinite(liveDueMs) || !Number.isFinite(dueMs)) return await hold(p, "bad_session_time");
    if (!(dueMs <= Date.now())) return await release(p, new Date(dueMs));

    // 4. Stripe's figures for the charge.
    const charge = await stripe.charges.retrieve(p.charge_id);
    if (await hasOpenDispute(charge)) return await hold(p, "dispute_open");
    // Safety net: a fraud warning that reached the row too late to freeze it
    // still stops the payout, unless an admin released it after the warning.
    const warnings = await stripe.radar.earlyFraudWarnings.list({ charge: charge.id, limit: 10 });
    if (warnings.data.length) {
      const newestMs = Math.max(...warnings.data.map((w) => w.created)) * 1000;
      const { data: adminRelease, error: releaseError } = await adminClient.from("admin_audit_log")
        .select("id")
        .eq("action", "payment.admin_release").eq("entity", "payments").eq("entity_id", p.id)
        .gt("created_at", new Date(newestMs).toISOString())
        .limit(1);
      if (releaseError) return await release(p, new Date(Date.now() + 5 * 60 * 1000));
      if (!adminRelease?.length) return await hold(p, "early_fraud_warning", "payment.early_fraud_warning");
    }
    // Locked: what the teacher really holds for this payment, from Stripe.
    // Capped at the teacher's entitlement after refunds: a refund whose share could not
    // be reversed (held 'refund_reversal_failed') leaves more on the teacher's account
    // than they are owed, and that excess must never be paid out.
    const amount = locked
      ? Math.min(await lockedNetCents(stripe, p as unknown as LockedRow, charge), entitledCents(p, charge.amount_refunded))
      : p.teacher_amount_cents - share(p.teacher_amount_cents, p.gross_amount_cents, charge.amount_refunded);
    if (amount <= 0) {
      await adminClient.from("payments")
        .update({ transfer_status: "not_applicable", updated_at: new Date().toISOString() })
        .eq("id", p.id).eq("transfer_status", "processing");
      return "skipped";
    }

    // The teacher's country can be closed after booking.
    const countryOpen = await teacherCountryOpen(p.teacher_profile_id);
    if (countryOpen === null) return await release(p, new Date(Date.now() + 5 * 60 * 1000));
    if (!countryOpen) return await hold(p, "country_closed", "payment.transfer_blocked_country");

    // Stripe must be able to pay the account. Checked after the country so a
    // payment has one hold reason; each resume needs both conditions true.
    const ready = await payoutReady(p.teacher_account_id);
    if (ready === null) return await release(p, new Date(Date.now() + 5 * 60 * 1000));
    if (!ready) return await hold(p, "payout_not_ready", "payment.transfer_blocked_payout");

    // 5a. Locked flow: release = a payout from the teacher's own balance.
    if (locked) {
      // Same key = same payout (a crash before the save, a stuck-claim recovery).
      // The previous payout id is in it: a payout that failed must not replay.
      const payout = await stripe.payouts.create(
        {
          amount,
          currency: p.currency || "eur",
          metadata: { payment_id: p.id, session_id: p.lesson_session_id },
        },
        { stripeAccount: p.teacher_account_id, idempotencyKey: `payout-${p.id}-${p.transfer_attempts}-${amount}-${p.payout_id ?? "first"}` },
      );
      return (await recordPayout(p, payout)) ? "released" : "skipped";
    }

    // 5. Pay. The key carries the attempt number and amount: Stripe caches an
    // error under a key for 24 h and rejects the same key with other params, so
    // a retry needs a fresh one. The same attempt replayed (a crash before the
    // save) reuses it. The metadata lookup above remains the double-pay guard;
    // a re-queue after a fully reversed transfer adds -r<n>.
    // Never for a locked row: its share is already on the teacher's account.
    if (p.charge_flow === "locked") throw new Error("locked payment reached the transfer path");
    const transfer = await stripe.transfers.create(
      {
        amount,
        currency: p.currency || "eur",
        destination: p.teacher_account_id,
        source_transaction: p.charge_id,
        transfer_group: `lesson_${p.lesson_session_id}`,
        metadata: { payment_id: p.id, session_id: p.lesson_session_id },
      },
      { idempotencyKey: `transfer-${p.id}-${p.transfer_attempts}-${amount}${found.reversedCount ? `-r${found.reversedCount}` : ""}` },
    );
    // Records it, then reverses anything that happened while it was in flight.
    await recordTransfer(p, transfer);
    // Teacher on manual payouts (the locked-flow transition): the transfer would
    // sit in their balance for good, so pay it out too.
    await payOutOldFlowShare(p.id, p.teacher_account_id, transfer.id, p.lesson_session_id);
    return "released";
  } catch (err) {
    const code = errorCode(err);
    console.error("release-transfers: attempt failed for payment", p.id, code);
    try {
      return await recordFailure(p, code);
    } catch {
      return "failed";
    }
  }
}

// A row the sweeps below can't resolve this time: move it to the back of the
// queue (updated_at) so it can't starve newer ones, count the skip in
// transfer_attempts, and hand it to an admin after 5.
async function bumpSkip(r: { id: string; transfer_attempts: number | null }, fromStatus: string, reason: string) {
  const n = (r.transfer_attempts ?? 0) + 1;
  if (n >= 5) {
    await adminClient.from("payments")
      .update({ transfer_status: "held", transfer_attempts: n, updated_at: new Date().toISOString() })
      .eq("id", r.id).eq("transfer_status", fromStatus);
    await audit("payment.transfer_blocked", r.id, { reason });
  } else {
    await adminClient.from("payments")
      .update({ transfer_attempts: n, updated_at: new Date().toISOString() })
      .eq("id", r.id).eq("transfer_status", fromStatus);
  }
}

// A run that died after claiming leaves 'processing' behind. Look for the
// transfer first (it may have been made), record it and reconcile; otherwise
// put the payment back in the queue. This also covers a payment refunded in
// full in between, which the due-selection below no longer returns.
async function recoverStuck() {
  const { data: stuck } = await adminClient
    .from("payments")
    .select(PAYMENT_COLUMNS)
    .eq("transfer_status", "processing")
    .lt("updated_at", new Date(Date.now() - STUCK_AFTER_MS).toISOString())
    .order("updated_at", { ascending: true })
    .limit(20);
  for (const p of (stuck ?? []) as Payment[]) {
    // Locked: back to the queue; processOne looks for an existing payout first.
    if (p.charge_flow === "locked") {
      await adminClient.from("payments")
        .update({ transfer_status: "scheduled", updated_at: new Date().toISOString() })
        .eq("id", p.id).eq("transfer_status", "processing");
      continue;
    }
    try {
      const found = p.lesson_session_id ? await findTransfer(p) : { live: null };
      if (found.live && p.charge_id) {
        await recordTransfer(p, found.live);
        continue;
      }
    } catch (err) {
      console.error("release-transfers: recovery lookup failed for payment", p.id, errorCode(err));
      // Stays 'processing'; updated_at moves, so it is looked at again in 10 minutes.
      await bumpSkip(p, "processing", "recovery_unresolved");
      continue;
    }
    await adminClient.from("payments")
      .update({ transfer_status: "scheduled", updated_at: new Date().toISOString() })
      .eq("id", p.id).eq("transfer_status", "processing");
  }
}

// New-flow payments that are paid but never got scheduled (the webhook ran old
// code, or failed after marking them paid). Scheduled exactly as the webhook's
// scheduleTransfer does: charge_id, lesson_start_at, release_at.
async function scheduleMissed() {
  const { data: rows } = await adminClient
    .from("payments")
    .select("id, lesson_session_id, payment_intent_id, transfer_attempts")
    .eq("kind", "lesson")
    .eq("transfer_status", "none")
    .not("teacher_account_id", "is", null)
    // A locked-flow row is scheduled by the webhook alone (it also stores the
    // destination transfer); it is never rescued here.
    .eq("charge_flow", "separate")
    .in("status", ["paid", "partially_refunded"])
    .lt("created_at", new Date(Date.now() - STUCK_AFTER_MS).toISOString())
    .order("updated_at", { ascending: true })
    .limit(20);
  for (const r of rows ?? []) {
    try {
      if (!r.payment_intent_id) { await bumpSkip(r, "none", "schedule_unresolved"); continue; }
      const intent = await stripe.paymentIntents.retrieve(r.payment_intent_id);
      const chargeId = typeof intent.latest_charge === "string" ? intent.latest_charge : intent.latest_charge?.id;
      if (!chargeId) { await bumpSkip(r, "none", "schedule_unresolved"); continue; }
      const { data: lesson } = r.lesson_session_id
        ? await adminClient.from("lesson_sessions").select("session_date, session_time").eq("id", r.lesson_session_id).maybeSingle()
        : { data: null };
      const startMs = lesson ? parisWallClockToUtc(lesson.session_date, lesson.session_time).getTime() : NaN;
      if (!Number.isFinite(startMs)) {
        await adminClient.from("payments").update({ charge_id: chargeId, transfer_status: "held", updated_at: new Date().toISOString() })
          .eq("id", r.id).eq("transfer_status", "none");
        await audit("payment.transfer_blocked", r.id, { reason: lesson ? "bad_session_time" : "no_session" });
        continue;
      }
      await adminClient.from("payments")
        .update({
          charge_id: chargeId,
          transfer_status: "scheduled",
          release_at: new Date(startMs + RELEASE_DELAY_MS).toISOString(),
          lesson_start_at: new Date(startMs).toISOString(),
          updated_at: new Date().toISOString(),
        })
        .eq("id", r.id).eq("transfer_status", "none");
    } catch (err) {
      console.error("release-transfers: scheduling a missed payment failed", r.id, errorCode(err));
      await bumpSkip(r, "none", "schedule_unresolved");
    }
  }
}

// Reversals that failed earlier (refund / dispute after the payout) are
// retried with a backoff, from Stripe's current figures.
async function retryReversals(): Promise<number> {
  const { data: rows } = await adminClient
    .from("payments")
    .select("id, transfer_id, charge_id, teacher_amount_cents, gross_amount_cents, reversal_attempts, updated_at")
    .eq("last_transfer_error", "reversal_failed")
    .in("transfer_status", ["transferred", "partially_reversed"])
    .not("transfer_id", "is", null)
    .not("charge_id", "is", null)
    .order("updated_at", { ascending: true })
    .limit(REVERSAL_SWEEP);
  let done = 0;
  for (const r of rows ?? []) {
    if (r.reversal_attempts >= REVERSAL_MAX_ATTEMPTS) continue;
    const waitMin = REVERSAL_BACKOFF_MIN[Math.min(r.reversal_attempts, REVERSAL_BACKOFF_MIN.length - 1)];
    if (Date.now() - new Date(r.updated_at).getTime() < waitMin * 60 * 1000) continue;
    try {
      await adminClient.from("payments")
        .update({ reversal_attempts: r.reversal_attempts + 1, updated_at: new Date().toISOString() })
        .eq("id", r.id);
      const charge = await stripe.charges.retrieve(r.charge_id);
      await syncTransferReversal(r, { ...(await reversalOpts(charge)), attempt: r.reversal_attempts + 1 });
      done++;
    } catch (err) {
      console.error("release-transfers: reversal retry failed for payment", r.id, errorCode(err));
    }
  }
  return done;
}

// Locked flow only: tell the learner, once, that payment is open for a lesson
// accepted further ahead than the payment window (stripe-checkout refuses it
// until start - window_days). Piggybacks on this every-minute run: the same
// shared code formats the date and writes the chat message the other automatic
// notices use (cancel-session), no second cron. Never throws into the run.
//
// The first writer wins: payment_window_notified_at is set first, with a
// conditional update, and the message follows, so two overlapping runs can't
// send two. If the message fails the mark is cleared again (retried next run).
// Only sessions whose window opened in the last 3 days are looked at: after a
// switch to 'locked', lessons whose window was already open are not announced.
// A session touched after its window opened was confirmed inside the window (the
// learner went straight to Checkout), so it is marked without a message.
async function notifyPaymentWindows(): Promise<void> {
  const flow = await readChargeFlow(adminClient);
  if (flow.mode !== "locked") return;
  const DAY = 24 * 60 * 60 * 1000;
  const nowMs = Date.now();
  const { data: rows, error } = await adminClient
    .from("lesson_sessions")
    .select("id, teacher_id, learner_id, session_date, session_time, updated_at")
    .eq("status", "confirmed")
    .eq("paid", false)
    .is("payment_window_notified_at", null)
    // A priced lesson that can still be paid (payment_due_at is null for free ones).
    .not("payment_due_at", "is", null)
    .gt("payment_due_at", new Date(nowMs).toISOString())
    .gte("session_date", new Date(nowMs + (flow.windowDays - 3) * DAY).toISOString().slice(0, 10))
    .lte("session_date", new Date(nowMs + (flow.windowDays + 1) * DAY).toISOString().slice(0, 10))
    .order("session_date", { ascending: true })
    .limit(50);
  if (error) { console.error("release-transfers: payment-window select failed"); return; }
  for (const r of rows ?? []) {
    const startMs = parisWallClockToUtc(r.session_date, r.session_time).getTime();
    const opensMs = startMs - flow.windowDays * DAY;
    if (!Number.isFinite(opensMs) || opensMs > nowMs || opensMs < nowMs - 3 * DAY) continue;
    const confirmedInWindow = !!r.updated_at && Date.parse(r.updated_at) >= opensMs;
    const { data: claimed } = await adminClient.from("lesson_sessions")
      .update({ payment_window_notified_at: new Date().toISOString() })
      .eq("id", r.id).is("payment_window_notified_at", null)
      .select("id");
    if (!claimed?.length || confirmedInWindow) continue;
    const { error: sendError } = await adminClient.from("direct_messages").insert({
      sender_id: r.teacher_id,
      recipient_id: r.learner_id,
      body: `Payment is now open for your lesson on ${formatLessonDate(r.session_date, r.session_time)}. Open your Sessions to pay and secure it.`,
    });
    if (sendError) {
      console.error("release-transfers: payment-window message failed for session", r.id);
      await adminClient.from("lesson_sessions").update({ payment_window_notified_at: null }).eq("id", r.id);
    }
  }
}

// A learner's suggested new time on a PAID lesson that nobody agreed to before the ORIGINAL
// start lapses: the booking goes back to its original time (owner decision, security audit
// M3). The database function does the validated restore (service role only); here the two
// people get one message each run per lesson. Never throws into the run; a failed message
// is only logged (the restore itself is already saved).
async function lapseStaleCounters(): Promise<void> {
  const { data, error } = await adminClient.rpc("lapse_stale_counter_proposals");
  if (error) { console.error("release-transfers: counter lapse failed", error.message); return; }
  for (const r of (data ?? []) as { session_id: string; teacher_id: string | null; learner_id: string | null; session_date: string; session_time: string }[]) {
    if (!r.teacher_id || !r.learner_id) continue;
    const { error: sendError } = await adminClient.from("direct_messages").insert({
      sender_id: r.teacher_id,
      recipient_id: r.learner_id,
      body: `The new time suggested for the lesson on ${formatLessonDate(r.session_date, r.session_time)} was not agreed before it started, so the lesson stayed at its original time.`,
    });
    if (sendError) console.error("release-transfers: lapse message failed for session", r.session_id);
  }
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });

  const secret = req.headers.get("x-cron-secret") ?? "";
  const { data: ok, error: secretError } = await adminClient.rpc("check_release_secret", { p: secret });
  if (secretError) {
    console.error("release-transfers: secret check failed");
    return json({ error: "server_error" }, 500);
  }
  if (ok !== true) return json({ error: "forbidden" }, 403);

  const startedAt = Date.now();
  const counts = { released: 0, failed: 0, skipped: 0, reversals: 0 };

  try {
    await recoverStuck();
    try { await lapseStaleCounters(); } catch (err) { console.error("release-transfers: counter lapse crashed", errorCode(err)); }
    await scheduleMissed();
    await resumeCountryHolds();
    await resumePayoutHolds();

    const { data: due, error: dueError } = await adminClient
      .from("payments")
      .select(PAYMENT_COLUMNS)
      .eq("kind", "lesson")
      .eq("transfer_status", "scheduled")
      .lte("release_at", new Date().toISOString())
      .in("status", ["paid", "partially_refunded"])
      .order("release_at", { ascending: true })
      .limit(BATCH);
    if (dueError) throw new Error("select failed");

    for (const p of (due ?? []) as Payment[]) {
      if (Date.now() - startedAt > RUN_BUDGET_MS) break; // the rest next minute
      const outcome = await processOne(p);
      counts[outcome]++;
    }

    if (Date.now() - startedAt <= RUN_BUDGET_MS) counts.reversals = await retryReversals();
    if (Date.now() - startedAt <= RUN_BUDGET_MS) {
      try { await payoutOwedSweep(); } catch (err) { console.error("release-transfers: payout sweep failed", errorCode(err)); }
      try { await notifyPaymentWindows(); } catch (err) { console.error("release-transfers: payment-window notices failed", errorCode(err)); }
    }
  } catch (err) {
    console.error("release-transfers failed", (err as Error)?.message);
    return json({ error: "server_error", ...counts }, 500);
  }

  return json(counts);
});
