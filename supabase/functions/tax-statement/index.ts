// The yearly DAC7 statement each paid teacher gets (EU DAC7, French CGI
// art. 242 bis): a copy of what Artium reports about them, by 31 January.
//
// Deploy with JWT verification left on (the default):
//   supabase functions deploy tax-statement
// Needs migration 20261223000000_tax_statements.sql run first.
// Secrets: RESEND_API_KEY, MAIL_FROM, optional MAIL_REPLY_TO, optional APP_URL
// (default https://art-ium.com). No TAX_DATA_KEY: identifiers are never
// decrypted here, only shown as "•••" + the stored last 2 characters. The full
// values stay in the admin CSV export (admin-tax-export).
//
// POST { action, year?, profile_id? } with the user's JWT.
//   my_years                         -> { years }
//   my_statement    { year }         -> { statement }
//   admin_overview  { year }         -> counts + people            (admin)
//   admin_statement { year, profile_id } -> { statement }          (admin)
//   admin_send_test { year, profile_id } -> { ok, to }             (admin)
//   admin_publish   { year }         -> { ok, published_at }       (tax admin)
//   admin_email_batch { year }       -> { sent, failed, left }     (tax admin)
// "tax admin" is an admin who also holds 'view_tax_ids'; without it,
// admin_statement shows birth date and address as "•••" (as the CSV does).
// E-mails go to the teacher's sign-in address only: payout_email is typed by
// the teacher and never verified. Errors are
// { error: 'forbidden' | 'invalid_year' | 'not_found' | 'not_published' |
//          'not_complete' | 'no_email' | 'server_error' }.
//
// The figures come from the ledger with the same code as the CSV export
// (../_shared/dac7Totals.ts). admin_publish freezes every teacher's statement
// in tax_statements; from then on my_statement, admin_statement, the e-mails
// and the export read that copy. Publishing again only adds teachers who have
// none yet. To correct one: delete its tax_statements row AND its
// tax_statement_emails row for that year in SQL, then publish again and run an
// e-mail batch (the corrected copy has a new frozen_at, so a new
// Idempotency-Key). Logs carry codes, never personal data.
//
// Sandbox: include_sandbox: true, read on admin_overview, admin_statement and
// admin_send_test only, gives live figures that count Stripe test payments
// (the stored copies are neither read nor written) and marks the answer
// sandbox: true. Everything else always leaves test payments out.
//
// Deleted accounts: their payments and tax records stay (see the migration),
// so they remain in admin_overview ('no_email') and admin_statement.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  dac7Reportable, loadFrozen, loadYearPayments, publishedAt, sameTotals, sumPayments, type TeacherTotals,
  totalsFromStatement,
} from "../_shared/dac7Totals.ts";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type, apikey, x-client-info, x-supabase-api-version",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

// The English company line of the Legal Notice (src/lib/terms.js), word for
// word: the placeholders are not filled in yet. Change both together.
const PLATFORM = {
  name: "Artium",
  details: "Artium — [legal form, e.g. SAS] with a share capital of [amount] €, registered with the Trade and Companies Register of [city] under number [RCS number], VAT number [number]. Registered office: [address], France.",
  country: "FR",
  website: "art-ium.com",
};

const BATCH_SIZE = 40;
const SEND_GAP_MS = 600; // Resend's rate limit.
// How long a send that never reported back keeps its row to itself.
const IN_FLIGHT_MS = 5 * 60 * 1000;
// Resend remembers an Idempotency-Key for 24 h. Past that (an hour of margin)
// a retry could deliver twice, so it is left for a person to check.
const RETRY_WINDOW_MS = 23 * 60 * 60 * 1000;

// A request to Resend was made, never confirmed, and is too old to repeat.
const needsReview = (row: Row | undefined) =>
  !!row && row.status !== "sent" && !!row.first_send_at &&
  Date.now() - Date.parse(row.first_send_at) > RETRY_WINDOW_MS;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const parisYear = () =>
  Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Paris", year: "numeric" }).format(new Date()));

