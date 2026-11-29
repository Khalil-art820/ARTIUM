// One copy of the payout_status rule, imported by stripe-connect-status and
// stripe-webhook. 'ready' = Stripe can charge and pay out; release-transfers
// and stripe-checkout both rely on exactly this value.
export function payoutStatusesFor(account: {
  details_submitted?: boolean;
  charges_enabled?: boolean;
  payouts_enabled?: boolean;
  requirements?: { disabled_reason?: string | null } | null;
}) {
  const onboarding = account.details_submitted ? "complete" : "in_progress";
  const payout = account.charges_enabled && account.payouts_enabled ? "ready"
    : account.requirements?.disabled_reason ? "disabled"
    : account.details_submitted ? "pending"
    : "none";
  return { onboarding, payout };
}
