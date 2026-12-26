// E-mail the owner when a bank opens a dispute (unanswered by Stripe's deadline,
// it is lost automatically) or a card issuer reports possible fraud.
//
// Best-effort only: sendStripeAlert never throws, and the webhook runs it in the
// background after its money handling. Logs carry Stripe ids and codes, never
// personal data or addresses.
//
// Secrets: RESEND_API_KEY, MAIL_FROM, ADMIN_ALERT_EMAIL (else MAIL_REPLY_TO).
//
// One e-mail per dispute / warning: an admin_audit_log row ('alert.sent', entity_id
// = the Stripe id) records a sent alert for good, and the Resend Idempotency-Key
// covers two deliveries running at the same time.
import { formatLessonDate } from "./lessonDate.ts";

const OPEN_UNANSWERED = ["needs_response", "warning_needs_response"];

const REASONS: Record<string, string> = {
  fraudulent: "the cardholder says they did not make this payment",
  unrecognized: "the cardholder does not recognise this payment",
  product_not_received: "the student says they did not receive the service",
  product_unacceptable: "the student says the service was not as described",
  duplicate: "the student says they were charged twice",
  credit_not_processed: "the student says a promised refund never arrived",
  subscription_canceled: "the student says they had cancelled",
  general: "no specific reason given by the bank",
};

const FRAUD_TYPES: Record<string, string> = {
  card_never_received: "card never received by its owner",
  fraudulent_card_application: "card obtained with a fraudulent application",
  made_with_counterfeit_card: "made with a counterfeit card",
  made_with_lost_card: "made with a lost card",
  made_with_stolen_card: "made with a stolen card",
  unauthorized_use_of_card: "unauthorised use of the card",
  misc: "other",
};

export type AlertPayment = {
  kind: string;
  teacher_account_id: string | null;
  charge_flow: string | null;
  transfer_status: string;
  last_transfer_error: string | null;
};

export type AlertContext = {
  payment: AlertPayment | null;
  lessonDate: string | null;
  teacherName: string | null;
  payerName: string | null;
  handlingFailed: boolean;
};

const money = (cents: number, currency: string) =>
  currency.toLowerCase() === "eur" ? `€${(cents / 100).toFixed(2)}` : `${(cents / 100).toFixed(2)} ${currency.toUpperCase()}`;

// A Stripe timestamp (seconds) as a Paris date and time.
function parisDateTime(seconds: number): string {
  const s = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Europe/Paris", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  }).format(new Date(seconds * 1000));
  return formatLessonDate(s.slice(0, 10), s.slice(11, 16));
}

// What the webhook did, read back from the payments row after it ran.
export function whatArtiumDid({ payment: p, handlingFailed }: AlertContext, isDispute: boolean): string {
  if (handlingFailed) return "Artium did not finish processing this event. Stripe will send it again; check the payment in Admin.";
  if (!p) return "No matching Artium payment was found. Check it in Stripe and in Admin.";
  if (p.kind !== "lesson") {
    return isDispute
      ? "This is a promotion: there is no teacher payout. The payment is marked as disputed."
      : "This is a promotion: there is no teacher payout. Nothing was changed.";
  }
  const locked = p.charge_flow === "locked";
  if (!locked && !p.teacher_account_id) return "Old-style payment: the teacher was paid directly, and Artium has not moved any money.";
  const paidOut = ["transferred", "partially_reversed"].includes(p.transfer_status);
  if (!isDispute) {
    if (p.transfer_status === "held") return "The teacher's payout is on hold. Nothing was refunded: you decide in Admin.";
    if (paidOut) return "The teacher has already been paid; nothing was taken back or refunded.";
    return "Nothing was refunded. Check the payout status in Admin.";
  }
  if (p.last_transfer_error === "share_reversal_failed") {
    return "Stripe refused to take the teacher's share back. Check the payment in Admin.";
  }
  if (p.last_transfer_error === "reversal_failed") {
    return "Taking the teacher's share back failed; Artium will retry automatically. Check the payment in Admin.";
  }
  if (p.transfer_status === "held") {
    return locked
      ? "The teacher's share has been taken back to Artium and their payout is frozen while the bank decides."
      : "The teacher's payout is frozen while the bank decides.";
  }
  if (p.transfer_status === "reversed") return "The teacher's share has been taken back while the bank decides.";
  if (p.transfer_status === "not_applicable") return "There is no teacher payout pending on this payment.";
  if (p.transfer_status === "none") {
    return "The payment is not fully recorded yet, so nothing has been moved; the payout is frozen when it is. Check it in Admin.";
  }
  return "The payout was being processed at that moment. Check the payment in Admin.";
}