const chunk = <T>(a: T[], n: number) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));

// deno-lint-ignore no-explicit-any
type Row = Record<string, any>;

// Rows of `table` for these teachers, keyed by profile_id.
// deno-lint-ignore no-explicit-any
async function byProfile(admin: any, table: string, columns: string, ids: string[], year?: number, idField = "profile_id") {
  const out = new Map<string, Row>();
  for (const part of chunk(ids, 100)) {
    let query = admin.from(table).select(columns).in(idField, part);
    if (year !== undefined) query = query.eq("year", year);
    const { data, error } = await query;
    if (error) throw new Error(`${table} read failed`);
    for (const r of data ?? []) out.set(r[idField] as string, r);
  }
  return out;
}

// deno-lint-ignore no-explicit-any
async function buildStatements(admin: any, year: number, totals: Map<string, TeacherTotals>, ids: string[], published: string | null) {
  const [profiles, compliance, taxIds] = await Promise.all([
    byProfile(admin, "teacher_payout_profile",
      "profile_id, legal_first_name, legal_last_name, company_name, legal_status, birth_date, address_line1, address_line2, postal_code, city, address_country", ids),
    byProfile(admin, "teacher_compliance", "profile_id, residence_country, tax_residence_country", ids),
    // The ciphers are read only to know whether a value exists.
    byProfile(admin, "teacher_tax_ids",
      "profile_id, tin_cipher, tin_last2, tin_country, no_tin_issued, siret_cipher, siret_last2, vat_cipher, vat_last2, business_reg_cipher, business_reg_last2", ids),
  ]);

  return new Map(ids.map((id) => {
    const p = profiles.get(id) ?? {};
    const c = compliance.get(id) ?? {};
    const t = taxIds.get(id) ?? {};
    const money = totals.get(id)!;
    const masked = (field: string) => (t[`${field}_cipher`] ? `•••${t[`${field}_last2`] ?? ""}` : null);
    const amounts = (s: TeacherTotals["total"]) => ({
      lessons: s.n, gross_cents: s.gross, commission_cents: s.commission, net_cents: s.net,
    });
    return [id, {
      year,
      generated_at: new Date().toISOString(),
      published_at: published,
      // Set on the stored copy; null on a live preview.
      frozen_at: null as string | null,
      platform: PLATFORM,
      seller: {
        first_name: p.legal_first_name ?? null,
        last_name: p.legal_last_name ?? null,
        company_name: p.company_name ?? null,
        legal_status: p.legal_status ?? null,
        birth_date: p.birth_date ?? null,
        address_line1: p.address_line1 ?? null,
        address_line2: p.address_line2 ?? null,
        postal_code: p.postal_code ?? null,
        city: p.city ?? null,
        address_country: p.address_country ?? null,
        residence_country: c.residence_country ?? null,
        tax_residence_country: c.tax_residence_country ?? null,
        tin_masked: masked("tin"),
        tin_country: t.tin_country ?? null,
        no_tin_issued: t.no_tin_issued === true,
        siret_masked: masked("siret"),
        vat_masked: masked("vat"),
        business_reg_masked: masked("business_reg"),
      },
      reportable: dac7Reportable(c.residence_country),
      quarters: money.q.map((s, i) => ({ q: i + 1, ...amounts(s) })),
      total: amounts(money.total),
      account_note: "Paid into your Stripe account",
    }] as const;
  }));
}

// sandbox: set only on an admin's test view.
type Statement = (Awaited<ReturnType<typeof buildStatements>> extends Map<string, infer S> ? S : never) & { sandbox?: boolean };

