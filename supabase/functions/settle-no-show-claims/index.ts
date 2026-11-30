// Cron (every 10 minutes, pg_cron via pg_net, see migration 20261206000000) that
// closes no-show claims the teacher never answered and finishes any no-show
// decision whose money has not moved yet.
//
// Called by the database, never by the app, so there is no user JWT: deploy with
//   supabase functions deploy settle-no-show-claims --no-verify-jwt --yes
// The x-cron-secret header is the authentication: it is checked against the Vault
// secret 'release_transfers_secret' through check_release_secret(), exactly like
// release-transfers (same secret, same RPC).
//
// 1. Expire: a 'no_show_claim' still awaiting the teacher whose respond_by has passed is
//    closed with outcome learner_right (one guarded UPDATE per row, so a teacher reply at
//    the same moment, or a second run, wins or loses cleanly) and marked settlement 'pending'.
// 2. Settle: every review with settlement 'pending' (just expired, teacher admitted but the
//    refund failed, an admin decision interrupted) goes through settleReview(): the learner
//    is refunded in full and the teacher's transfer reversed, or a held payout is re-queued.
//    Idempotent (Stripe idempotency key + guarded updates); 5 failed tries -> 'needs_admin'.
//
// 3. Auto-close: close_stale_learner_absent() closes open learner_absent records whose lesson
//    started over 48 h 10 min ago with no learner report (status resolved, outcome null).
//
// Response: { expired, settled, failed, autoClosed } (counts only).
import Stripe from "https://esm.sh/stripe@14?target=deno";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { audit, settleReview } from "../_shared/noShowSettlement.ts";

const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY")!, {
  apiVersion: "2024-06-20",
  httpClient: Stripe.createFetchHttpClient(),
});

const adminClient = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
);

const BATCH = 25;
const RUN_BUDGET_MS = 100 * 1000;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });

  const secret = req.headers.get("x-cron-secret") ?? "";
  const { data: ok, error: secretError } = await adminClient.rpc("check_release_secret", { p: secret });
  if (secretError) {
    console.error("settle-no-show-claims: secret check failed");
    return json({ error: "server_error" }, 500);
  }
  if (ok !== true) return json({ error: "forbidden" }, 403);

  const startedAt = Date.now();
  const counts = { expired: 0, settled: 0, failed: 0, autoClosed: 0 };

  try {
    // 1. Claims nobody answered in time.
    const nowIso = new Date().toISOString();
    const { data: due, error: dueError } = await adminClient
      .from("session_reviews")
      .select("id, lesson_session_id")
      .eq("kind", "no_show_claim")
      .eq("stage", "awaiting_teacher")
      .lte("respond_by", nowIso)
      .order("respond_by", { ascending: true })
      .limit(BATCH);
    if (dueError) throw new Error("expiry select failed");
    for (const r of due ?? []) {
      if (Date.now() - startedAt > RUN_BUDGET_MS) break;
      const { data: moved, error: moveError } = await adminClient
        .from("session_reviews")
        .update({
          status: "resolved", stage: "closed", outcome: "learner_right", resolved_at: new Date().toISOString(),
          resolution_note: "The teacher did not reply within 48 hours; the learner was refunded automatically.",
          settlement: "pending",
        })
        .eq("id", r.id)
        .eq("kind", "no_show_claim")
        .eq("stage", "awaiting_teacher")
        .lte("respond_by", nowIso)
        .select("id");
      if (moveError) { console.error("settle-no-show-claims: expiry update failed", r.id); counts.failed++; continue; }
      if (moved && moved.length > 0) {
        counts.expired++;
        await audit(adminClient, "session_review.auto_resolve_no_reply", "session_reviews", r.id, { lesson_session_id: r.lesson_session_id });
      }
    }

    // 1b. "Learner absent" records nobody answered within 48 h 10 min close themselves (no money).
    const { data: autoClosed, error: autoCloseError } = await adminClient.rpc("close_stale_learner_absent");
    if (autoCloseError) console.error("settle-no-show-claims: auto-close failed", autoCloseError.message);
    else counts.autoClosed = autoClosed ?? 0;

    // 2. Everything decided whose money hasn't moved.
    const { data: pending, error: pendingError } = await adminClient
      .from("session_reviews")
      .select("id")
      .eq("settlement", "pending")
      .order("resolved_at", { ascending: true })
      .limit(BATCH);
    if (pendingError) throw new Error("pending select failed");
    for (const r of pending ?? []) {
      if (Date.now() - startedAt > RUN_BUDGET_MS) break;
      try {
        const res = await settleReview(adminClient, stripe, r.id);
        if (res.settlement === "done") counts.settled++;
        else if (res.settlement === "needs_admin" || res.detail === "retry") counts.failed++;
      } catch (err) {
        console.error("settle-no-show-claims: settle failed", r.id, (err as Error)?.message);
        counts.failed++;
      }
    }
  } catch (err) {
    console.error("settle-no-show-claims failed", (err as Error)?.message);
    return json({ error: "server_error", ...counts }, 500);
  }

  return json(counts);
});