function compose(subject: string, lines: string[], link: string) {
  const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const text = [...lines, "", link].join("\n");
  const html = `<div style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;font-size:15px;line-height:1.6;color:#1a1a1a">${
    lines.map((l) => (l ? `<p style="margin:0 0 12px">${escapeHtml(l)}</p>` : "")).join("")
  }<p style="margin:0 0 12px"><a href="${escapeHtml(link)}">${escapeHtml(link)}</a></p></div>`;
  return { subject, text, html };
}

function paymentLines(ctx: AlertContext, amount: string): string[] {
  const promotion = ctx.payment?.kind === "promotion";
  return [
    `Payment for: ${ctx.payment ? (promotion ? "promotion" : "lesson") : "unknown"}`,
    ...(promotion
      ? [`Bought by: ${ctx.payerName ?? "unknown"}`]
      : [
        `Lesson: ${ctx.lessonDate ?? "unknown"}`,
        `Teacher: ${ctx.teacherName ?? "unknown"}`,
        `Student: ${ctx.payerName ?? "unknown"}`,
      ]),
    `Amount: ${amount}`,
  ];
}

export function disputeMail(
  dispute: { id: string; amount: number; currency: string; reason: string; evidence_details?: { due_by?: number | null } | null },
  livemode: boolean,
  ctx: AlertContext,
) {
  const amount = money(dispute.amount, dispute.currency);
  const due = dispute.evidence_details?.due_by ? parisDateTime(dispute.evidence_details.due_by) : null;
  const subject = `${livemode ? "" : "[SANDBOX] "}Dispute opened: ${amount} — respond by ${due ? due.split(",")[0] : "the date shown in Stripe"}`;
  return compose(subject, [
    "A student's bank has opened a dispute on a payment.",
    "",
    ...paymentLines(ctx, amount),
    `Reason: ${REASONS[dispute.reason] ?? dispute.reason.replace(/_/g, " ")}`,
    `Respond by: ${due ?? "see the date in Stripe"}. Without an answer by then, the dispute is lost automatically.`,
    "",
    `What Artium did: ${whatArtiumDid(ctx, true)}`,
    "",
    "How to respond: in Stripe, Transactions/Payments > Disputes: counter with evidence, or accept.",
    ...(livemode ? [] : ["Sandbox: submit the evidence text winning_evidence to win, or press Accept."]),
    "This message is automatic. The answer is given in Stripe, not in Artium.",
  ], `https://dashboard.stripe.com/${livemode ? "" : "test/"}disputes/${dispute.id}`);
}

export function fraudWarningMail(
  warning: { fraud_type: string },
  charge: { id: string; amount: number; currency: string },
  paymentIntentId: string | null,
  livemode: boolean,
  ctx: AlertContext,
) {
  const amount = money(charge.amount, charge.currency);
  const subject = `${livemode ? "" : "[SANDBOX] "}Possible card fraud: ${amount} — check this payment`;
  return compose(subject, [
    "The card issuer has reported this payment as possibly fraudulent. It is not a dispute yet, but one often follows.",
    "",
    ...paymentLines(ctx, amount),
    `Reported as: ${FRAUD_TYPES[warning.fraud_type] ?? warning.fraud_type.replace(/_/g, " ")}`,
    "",
    `What Artium did: ${whatArtiumDid(ctx, false)}`,
    "",
    "Check the payment in Stripe and in Admin, and decide whether to refund it.",
    "This message is automatic.",
  ], `https://dashboard.stripe.com/${livemode ? "" : "test/"}payments/${paymentIntentId ?? charge.id}`);
}

const idOf = (v: unknown): string | null => typeof v === "string" ? v : (v as { id?: string } | null)?.id ?? null;

async function loadContext(
  // deno-lint-ignore no-explicit-any
  stripe: any,
  // deno-lint-ignore no-explicit-any
  admin: any,
  paymentIntentId: string | null,
  handlingFailed: boolean,
): Promise<AlertContext> {
  const ctx: AlertContext = { payment: null, lessonDate: null, teacherName: null, payerName: null, handlingFailed };
  if (!paymentIntentId) return ctx;
  const columns = "kind, teacher_account_id, charge_flow, transfer_status, last_transfer_error, lesson_session_id, teacher_profile_id, payer_user_id";
  let { data: p } = await admin.from("payments").select(columns).eq("payment_intent_id", paymentIntentId).maybeSingle();
  if (!p) {
    // Before checkout.session.completed the row has no payment intent yet;
    // Checkout stamps the row id on the intent.
    const intent = await stripe.paymentIntents.retrieve(paymentIntentId).catch(() => null);
    const paymentId = intent?.metadata?.payment_id;
    if (paymentId) ({ data: p } = await admin.from("payments").select(columns).eq("id", paymentId).maybeSingle());
  }
  if (!p) return ctx;
  ctx.payment = p;
  if (p.lesson_session_id) {
    const { data: s } = await admin.from("lesson_sessions").select("session_date, session_time").eq("id", p.lesson_session_id).maybeSingle();
    if (s) ctx.lessonDate = formatLessonDate(s.session_date, s.session_time);
  }
  const ids = [p.teacher_profile_id, p.payer_user_id].filter(Boolean);
  const { data: people } = await admin.from("profiles").select("id, name").in("id", ids);
  // Display names are chosen by users: no line breaks, invisible or direction
  // characters, and nothing a mail client would turn into a link, so a name
  // can't plant a fake "respond here" line in a genuine alert (review 2026-12-26).
  const clean = (v: unknown): string | null => {
    if (typeof v !== "string") return null;
    const out = v
      .replace(/[\u0000-\u001f\u007f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2066-\u2069]+/g, " ")
      .replace(/:\/\/|www\./gi, " ")
      .replace(/\.(?=\p{L}{2})/gu, ". ")
      .replace(/\s+/g, " ")
      .slice(0, 60).trim();
    return out || null;
  };
  const nameOf = (id: string) => clean((people ?? []).find((x: { id: string }) => x.id === id)?.name);
  ctx.teacherName = nameOf(p.teacher_profile_id);
  ctx.payerName = nameOf(p.payer_user_id);
  return ctx;
}