// The frozen copy if the year is published and this teacher has one, else a
// live preview (published_at and frozen_at null). null when there is neither.
// sandbox: always live, test payments counted, stored copies not read.
// deno-lint-ignore no-explicit-any
async function statementFor(admin: any, year: number, id: string, sandbox = false): Promise<Statement | null> {
  const published = sandbox ? null : await publishedAt(admin, year);
  if (published) {
    const copy = (await loadFrozen<Statement>(admin, year, id)).get(id);
    if (copy) return { ...copy.statement, published_at: published, frozen_at: copy.frozen_at };
  }
  const totals = sumPayments(await loadYearPayments(admin, year, [id]), { includeSandbox: sandbox });
  if (!totals.has(id)) return null;
  const statement = (await buildStatements(admin, year, totals, [id], null)).get(id)!;
  return sandbox ? { ...statement, sandbox: true } : statement;
}

// Stores every teacher's statement and publishes the year. Already published:
// stored copies are left alone, only missing ones are added.
// deno-lint-ignore no-explicit-any
async function publish(admin: any, year: number, userId: string) {
  const already = await publishedAt(admin, year);
  const published = already ?? new Date().toISOString();
  const totals = sumPayments(await loadYearPayments(admin, year));
  const statements = await buildStatements(admin, year, totals, [...totals.keys()], published);
  const rows = [...statements].map(([profile_id, s]) => ({
    year,
    profile_id,
    statement: { ...s, frozen_at: s.generated_at },
    frozen_at: s.generated_at,
  }));
  // One request, so all or nothing. Copies first: the year is never published
  // without them.
  if (rows.length) {
    const { error } = await admin.from("tax_statements")
      .upsert(rows, { onConflict: "year,profile_id", ignoreDuplicates: !!already });
    if (error) throw new Error("tax_statements write failed");
  }
  const { error } = await admin.from("tax_statement_years")
    .upsert({ year, published_at: published, published_by: userId }, { onConflict: "year", ignoreDuplicates: true });
  if (error) throw new Error("tax_statement_years write failed");
  return await publishedAt(admin, year);
}

function emailStatus(row: Row | undefined, hasAccount: boolean): "sent" | "failed" | "needs_review" | "no_email" | null {
  if (needsReview(row)) return "needs_review";
  if (row?.status === "sent") return "sent";
  if (!hasAccount || row?.last_error === "no_email") return "no_email";
  return row ? "failed" : null;
}

// ---------------------------------------------------------------------
// E-mail
// ---------------------------------------------------------------------
function escapeHtml(s: string) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

const euros = (cents: number) => `€${(cents / 100).toFixed(2)}`;
const countryName = (iso2: string) => new Intl.DisplayNames(["en"], { type: "region" }).of(iso2) ?? iso2;

