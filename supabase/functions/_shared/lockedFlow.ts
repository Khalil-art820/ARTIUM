// Money arithmetic for LOCKED-flow payments (payments.charge_flow = 'locked'),
// shared by release-transfers, stripe-webhook and admin-payment-action.
//
// A locked payment is a destination charge with an application fee. Stripe
// moves the FULL charge amount to the teacher's account (one transfer, stored in
// payments.transfer_id) and then takes the application fee back from that
// account to Artium. So what the teacher really holds for a payment is
//
//   sum over the payment's transfers (amount - amount_reversed)
//     - (application fee - application fee refunded)
//
// "Transfers" = the destination-charge transfer plus any give-back transfer
// (after a won dispute, see giveBackShare). This is read from Stripe every time
// it matters (a payout amount, a take-back); the database's teacher_amount_cents
// is only used to say what the teacher is ENTITLED to after refunds.
//
// A refund made with reverse_transfer + refund_application_fee already takes the
// proportional share back from the teacher by itself. Nothing here reverses on
// top of it: callers compare the Stripe figure with the entitlement and move only
// the difference.
import type Stripe from "https://esm.sh/stripe@14?target=deno";
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

export type LockedRow = {
  id: string;
  teacher_account_id: string;
  transfer_id: string | null;
  lesson_session_id: string | null;
  charge_id: string | null;
};

// Rounding between Stripe's proportional split and ours can differ by a cent or
// two; never chase that with a reversal.
export const TOLERANCE_CENTS = 2;

// The destination transfer is created by Stripe a few seconds AFTER the charge
// succeeds (and after checkout.session.completed), so a locked row can exist for a
// moment with transfer_id null. This returns the row's transfer id, or finds it on
// the charge and stores it (only where still null), or null when Stripe has not
// made it yet. Every step that moves money calls this first and never moves any
// without an id: the arithmetic below throws on a missing one rather than count
// the teacher's share as 0.
export async function lockedTransferIdFor(
  stripe: Stripe, db: SupabaseClient, p: { id: string; transfer_id: string | null; charge_id: string | null },
): Promise<string | null> {
  if (p.transfer_id) return p.transfer_id;
  if (!p.charge_id) return null;
  const charge = await stripe.charges.retrieve(p.charge_id);
  const t = charge.transfer;
  const id = typeof t === "string" ? t : t?.id ?? null;
  if (!id) return null;
  await db.from("payments").update({ transfer_id: id, updated_at: new Date().toISOString() }).eq("id", p.id).is("transfer_id", null);
  return id;
}

// The destination transfer first, then give-back transfers made for this payment.
async function shareTransfers(stripe: Stripe, p: LockedRow): Promise<Stripe.Transfer[]> {
  if (!p.transfer_id) throw new Error("locked payment without destination transfer yet");
  const out: Stripe.Transfer[] = [];
  if (p.transfer_id) out.push(await stripe.transfers.retrieve(p.transfer_id));
  if (p.lesson_session_id) {
    const list = await stripe.transfers.list({ transfer_group: `lesson_${p.lesson_session_id}`, limit: 50 });
    for (const t of list.data) {
      const dest = typeof t.destination === "string" ? t.destination : t.destination?.id;
      if (t.id !== p.transfer_id && t.metadata?.payment_id === p.id && dest === p.teacher_account_id) out.push(t);
    }
  }
  return out;
}

// What Artium keeps of the application fee, i.e. what is still taken from the teacher.
async function feeRemainingCents(stripe: Stripe, charge: Stripe.Charge): Promise<number> {
  const fee = charge.application_fee;
  // The fee object appears a few seconds after the charge; until then the charge
  // already carries the amount (nothing can have been refunded from it yet).
  if (!fee) return Math.max(0, charge.application_fee_amount ?? 0);
  const f = typeof fee === "string" ? await stripe.applicationFees.retrieve(fee) : fee;
  return Math.max(0, f.amount - f.amount_refunded);
}

// The teacher's net share of this payment right now, as Stripe sees it.
export async function lockedNetCents(stripe: Stripe, p: LockedRow, chargeIn?: Stripe.Charge): Promise<number> {
  const charge = chargeIn ?? await stripe.charges.retrieve(p.charge_id!);
  const transfers = await shareTransfers(stripe, p);
  const held = transfers.reduce((s, t) => s + (t.amount - t.amount_reversed), 0);
  return Math.max(0, held - await feeRemainingCents(stripe, charge));
}

// What the teacher should end up with after `refundedCents` of refunds.
export function entitledCents(p: { teacher_amount_cents: number; gross_amount_cents: number }, refundedCents: number): number {
  if (p.gross_amount_cents <= 0) return 0;
  return Math.max(0, p.teacher_amount_cents - Math.round(p.teacher_amount_cents * refundedCents / p.gross_amount_cents));
}

// Takes `amount` back from the teacher's account to Artium's balance (transfer
// reversals, give-back transfers first so the original keeps its fee room).
// Returns what was actually reversed. The teacher's balance may go negative
// (Express: Artium is liable); that is accepted. Idempotent per `keyBase`.
export async function takeBackShare(stripe: Stripe, p: LockedRow, amount: number, keyBase: string): Promise<number> {
  if (amount <= 0) return 0;
  const transfers = (await shareTransfers(stripe, p)).reverse();
  let left = amount;
  for (const t of transfers) {
    const room = t.amount - t.amount_reversed;
    const take = Math.min(room, left);
    if (take <= 0) continue;
    await stripe.transfers.createReversal(
      t.id,
      { amount: take, metadata: { payment_id: p.id } },
      { idempotencyKey: `${keyBase}-${t.id}-${take}` },
    );
    left -= take;
    if (left <= 0) break;
  }
  return amount - left;
}