// Retries here because the webhook has already answered: Stripe won't send the
// event again for a mail that failed. 409 = this key was already used.
async function send(to: string, mail: ReturnType<typeof compose>, key: string, from: string, idempotencyKey: string): Promise<boolean> {
  for (const waitMs of [0, 3000, 10000]) {
    if (waitMs) await new Promise((r) => setTimeout(r, waitMs));
    try {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "Idempotency-Key": idempotencyKey },
        signal: AbortSignal.timeout(10000),
        body: JSON.stringify({ from, to: [to], ...mail }),
      });
      // The body is not logged: it can quote the recipient's address.
      await res.body?.cancel();
      if (res.ok) return true;
      if (res.status === 409) return false;
      console.error("alert: resend failed", res.status, idempotencyKey);
      if (res.status !== 429 && res.status < 500) return false;
    } catch {
      console.error("alert: resend unreachable", idempotencyKey);
    }
  }
  return false;
}

// For charge.dispute.created and radar.early_fraud_warning.created; any other
// event is ignored.
export async function sendStripeAlert(
  // deno-lint-ignore no-explicit-any
  stripe: any,
  // deno-lint-ignore no-explicit-any
  admin: any,
  // deno-lint-ignore no-explicit-any
  event: any,
  handlingFailed: boolean,
): Promise<void> {
  const isDispute = event.type === "charge.dispute.created";
  if (!isDispute && event.type !== "radar.early_fraud_warning.created") return;
  const object = event.data.object;
  try {
    const to = (Deno.env.get("ADMIN_ALERT_EMAIL") || Deno.env.get("MAIL_REPLY_TO") || "").trim();
    const key = Deno.env.get("RESEND_API_KEY");
    const from = Deno.env.get("MAIL_FROM");
    if (!to) return console.error("dispute alert skipped: no recipient");
    if (!key || !from) return console.error("dispute alert skipped: mail not configured");

    const { data: sent } = await admin.from("admin_audit_log")
      .select("id").eq("action", "alert.sent").eq("entity", "stripe_alerts").eq("entity_id", object.id).limit(1);
    if (sent?.length) return;

    let mail: ReturnType<typeof compose>;
    if (isDispute) {
      // A late redelivery of an already answered or closed dispute says nothing.
      const dispute = await stripe.disputes.retrieve(object.id).catch(() => object);
      if (!OPEN_UNANSWERED.includes(dispute.status)) return;
      let ctx = await loadContext(stripe, admin, idOf(dispute.payment_intent), handlingFailed);
      // A dispute can beat the payment's completion event: give that a moment.
      if (!ctx.payment || (ctx.payment.kind === "lesson" && ctx.payment.transfer_status === "none")) {
        await new Promise((r) => setTimeout(r, 15000));
        ctx = await loadContext(stripe, admin, idOf(dispute.payment_intent), handlingFailed);
      }
      mail = disputeMail(dispute, event.livemode, ctx);
    } else {
      const charge = await stripe.charges.retrieve(idOf(object.charge));
      const paymentIntentId = idOf(object.payment_intent) ?? idOf(charge.payment_intent);
      const ctx = await loadContext(stripe, admin, paymentIntentId, handlingFailed);
      mail = fraudWarningMail(object, charge, paymentIntentId, event.livemode, ctx);
    }

    if (!await send(to, mail, key, from, `${isDispute ? "dispute" : "fraud"}-alert-${object.id}`)) return;
    const { error } = await admin.rpc("write_audit_log", {
      p_action: "alert.sent", p_entity: "stripe_alerts", p_entity_id: object.id, p_changes: { event_type: event.type },
    });
    if (error) console.error("alert: audit write failed", object.id);
  } catch (err) {
    console.error("alert failed", object.id, (err as Error)?.name);
  }
}