// Name, country of residence and masked tax number only: no birth date, no
// address, no full identifier.
function statementMail(s: Statement, appUrl: string, replyTo: string) {
  const { seller, year } = s;
  const fullName = [seller.first_name, seller.last_name].filter(Boolean).join(" ");
  const name = [fullName, seller.company_name].filter(Boolean).join(", ") || "not on file";
  const residence = seller.residence_country ? countryName(seller.residence_country) : "not on file";
  const tin = seller.tin_masked ?? (seller.no_tin_issued ? "none issued" : "not on file");

  const notice = s.sandbox ? "This test includes Stripe sandbox (test) payments." : "";
  const greeting = `Hi ${seller.first_name?.trim() || "there"},`;
  const intro = `This is the yearly statement of the lessons you were paid for through Artium in ${year}, which Artium reports to the French tax administration (DGFiP) under the EU DAC7 rules.`;
  const header = ["Period", "Lessons", "Paid by students", "Artium commission", "Paid to you"];
  const line = (label: string, a: Statement["total"]) =>
    [label, String(a.lessons), euros(a.gross_cents), euros(a.commission_cents), euros(a.net_cents)];
  const months = ["Jan-Mar", "Apr-Jun", "Jul-Sep", "Oct-Dec"];
  const table = [...s.quarters.map((q) => line(`Q${q.q} (${months[q.q - 1]})`, q)), line(`Total ${year}`, s.total)];
  const identity = [`Name: ${name}`, `Country of residence: ${residence}`, `Tax number: ${tin}`];
  const closing = [
    "Income from lessons may be taxable. You're responsible for declaring it (impots.gouv.fr, urssaf.fr).",
    "See the full statement in Artium: Settings > Payout account > Yearly tax statements",
  ];
  // Only offered when a reply reaches a real inbox (see notify-decision).
  const reply = replyTo ? "If something looks wrong, just reply to this email." : "";

  const text = [
    ...(notice ? [notice, ""] : []),
    greeting, "",
    intro, "",
    ...table.map((r) => `${r[0]}: ${r[1]} lessons, paid by students ${r[2]}, Artium commission ${r[3]}, paid to you ${r[4]}`), "",
    "Identity on file:", ...identity, "",
    ...closing, appUrl,
    ...(reply ? ["", reply] : []),
  ].join("\n");

  const p = (t: string) => `<p style="margin:0 0 12px">${escapeHtml(t)}</p>`;
  const tr = (cells: string[], tag: "th" | "td") =>
    `<tr>${cells.map((c, i) =>
      `<${tag} style="border:1px solid #ddd;padding:6px 8px;text-align:${i ? "right" : "left"}">${escapeHtml(c)}</${tag}>`
    ).join("")}</tr>`;
  const html = `<div style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;font-size:15px;line-height:1.6;color:#1a1a1a">${
    (notice ? p(notice) : "") + p(greeting)
  }${p(intro)}<table style="border-collapse:collapse;font-size:13px;margin:0 0 12px">${tr(header, "th")}${
    table.map((r) => tr(r, "td")).join("")
  }</table><p style="margin:0 0 12px">Identity on file:<br>${identity.map(escapeHtml).join("<br>")}</p>${
    closing.map(p).join("")
  }<p style="margin:0 0 12px"><a href="${escapeHtml(appUrl)}">${escapeHtml(appUrl)}</a></p>${reply ? p(reply) : ""}</div>`;

  return { subject: `Your ${year} tax statement from Artium`, text, html };
}

function mailConfig() {
  const key = Deno.env.get("RESEND_API_KEY");
  const from = Deno.env.get("MAIL_FROM");
  if (!key || !from) throw new Error("mail not configured");
  return {
    key,
    from,
    replyTo: (Deno.env.get("MAIL_REPLY_TO") || "").trim(),
    appUrl: (Deno.env.get("APP_URL") || "https://art-ium.com").trim(),
  };
}

