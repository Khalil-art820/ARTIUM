// The on/off switch between the two ways a lesson is paid, read by every
// function that behaves differently in the "locked" flow.
//
// platform_settings row 'charge_flow', value {"mode":"separate"|"locked","window_days":30}:
//   separate  today's flow: a plain charge on Artium's account, release-transfers
//             transfers the teacher's share 48 h 10 min after the lesson starts.
//   locked    destination charge: the teacher's share lands at once in the
//             teacher's own Stripe balance (manual payouts keep it locked there)
//             and Artium pays it out after the same delay (release is a later phase).
//             A student can pay only from window_days before the lesson starts.
//
// The mode is decided per PAYMENT at checkout and stored on the row
// (payments.charge_flow); everything after that follows the row, not this switch.
// Any read problem (no row, bad value, database error) means 'separate', so the
// live flow never changes by accident.
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

export type ChargeFlow = { mode: "separate" | "locked"; windowDays: number };

export const DEFAULT_WINDOW_DAYS = 30;
// Stripe requires funds on a manual-payout account in France to be paid out
// within 90 days of the charge: the lesson (window) + the 48 h 10 min wait +
// the payout itself must fit, so the window is capped well below 90.
const MAX_WINDOW_DAYS = 80;

export async function readChargeFlow(adminClient: SupabaseClient): Promise<ChargeFlow> {
  try {
    const { data, error } = await adminClient
      .from("platform_settings")
      .select("value")
      .eq("key", "charge_flow")
      .maybeSingle();
    if (error) return { mode: "separate", windowDays: DEFAULT_WINDOW_DAYS };
    const v = (data?.value ?? {}) as { mode?: unknown; window_days?: unknown };
    const days = v.window_days;
    return {
      mode: v.mode === "locked" ? "locked" : "separate",
      windowDays: Number.isInteger(days) && (days as number) >= 1 && (days as number) <= MAX_WINDOW_DAYS
        ? (days as number)
        : DEFAULT_WINDOW_DAYS,
    };
  } catch {
    return { mode: "separate", windowDays: DEFAULT_WINDOW_DAYS };
  }
}
