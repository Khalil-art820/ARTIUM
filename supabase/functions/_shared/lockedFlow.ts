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

// The destination transfer first, then give-back transfers made for this payment.
async function shareTransfers(stripe: Stripe, p: LockedRow): Promise<Stripe.Transfer[]> {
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
  if (!fee) return 0;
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
// charge, marked so shareTransfers finds it.
export async function giveBackShare(stripe: Stripe, p: LockedRow & { currency: string | null }, amount: number, key: string): Promise<void> {
  if (amount <= 0) return;
  await stripe.transfers.create(
    {
      amount,
      currency: p.currency || "eur",
      destination: p.teacher_account_id,
      source_transaction: p.charge_id!,
      transfer_group: `lesson_${p.lesson_session_id}`,
      metadata: { payment_id: p.id, session_id: p.lesson_session_id ?? "", kind: "giveback" },
    },
    { idempotencyKey: key },
  );
}

// A full refund of a locked payment before it was paid out: nothing will ever
// be paid (the refund's reverse_transfer already took the share back).
export async function markLockedFullyRefunded(db: SupabaseClient, paymentId: string) {
  await db.from("payments")
    .update({ transfer_status: "not_applicable", updated_at: new Date().toISOString() })
    .eq("id", paymentId).in("transfer_status", ["none", "scheduled", "held", "failed"]);
}
