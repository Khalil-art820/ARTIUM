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
//                    characters), stored in the audit entry. A LOCKED-flow payment
//                    (charge_flow 'locked') holds the teacher's share on the
//                    teacher's own Stripe account: the share is first reversed back
//                    to Artium (audit 'payment.admin_close_share_taken_back'), and
//                    the row is closed only if that worked.
//   (locked flow)    release: unchanged (held / failed -> scheduled, release-transfers
//                    then PAYS OUT from the teacher's balance); refund: reverse_transfer
//                    + refund_application_fee, like the old destination flow.
//   withdraw_summary POST { action: 'withdraw_summary' } (no payment_id). Read-only, no audit row.
//                    Response { ok, action, currency: 'eur', available_cents, pending_cents (platform
//                    Stripe balance, eur), owed_cents, owed_count (separate-flow lessons, status paid /
//                    partially_refunded / disputed, transfer_status none / scheduled / processing /
//                    held / failed: gross - refunded, still refundable or payable to the teacher),
//                    Locked-flow payments are NOT counted as owed: their money is on the teacher's
//                    own Stripe account, not in Artium's balance.
//                    cushion_cents (platform_settings 'withdraw_cushion_cents', {"cents": n},
//                    default 0 when the row is missing or invalid; set it when going live) is kept back from the safe amount:
//                    safe_cents = max(0, min(available, available + pending - owed - cushion)),
//                    old_locked: locked payments whose charge is older than 75 days and not
//                    yet paid out (Stripe's 90-day limit): [{ payment_id, teacher_name, created_at, age_days,
//                    transfer_status, last_transfer_error, amount_cents }] (max 50),
//                    short_cents = max(0, owed - (available + pending)),
//                    payout_interval: the platform's payout schedule or null if unreadable }.
//                    Balance or DB read failure -> server_error (500).
//   set_payout_schedule  POST { action: 'set_payout_schedule', interval: 'manual' | 'daily' } (no
//                    payment_id). Sets the payout schedule of EVERY teacher connected account
//                    (teacher_payout_accounts.stripe_account_id) through the Stripe API: 'manual' for the
//                    locked flow (the teacher's share stays on their Stripe balance until Artium pays it
//                    out), 'daily' to go back. Safe to repeat. Audit 'payout_schedule.set' (entity
//                    'teacher_payout_accounts', entity id 'all') is written BEFORE any account is touched;
//                    the per-account outcome follows as 'payout_schedule.set_result' (best effort).
//                    Response { ok, action, interval, total, updated, failed, results: [{ account_id,
//                    ok, error? }] } where error is a Stripe error code (never Stripe's text). One
//                    account failing never stops the others. invalid_interval (400) for anything else.
//                    'daily' would let an account pay its WHOLE balance out by itself, locked-flow
//                    shares included, so it is refused per account (error 'locked_money_waiting',
//                    counted in `refused`) while a locked payment (paid / partially refunded /
//                    disputed) of that account is still unpaid (transfer_status none, scheduled,
//                    processing, held, failed), unless the request carries { force: true }.
//                    Going to 'manual' also marks that account's separate-flow transfers of the
//                    last 3 days that have no payout yet, so release-transfers pays them out.
//   evidence_url     POST { action: 'evidence_url', review_id, path } (no payment_id). Path must be
//                    {review_id}/{uploader_id}/{uuid}.{ext} of THAT review (else invalid_path, 400).
//                    Audit 'dispute.evidence_viewed' is written BEFORE signing. Response { url }:
//                    300 s signed URL. Errors: review_not_found (404), not_found (404, no such file).
//   resolve_review   POST { action: 'resolve_review', review_id, note, outcome?, public_reason? } (no payment_id).
//                    public_reason (optional, <= 500, else invalid_public_reason 400) is stored on the
//                    review and readable by both parties; note stays private.
//                    note 1..500 characters. outcome 'teacher_right' | 'learner_right'
//                    is REQUIRED for kinds no_show_claim, no_show_contest and no_show_disputed
//                    (else outcome_required, 400); optional for learner_absent.
//                    Audit 'session_review.resolve' (entity 'session_reviews') is
//                    written first, then the SQL function resolve_session_review does the
//                    bookkeeping in one transaction (claim + resolve the review; on
//                    teacher_right the learner's warning: 'contest_upheld' for a contest
//                    or a claim or a disputed no-show), and the MONEY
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
import { lockedNetCents, lockedTransferIdFor, markOldFlowPayoutsOwed, syncLockedReversed, takeBackShare, type LockedRow } from "../_shared/lockedFlow.ts";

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
const ACTIONS = ["release", "refund", "close_no_payout", "resolve_review", "evidence_url", "withdraw_summary", "set_payout_schedule"];
const EVIDENCE_PATH_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpg|jpeg|webp|pdf)$/i;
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

    if (action === "withdraw_summary") {
      // Read-only: no audit row (nothing changes, and no file content is exposed).
      const sumEur = (list: Array<{ currency: string; amount: number }> | undefined) =>
        (list ?? []).filter((b) => b.currency === "eur").reduce((s, b) => s + b.amount, 0);
      let availableCents: number;
      let pendingCents: number;
      try {
        const balance = await stripe.balance.retrieve();
        availableCents = sumEur(balance.available);
        pendingCents = sumEur(balance.pending);
      } catch {
        console.error("admin-payment-action balance read failed");
        return json({ error: "server_error" }, 500);
      }

      // Money not yet Artium's: new-flow lessons whose teacher payout isn't final.
      let owedCents = 0;
      let owedCount = 0;
      const PAGE = 1000;
      for (let from = 0; ; from += PAGE) {
        const { data: rows, error: owedError } = await adminClient
          .from("payments")
          .select("gross_amount_cents, refunded_cents")
          .eq("kind", "lesson")
          .not("teacher_account_id", "is", null)
          // A locked payment's money sits on the teacher's account, not in Artium's balance.
          .eq("charge_flow", "separate")
          .in("status", ["paid", "partially_refunded", "disputed"])
          .in("transfer_status", ["none", "scheduled", "processing", "held", "failed"])
          .order("id")
          .range(from, from + PAGE - 1);
        if (owedError) throw new Error("owed read failed");
        for (const r of rows ?? []) {
          owedCents += (r.gross_amount_cents ?? 0) - (r.refunded_cents ?? 0);
          owedCount += 1;
        }
        if (!rows || rows.length < PAGE) break;
      }

      // The platform's own payout schedule; a failure here must not fail the action.
      let payoutInterval: string | null = null;
      try {
        const acct = await stripe.accounts.retrieve();
        const iv = acct?.settings?.payouts?.schedule?.interval;
        payoutInterval = typeof iv === "string" ? iv : null;
      } catch {
        console.error("admin-payment-action payout schedule read failed");
      }

      // A fixed cushion kept back from what is safe to withdraw (editable in the database).
      let cushionCents = 0;
      {
        const { data: cushionRow } = await adminClient
          .from("platform_settings").select("value").eq("key", "withdraw_cushion_cents").maybeSingle();
        const c = (cushionRow?.value as { cents?: unknown } | null)?.cents;
        if (Number.isInteger(c) && (c as number) >= 0) cushionCents = c as number;
      }

      // Locked payments still not paid out 75 days after the charge: Stripe wants the
      // money out of the teacher's account within 90.
      const oldCutoff = new Date(Date.now() - 75 * 24 * 60 * 60 * 1000).toISOString();
      const { data: oldRows, error: oldError } = await adminClient
        .from("payments")
        .select("id, created_at, teacher_profile_id, transfer_status, last_transfer_error, teacher_amount_cents, refunded_cents, gross_amount_cents")
        .eq("kind", "lesson")
        .eq("charge_flow", "locked")
        .in("status", ["paid", "partially_refunded"])
        .not("transfer_status", "in", "(not_applicable,reversed)")
        .or("payout_status.is.null,payout_status.in.(failed,canceled)")
        .lt("created_at", oldCutoff)
        .order("created_at", { ascending: true })
        .limit(50);
      if (oldError) throw new Error("old locked read failed");
      const teacherIds = [...new Set((oldRows ?? []).map((r) => r.teacher_profile_id).filter(Boolean))] as string[];
      const names = new Map<string, string>();
      if (teacherIds.length) {
        const { data: profs, error: profError } = await adminClient.from("profiles").select("id, name").in("id", teacherIds);
        if (profError) throw new Error("teacher names read failed");
        for (const pr of profs ?? []) names.set(pr.id, pr.name ?? "");
      }
      const oldLocked = (oldRows ?? []).map((r) => ({
        payment_id: r.id,
        teacher_name: (r.teacher_profile_id && names.get(r.teacher_profile_id)) || null,
        created_at: r.created_at,
        age_days: Math.floor((Date.now() - new Date(r.created_at).getTime()) / (24 * 60 * 60 * 1000)),
        transfer_status: r.transfer_status,
        last_transfer_error: r.last_transfer_error,
        amount_cents: Math.max(0, r.teacher_amount_cents - (r.gross_amount_cents > 0 ? Math.round(r.teacher_amount_cents * r.refunded_cents / r.gross_amount_cents) : 0)),
      }));

      const safeCents = Math.max(0, Math.min(availableCents, availableCents + pendingCents - owedCents - cushionCents));
      const shortCents = Math.max(0, owedCents - (availableCents + pendingCents));
      return json({
        ok: true, action, currency: "eur",
        available_cents: availableCents, pending_cents: pendingCents,
        owed_cents: owedCents, owed_count: owedCount,
        safe_cents: safeCents, short_cents: shortCents,
        cushion_cents: cushionCents, old_locked: oldLocked,
        payout_interval: payoutInterval,
      });
    }

    if (action === "set_payout_schedule") {
      const interval = body?.interval;
      if (interval !== "manual" && interval !== "daily") return json({ error: "invalid_interval" }, 400);
      const force = body?.force === true;

      // Accounts that still hold locked money (see the header): never set to daily.
      const lockedAccounts = new Set<string>();
      if (interval === "daily" && !force) {
        for (let from = 0; ; from += 1000) {
          const { data: lockedRows, error: lockedError } = await adminClient
            .from("payments")
            .select("teacher_account_id")
            .eq("charge_flow", "locked")
            .in("status", ["paid", "partially_refunded", "disputed"])
            .in("transfer_status", ["none", "scheduled", "processing", "held", "failed"])
            .not("teacher_account_id", "is", null)
            .order("id")
            .range(from, from + 999);
          if (lockedError) throw new Error("locked accounts read failed");
          for (const r of lockedRows ?? []) lockedAccounts.add(r.teacher_account_id as string);
          if (!lockedRows || lockedRows.length < 1000) break;
        }
      }

      const accountIds: string[] = [];
      const PAGE = 1000;
      for (let from = 0; ; from += PAGE) {
        const { data: rows, error: accountsError } = await adminClient
          .from("teacher_payout_accounts")
          .select("stripe_account_id")
          .not("stripe_account_id", "is", null)
          .order("profile_id")
          .range(from, from + PAGE - 1);
        if (accountsError) throw new Error("accounts read failed");
        for (const r of rows ?? []) accountIds.push(r.stripe_account_id as string);
        if (!rows || rows.length < PAGE) break;
      }

      // Audit BEFORE any account is touched: no record, no change.
      const { error: scheduleAuditError } = await adminClient.rpc("write_audit_log", {
        p_action: "payout_schedule.set",
        p_entity: "teacher_payout_accounts",
        p_entity_id: "all",
        p_changes: { by: user.id, interval, force, accounts: accountIds.length, refused_for_locked_money: accountIds.filter((a) => lockedAccounts.has(a)).length },
      });
      if (scheduleAuditError) {
        console.error("admin-payment-action audit failed", "payout_schedule.set");
        throw new Error("audit write failed");
      }

      // A few at a time; one failing account (restricted, deleted, access
      // revoked) is recorded and the rest carry on.
      const results: { account_id: string; ok: boolean; error?: string }[] = [];
      const CONCURRENCY = 5;
      for (let i = 0; i < accountIds.length; i += CONCURRENCY) {
        const batch = accountIds.slice(i, i + CONCURRENCY);
        const done = await Promise.all(batch.map(async (accountId) => {
          if (lockedAccounts.has(accountId)) return { account_id: accountId, ok: false, error: "locked_money_waiting" };
          try {
            await stripe.accounts.update(accountId, { settings: { payouts: { schedule: { interval } } } });
            if (interval === "manual") await markOldFlowPayoutsOwed(adminClient, accountId);
            return { account_id: accountId, ok: true };
          } catch (err) {
            const code = (err as Stripe.errors.StripeError)?.code ?? "error";
            console.error("admin-payment-action payout schedule failed", code);
            return { account_id: accountId, ok: false, error: code };
          }
        }));
        results.push(...done);
      }
      const updated = results.filter((r) => r.ok).length;
      const refused = results.filter((r) => r.error === "locked_money_waiting").length;
      const { error: resultAuditError } = await adminClient.rpc("write_audit_log", {
        p_action: "payout_schedule.set_result",
        p_entity: "teacher_payout_accounts",
        p_entity_id: "all",
        p_changes: { by: user.id, interval, updated, failed: results.length - updated - refused, refused, failed_accounts: results.filter((r) => !r.ok).map((r) => ({ account_id: r.account_id, error: r.error })) },
      });
      if (resultAuditError) console.error("admin-payment-action audit failed", "payout_schedule.set_result");
      return json({ ok: true, action, interval, total: results.length, updated, failed: results.length - updated - refused, refused, results });
    }

    if (action === "evidence_url") {
      const reviewId = body?.review_id;
      const path = body?.path;
      if (typeof reviewId !== "string" || !UUID_RE.test(reviewId)) return json({ error: "review_not_found" }, 404);
      // Only a file inside THIS review's folder: {review_id}/{uploader_id}/{uuid}.{ext}.
      if (typeof path !== "string" || !EVIDENCE_PATH_RE.test(path) || path.split("/")[0].toLowerCase() !== reviewId.toLowerCase()) {
        return json({ error: "invalid_path" }, 400);
      }
      const { data: ev, error: evError } = await adminClient
        .from("session_reviews").select("id").eq("id", reviewId).maybeSingle();
      if (evError) throw new Error("review read failed");
      if (!ev) return json({ error: "review_not_found" }, 404);
      // Audit BEFORE the file is signed: no record, no access.
      const { error: evAuditError } = await adminClient.rpc("write_audit_log", {
        p_action: "dispute.evidence_viewed",
        p_entity: "session_reviews",
        p_entity_id: ev.id,
        p_changes: { by: user.id, review_id: ev.id, path },
      });
      if (evAuditError) {
        console.error("admin-payment-action audit failed", "dispute.evidence_viewed");
        throw new Error("audit write failed");
      }
      const { data: signed, error: signError } = await adminClient.storage
        .from("dispute-evidence").createSignedUrl(path, 300);
      if (signError || !signed?.signedUrl) {
        console.error("admin-payment-action sign failed");
        return json({ error: "not_found" }, 404);
      }
      return json({ url: signed.signedUrl });
    }

    if (action === "resolve_review") {
      const reviewId = body?.review_id;
      if (typeof reviewId !== "string" || !UUID_RE.test(reviewId)) return json({ error: "review_not_found" }, 404);
      const reviewNote = typeof body.note === "string" ? body.note.trim() : "";
      if (reviewNote.length < 1 || reviewNote.length > 500) return json({ error: "note_required" }, 400);
      // Optional reason shown to both parties; the internal note above stays private.
      const publicReason = typeof body.public_reason === "string" ? body.public_reason.trim() : "";
      if (publicReason.length > 500) return json({ error: "invalid_public_reason" }, 400);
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
        p_changes: { by: user.id, kind: review.kind, lesson_session_id: review.lesson_session_id, outcome, note: reviewNote, public_reason: publicReason || null },
      });
      if (reviewAuditError) {
        console.error("admin-payment-action audit failed", "session_review.resolve");
        throw new Error("audit write failed");
      }
      // One transaction in SQL: claim the review, resolve it and, if the teacher
      // was right, add the learner's strike / warning (see resolve_session_review).
      const { error: resolveError } = await adminClient.rpc("resolve_session_review", {
        p_review: review.id, p_outcome: outcome, p_note: reviewNote, p_admin: user.id,
        p_public_reason: publicReason || null,
      });
      if (resolveError) {
        const msg = resolveError.message ?? "";
        if (msg.includes("already_resolved")) return json({ error: "already_resolved" }, 409);
        if (msg.includes("review_not_found")) return json({ error: "review_not_found" }, 404);
        if (msg.includes("awaiting_teacher")) return json({ error: "awaiting_teacher" }, 409);
        if (msg.includes("outcome_required")) return json({ error: "outcome_required" }, 400);
        if (msg.includes("invalid_public_reason")) return json({ error: "invalid_public_reason" }, 400);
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
      .select("id, kind, status, transfer_status, gross_amount_cents, refunded_cents, payment_intent_id, teacher_account_id, charge_flow, charge_id, transfer_id, lesson_session_id, teacher_amount_cents")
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
      // A locked-flow payment is a destination charge as well (the teacher's share is
      // on their own account): same parameters. After a payout the teacher's balance
      // may go negative; that is accepted.
      const oldFlow = p.kind === "lesson" && (!p.teacher_account_id || p.charge_flow === "locked");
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
        // A locked payment's refund reverses the teacher's share; Stripe may refuse it
        // (the teacher's balance can't cover it). Nothing moved: say why in the audit.
        console.error("admin-payment-action refund failed", (err as Stripe.errors.StripeError)?.code ?? "error");
        await audit("admin_refund_failed", { code: (err as Stripe.errors.StripeError)?.code ?? "error", charge_flow: p.charge_flow });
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
    if (p.charge_flow === "locked") {
      // The teacher's share is on their own Stripe account: take it back to Artium
      // first. If Stripe refuses, the payment stays held (nothing half-done).
      try {
        const ref: LockedRow = { id: p.id, teacher_account_id: p.teacher_account_id!, transfer_id: p.transfer_id, lesson_session_id: p.lesson_session_id, charge_id: p.charge_id };
        // The destination transfer can still be missing on a very fresh payment: no money
        // moves without it. Try again in a moment.
        ref.transfer_id = await lockedTransferIdFor(stripe, adminClient, ref);
        if (!ref.transfer_id) return json({ error: "transfer_pending" }, 409);
        const taken = await takeBackShare(stripe, ref, await lockedNetCents(stripe, ref), `lk-close-${p.id}`);
        await audit("admin_close_share_taken_back", { amount_cents: taken });
        await syncLockedReversed(stripe, adminClient, { ...ref, teacher_amount_cents: p.teacher_amount_cents });
      } catch (err) {
        console.error("admin-payment-action close reversal failed", (err as Stripe.errors.StripeError)?.code ?? "error");
        await audit("admin_close_reversal_failed", { code: (err as Stripe.errors.StripeError)?.code ?? "error" });
        return json({ error: "server_error" }, 500);
      }
      // The reversal took a moment: look at the row again. If it moved on meanwhile
      // (released, refunded, disputed) it is no longer closable; the money is already
      // back with Artium, so say so in the audit for whoever looks.
      const { data: again } = await adminClient.from("payments").select("transfer_status, status").eq("id", p.id).maybeSingle();
      if (again?.transfer_status !== "held" || !SETTLED.includes(again.status)) {
        await audit("admin_close_state_changed_after_reversal", { transfer_status: again?.transfer_status ?? null, status: again?.status ?? null });
        return json({ error: "not_closable" }, 409);
      }
    }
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
