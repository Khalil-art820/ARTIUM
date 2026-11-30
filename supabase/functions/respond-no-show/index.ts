// The teacher answers a learner's no-show claim (session_reviews kind
// 'no_show_claim') within the 48 hours the claim gives them.
//
// POST { reviewId, reply, message? } with the teacher's user JWT. Deploy with JWT
// verification left on (the default):
//   supabase functions deploy respond-no-show --yes
//
//   reply 'admitted'   "I didn't make it". The learner is refunded in full right now,
//                      the teacher's transfer is reversed if it was already sent, and
//                      the review is closed with outcome learner_right. message is ignored.
//   reply 'contested'  "I was there". message is REQUIRED (1..1000 characters after
//                      trimming). The review moves to stage 'awaiting_admin' and Artium
//                      decides (Admin > session reviews). Evidence files are uploaded by
//                      the app straight to the dispute-evidence bucket
//                      ({review_id}/{teacher_id}/{uuid}.{ext}), before or after this call
//                      while the review is open.
//
// Only the session's teacher, only while stage = 'awaiting_teacher' and now < respond_by.
//
// Response 200:
//   admitted:  { ok: true, reply: 'admitted', status: 'refunded' }       refund done
//              { ok: true, reply: 'admitted', status: 'refund_pending' } the answer is saved and the
//                 refund is retried by the cron within ~10 minutes (the learner is owed it either way)
//   contested: { ok: true, reply: 'contested', status: 'awaiting_admin' }
// Errors (JSON { error }): Unauthorized (401), invalid_input (400: bad ids / reply / message
// missing or over 1000 characters), forbidden (403: not this session's teacher),
// review_not_found (404: also a review of another kind), already_replied (409: not awaiting
// the teacher any more, whoever moved it), window_closed (409: respond_by passed),
// server_error (500).
import Stripe from "https://esm.sh/stripe@14?target=deno";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { audit, settleReview } from "../_shared/noShowSettlement.ts";

const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY")!, {
  apiVersion: "2024-06-20",
  httpClient: Stripe.createFetchHttpClient(),
});

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405, headers: CORS });

  const authHeader = req.headers.get("Authorization");
  if (!authHeader) return json({ error: "Unauthorized" }, 401);

  const anonClient = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_ANON_KEY")!,
    { global: { headers: { Authorization: authHeader } } },
  );
  const { data: { user }, error: userError } = await anonClient.auth.getUser();
  if (userError || !user) return json({ error: "Unauthorized" }, 401);

  const adminClient = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  );

  try {
    let body: any;
    try {
      body = await req.json();
    } catch {
      return json({ error: "invalid_input" }, 400);
    }
    const reviewId = body?.reviewId;
    const reply = body?.reply;
    if (typeof reviewId !== "string" || !UUID_RE.test(reviewId)) return json({ error: "invalid_input" }, 400);
    if (reply !== "admitted" && reply !== "contested") return json({ error: "invalid_input" }, 400);
    const message = typeof body?.message === "string" ? body.message.trim() : "";
    if (reply === "contested" && (message.length < 1 || message.length > 1000)) return json({ error: "invalid_input" }, 400);

    const { data: review, error: reviewError } = await adminClient
      .from("session_reviews")
      .select("id, kind, stage, respond_by, lesson_session_id")
      .eq("id", reviewId)
      .maybeSingle();
    if (reviewError) throw new Error("review read failed");
    if (!review || review.kind !== "no_show_claim") return json({ error: "review_not_found" }, 404);

    const { data: session, error: sessionError } = await adminClient
      .from("lesson_sessions")
      .select("id, teacher_id")
      .eq("id", review.lesson_session_id)
      .maybeSingle();
    if (sessionError) throw new Error("session read failed");
    if (!session || session.teacher_id !== user.id) return json({ error: "forbidden" }, 403);

    const nowIso = new Date().toISOString();
    // One guarded UPDATE is the whole transition: a second reply, the cron
    // refunding at respond_by, or an answer after the window all match no row.
    const patch = reply === "admitted"
      ? {
          teacher_reply: "admitted", teacher_replied_at: nowIso,
          status: "resolved", stage: "closed", outcome: "learner_right", resolved_at: nowIso,
          resolution_note: "The teacher said they did not attend; the learner was refunded.",
          settlement: "pending",
        }
      : { teacher_reply: "contested", teacher_replied_at: nowIso, teacher_message: message, teacher_message_at: nowIso, stage: "awaiting_admin" };
    const { data: moved, error: moveError } = await adminClient
      .from("session_reviews")
      .update(patch)
      .eq("id", review.id)
      .eq("kind", "no_show_claim")
      .eq("stage", "awaiting_teacher")
      .gt("respond_by", nowIso)
      .select("id");
    if (moveError) throw new Error("review update failed");
    if (!moved || moved.length === 0) {
      // Say why: the window passed, or it was already answered / settled.
      const closedByTime = review.stage === "awaiting_teacher" && review.respond_by && new Date(review.respond_by).getTime() <= Date.now();
      return json({ error: closedByTime ? "window_closed" : "already_replied" }, 409);
    }

    await audit(adminClient, `session_review.teacher_${reply}`, "session_reviews", review.id, {
      by: user.id, lesson_session_id: review.lesson_session_id,
    });

    if (reply === "contested") return json({ ok: true, reply, status: "awaiting_admin" });

    // Admitted: refund now (shared code; audited before Stripe is called).
    const settled = await settleReview(adminClient, stripe, review.id);
    return json({ ok: true, reply, status: settled.settlement === "done" ? "refunded" : "refund_pending" });
  } catch (err) {
    console.error("respond-no-show failed", (err as Error)?.message);
    return json({ error: "server_error" }, 500);
  }
});