// Gives the teacher's share back (a won dispute): a new transfer tied to the
// charge, marked so shareTransfers finds it. Stripe's docs cap the sum of the
// transfers made from one source_transaction at the charge amount and say nothing
// about reversed amounts, so a give-back right after the original transfer was
// reversed may be refused. Then it is retried without source_transaction (paid
// from Artium's available balance). If that fails too the error is thrown for the
// caller to turn into a visible Admin state.
export async function giveBackShare(stripe: Stripe, p: LockedRow & { currency: string | null }, amount: number, key: string): Promise<void> {
  if (amount <= 0) return;
  const params = {
    amount,
    currency: p.currency || "eur",
    destination: p.teacher_account_id,
    transfer_group: `lesson_${p.lesson_session_id}`,
    metadata: { payment_id: p.id, session_id: p.lesson_session_id ?? "", kind: "giveback" },
  };
  try {
    await stripe.transfers.create({ ...params, source_transaction: p.charge_id! }, { idempotencyKey: key });
  } catch (err) {
    if (!isBusinessStripeError(err)) throw err;
    await stripe.transfers.create(params, { idempotencyKey: `${key}-nosrc` });
  }
}

// A Stripe refusal (invalid request, card, permission): retrying the same call
// won't help, so callers park the payment in a visible Admin state. Anything else
// (network, rate limit, Stripe 5xx) is worth a retry and is rethrown.
export function isBusinessStripeError(err: unknown): boolean {
  const type = (err as { type?: string })?.type;
  return type === "StripeInvalidRequestError" || type === "StripeCardError" || type === "StripePermissionError";
}

// What the teacher's account holds that is NOT theirs to pay out yet: the share of
// locked payments still waiting for release (database figures, net of refunds).
// An old-flow payout must never dip into this.
export async function lockedReservedCents(db: SupabaseClient, accountId: string): Promise<number> {
  const { data, error } = await db.from("payments")
    .select("teacher_amount_cents, gross_amount_cents, refunded_cents")
    .eq("teacher_account_id", accountId)
    .eq("charge_flow", "locked")
    .in("status", ["paid", "partially_refunded", "disputed"])
    .in("transfer_status", ["none", "scheduled", "processing", "held", "failed"]);
  if (error) throw new Error("reserved read failed");
  return (data ?? []).reduce((sum, r) => sum + Math.max(0,
    r.teacher_amount_cents - (r.gross_amount_cents > 0 ? Math.round(r.teacher_amount_cents * r.refunded_cents / r.gross_amount_cents) : 0)), 0);
}

// An account has just gone to manual payouts: separate-flow transfers made in the
// last 3 days may still be sitting in its balance (the old automatic schedule
// pays within a day or two, so older ones are gone). Mark them with the
// 'payout_owed' marker so release-transfers' sweep pays them out. The sweep
// pays only what the balance really holds beyond the locked shares, so a row
// that was already paid out automatically simply never finds the money and
// gives up after 14 days. Idempotent.
export async function markOldFlowPayoutsOwed(db: SupabaseClient, accountId: string) {
  await db.from("payments")
    .update({ payout_failure_code: "payout_owed", updated_at: new Date().toISOString() })
    .eq("teacher_account_id", accountId)
    .eq("charge_flow", "separate")
    .in("transfer_status", ["transferred", "partially_reversed"])
    .is("payout_id", null)
    .is("payout_failure_code", null)
    .gt("transferred_at", new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString());
}

// Keeps payments.transfer_reversed_cents true for a locked row, for the Admin and
// teacher screens: what has been taken back from the teacher = their original share
// (teacher_amount_cents) minus what they still hold for this payment, read from
// Stripe. Called after every money move on a locked row. Bookkeeping only: a failure
// is logged and never fails the step that already moved the money.
export async function syncLockedReversed(
  stripe: Stripe, db: SupabaseClient, p: LockedRow & { teacher_amount_cents: number },
): Promise<void> {
  try {
    const id = await lockedTransferIdFor(stripe, db, p);
    if (!id) return;
    const net = await lockedNetCents(stripe, { ...p, transfer_id: id });
    await db.from("payments")
      .update({ transfer_reversed_cents: Math.max(0, p.teacher_amount_cents - net), updated_at: new Date().toISOString() })
      .eq("id", p.id);
  } catch (err) {
    console.error("syncLockedReversed failed for payment", p.id, (err as { code?: string })?.code ?? "error");
  }
}

// A full refund of a locked payment before it was paid out: nothing will ever
// be paid (the refund's reverse_transfer already took the share back).
export async function markLockedFullyRefunded(db: SupabaseClient, paymentId: string) {
  await db.from("payments")
    .update({ transfer_status: "not_applicable", updated_at: new Date().toISOString() })
    .eq("id", paymentId).in("transfer_status", ["none", "scheduled", "held", "failed"]);
}