// Returns null when accepted, else a short code. The response body is not
// logged: it can quote the recipient's address.
async function send(
  config: ReturnType<typeof mailConfig>,
  to: string,
  mail: ReturnType<typeof statementMail>,
  idempotencyKey?: string,
): Promise<string | null> {
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.key}`,
        "Content-Type": "application/json",
        ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
      },
      signal: AbortSignal.timeout(10000),
      body: JSON.stringify({
        from: config.from,
        to: [to],
        ...mail,
        ...(config.replyTo ? { reply_to: config.replyTo } : {}),
      }),
    });
    await res.body?.cancel();
    if (res.ok) return null;
    console.error("resend failed", res.status);
    return `resend_${res.status}`;
  } catch {
    console.error("resend unreachable");
    return "send_error";
  }
}

// ---------------------------------------------------------------------
// The batch
// ---------------------------------------------------------------------
// Takes the row for this attempt, so that two calls running at once can't
// both write to the same teacher. It reads 'failed' / 'sending' until the
// send reports back. false = somebody else has it. `sending` says a request to
// Resend follows: the first such time is kept, for needsReview.
// deno-lint-ignore no-explicit-any
async function claim(admin: any, year: number, profileId: string, existing: Row | undefined, sending: boolean) {
  const values = {
    first_send_at: existing?.first_send_at ?? (sending ? new Date().toISOString() : null),
    status: "failed",
    last_error: "sending",
    attempts: (existing?.attempts ?? 0) + 1,
    updated_at: new Date().toISOString(),
  };
  if (!existing) {
    const { error } = await admin.from("tax_statement_emails").insert({ year, profile_id: profileId, ...values });
    if (error?.code === "23505") return false;
    if (error) throw new Error("tax_statement_emails write failed");
    return true;
  }
  const { data, error } = await admin.from("tax_statement_emails").update(values)
    .eq("year", year).eq("profile_id", profileId).eq("status", "failed").eq("attempts", existing.attempts)
    .select("profile_id");
  if (error) throw new Error("tax_statement_emails write failed");
  return (data?.length ?? 0) > 0;
}

// deno-lint-ignore no-explicit-any
async function emailBatch(admin: any, year: number) {
  const config = mailConfig();
  const frozen = await loadFrozen<Statement>(admin, year);
  const ids = [...frozen.keys()];
  const [accounts, profiles, emails] = await Promise.all([
    byProfile(admin, "profiles", "id", ids, undefined, "id"),
    byProfile(admin, "teacher_payout_profile", "profile_id, paperless_dac7", ids),
    byProfile(admin, "tax_statement_emails", "profile_id, status, attempts, last_error, updated_at, first_send_at", ids, year),
  ]);

  // Everyone who wants it by e-mail, hasn't had it and can safely be tried.
  // No payout profile counts as paperless. A deleted account has no address.
  const waiting = ids.filter((id) =>
    accounts.has(id) && profiles.get(id)?.paperless_dac7 !== false && emails.get(id)?.status !== "sent" &&
    !needsReview(emails.get(id))
  );
  // Never tried first, then the longest ago, so failures can't block the queue.
  const lastTry = (id: string) => Date.parse(emails.get(id)?.updated_at ?? "") || 0;
  const picked = waiting
    .filter((id) => !(emails.get(id)?.last_error === "sending" && Date.now() - lastTry(id) < IN_FLIGHT_MS))
    .sort((a, b) => lastTry(a) - lastTry(b) || a.localeCompare(b))
    .slice(0, BATCH_SIZE);

  let sent = 0, failed = 0, called = false;
  for (const id of picked) {
    let to = "";
    let code: string | null = null;
    const { data, error: lookupError } = await admin.auth.admin.getUserById(id);
    if (lookupError && lookupError.status !== 404) code = "auth_lookup_failed";
    else to = data?.user?.email ?? "";
    if (!code && !to) code = "no_email";

    if (!await claim(admin, year, id, emails.get(id), !code)) continue;
    if (!code) {
      if (called) await new Promise((resolve) => setTimeout(resolve, SEND_GAP_MS));
      called = true;
      code = await send(config, to, statementMail(frozen.get(id)!.statement, config.appUrl, config.replyTo),
        // frozen_at in the key: a corrected (re-frozen) statement is a new mail.
        `tax-statement-${year}-${id}-${Date.parse(frozen.get(id)!.frozen_at)}`);
    }

    const now = new Date().toISOString();
    const { error } = await admin.from("tax_statement_emails")
      .update({ status: code ? "failed" : "sent", last_error: code, sent_at: code ? null : now, updated_at: now })
      .eq("year", year).eq("profile_id", id).neq("status", "sent");
    // The mail has already gone or not: keep going. The row stays 'sending' and
    // the retry carries the same Idempotency-Key.
    if (error) console.error("tax-statement: send not recorded");
    if (code) failed += 1;
    else sent += 1;
  }
  return { sent, failed, left: waiting.length - sent };
}

// deno-lint-ignore no-explicit-any
async function audit(admin: any, action: string, entityId: string, changes: Row) {
  const { error } = await admin.rpc("write_audit_log", {
    p_action: action,
    p_entity: "tax_statement",
    p_entity_id: entityId,
    p_changes: changes,
  });
  if (error) throw new Error("audit write failed");
}

const ADMIN_ACTIONS = ["admin_overview", "admin_statement", "admin_send_test", "admin_publish", "admin_email_batch"];
const TAX_ADMIN_ACTIONS = ["admin_publish", "admin_email_batch"];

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

  const admin = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  );

  try {
    const body = await req.json().catch(() => null);
    const action = String(body?.action ?? "");

    if (action === "my_years") {
      const [published, mine] = await Promise.all([
        admin.from("tax_statement_years").select("year").order("year", { ascending: false }),
        admin.from("tax_statements").select("year").eq("profile_id", user.id),
      ]);
      if (published.error || mine.error) throw new Error("tax_statements read failed");
      const held = new Set((mine.data ?? []).map((r: Row) => r.year));
      return json({ years: (published.data ?? []).map((r: Row) => r.year).filter((y: number) => held.has(y)) });
    }

    if (action !== "my_statement" && !ADMIN_ACTIONS.includes(action)) return json({ error: "not_found" }, 404);

    let taxAdmin = false;
    if (ADMIN_ACTIONS.includes(action)) {
      const { data: caller, error } = await admin.from("profiles").select("is_admin").eq("id", user.id).maybeSingle();
      if (error) throw new Error("caller read failed");
      if (caller?.is_admin !== true) return json({ error: "forbidden" }, 403);
      if (TAX_ADMIN_ACTIONS.includes(action) || action === "admin_statement") {
        const { data: allowed, error: permError } = await anonClient.rpc("has_admin_permission", { p: "view_tax_ids" });
        if (permError) throw new Error("permission check failed");
        taxAdmin = allowed === true;
        if (!taxAdmin && TAX_ADMIN_ACTIONS.includes(action)) return json({ error: "forbidden" }, 403);
      }
    }

    // Honoured on these three alone; every one of them is past the admin check.
    const sandbox = body?.include_sandbox === true &&
      ["admin_overview", "admin_statement", "admin_send_test"].includes(action);

    const year = body?.year;
    if (!Number.isInteger(year) || year < 2024 || year > parisYear()) return json({ error: "invalid_year" }, 400);
    const complete = year < parisYear();

    if (action === "my_statement") {
      if (!await publishedAt(admin, year)) return json({ error: "not_found" }, 404);
      const statement = await statementFor(admin, year, user.id);
      // Only the stored copy: never a live preview.
      return statement?.frozen_at ? json({ statement }) : json({ error: "not_found" }, 404);
    }

    if (action === "admin_overview") {
      const published = await publishedAt(admin, year);
      const live = sumPayments(await loadYearPayments(admin, year), { includeSandbox: sandbox });
      const frozen = published && !sandbox
        ? await loadFrozen<Statement>(admin, year)
        : new Map<string, { statement: Statement; frozen_at: string }>();
      // Both, so that a teacher refunded in full since publishing stays listed.
      const ids = [...new Set([...live.keys(), ...frozen.keys()])];
      const [profiles, accounts, emails] = await Promise.all([
        byProfile(admin, "teacher_payout_profile",
          "profile_id, legal_first_name, legal_last_name, company_name, paperless_dac7", ids),
        byProfile(admin, "profiles", "id, name", ids, undefined, "id"),
        byProfile(admin, "tax_statement_emails", "profile_id, status, last_error, first_send_at", ids, year),
      ]);
      const people = ids.map((id) => {
        const p = profiles.get(id);
        const legal = [p?.legal_first_name, p?.legal_last_name].filter(Boolean).join(" ");
        const name: string = legal || p?.company_name || accounts.get(id)?.name || "";
        return {
          sortKey: `${p?.legal_last_name || p?.company_name || name} ${p?.legal_first_name ?? ""} ${id}`,
          profile_id: id,
          name,
          paperless: profiles.get(id)?.paperless_dac7 !== false,
          email_status: emailStatus(emails.get(id), accounts.has(id)),
          account_deleted: !accounts.has(id),
          frozen: frozen.has(id),
          changed_since_publish: frozen.has(id) &&
            !sameTotals(live.get(id), totalsFromStatement(frozen.get(id)!.statement)),
        };
      }).sort((a, b) => a.sortKey.localeCompare(b.sortKey)).map(({ sortKey: _, ...person }) => person);
      const count = (test: (p: typeof people[number]) => boolean) => people.filter(test).length;
      return json({
        year,
        complete,
        published_at: published,
        frozen_at: [...frozen.values()].map((f) => f.frozen_at).sort()[0] ?? null,
        changed_since_publish: count((p) => p.changed_since_publish),
        not_frozen: published && !sandbox ? count((p) => !p.frozen) : 0,
        teachers: people.length,
        paperless: count((p) => p.paperless),
        paper: count((p) => !p.paperless),
        emailed: count((p) => p.email_status === "sent"),
        email_failed: count((p) => p.email_status === "failed"),
        needs_review: count((p) => p.email_status === "needs_review"),
        no_email: count((p) => p.email_status === "no_email"),
        left_to_email: count((p) =>
          p.paperless && !p.account_deleted && (!published || p.frozen) &&
          p.email_status !== "sent" && p.email_status !== "needs_review"
        ),
        people,
        ...(sandbox ? { sandbox: true } : {}),
      });
    }

    if (action === "admin_statement" || action === "admin_send_test") {
      const profileId = String(body?.profile_id ?? "").toLowerCase();
      if (!UUID.test(profileId)) return json({ error: "not_found" }, 404);
      const statement = await statementFor(admin, year, profileId, sandbox);
      if (!statement) return json({ error: "not_found" }, 404);
      const changes = { year, profile_id: profileId, by: user.id, include_sandbox: sandbox };

      if (action === "admin_statement") {
        // Audit first: no record, no data.
        await audit(admin, "tax.statement_view", profileId, changes);
        if (taxAdmin) return json({ statement });
        const hide = (v: unknown) => (v === null ? null : "•••");
        const s = statement.seller;
        return json({
          statement: {
            ...statement,
            seller: {
              ...s,
              birth_date: hide(s.birth_date),
              address_line1: hide(s.address_line1),
              address_line2: hide(s.address_line2),
              postal_code: hide(s.postal_code),
              city: hide(s.city),
            },
          },
        });
      }

      if (!user.email) return json({ error: "no_email" }, 400);
      const config = mailConfig();
      await audit(admin, "tax.statement_test", profileId, changes);
      const mail = statementMail(statement, config.appUrl, config.replyTo);
      if (await send(config, user.email, { ...mail, subject: `[TEST] ${sandbox ? "[SANDBOX] " : ""}${mail.subject}` })) {
        return json({ error: "server_error" }, 502);
      }
      const [local, domain] = user.email.split("@");
      return json({ ok: true, to: `${local.slice(0, 1)}•••@${domain}`, ...(sandbox ? { sandbox: true } : {}) });
    }

    if (action === "admin_publish") {
      if (!complete) return json({ error: "not_complete" }, 409);
      // Audit first: no record, no publication.
      await audit(admin, "tax.statements_publish", String(year), { year, by: user.id });
      return json({ ok: true, published_at: await publish(admin, year, user.id) });
    }

    // admin_email_batch
    if (!await publishedAt(admin, year)) return json({ error: "not_published" }, 409);
    // No record of who started it, no sending.
    await audit(admin, "tax.statements_email_start", String(year), { year, by: user.id });
    const result = await emailBatch(admin, year);
    // The mails are already gone: a failed audit write must not hide the counts.
    await audit(admin, "tax.statements_email", String(year), {
      year, sent: result.sent, failed: result.failed, by: user.id,
    }).catch(() => console.error("tax-statement: batch audit failed", year, result.sent, result.failed));
    return json(result);
  } catch (err) {
    // Messages above never carry personal data or identifier values.
    console.error("tax-statement failed", (err as Error)?.message);
    return json({ error: "server_error" }, 500);
  }
});
