// DAC7 export for the accountant (Stage 6, Admin > Tax & DAC7).
//
// POST { year } (2024 .. current year) with the admin's user JWT. The JWT is
// verified with the anon client's getUser(), then profiles.is_admin is read with
// the service role; anything else is 403 forbidden. Deploy with JWT verification
// left on (the default):
//   supabase functions deploy admin-tax-export
// Secret needed: TAX_DATA_KEY (same one as save-payout-profile). Missing -> 500.
//
// Response: text/csv; charset=utf-8, UTF-8 BOM, ';' separated (French Excel),
// amounts in euros with a decimal comma, attachment artium-dac7-<year>.csv.
// One row per teacher with at least one paid lesson created in the calendar
// year (Paris time; status paid or partially_refunded). Errors are JSON:
// { error: 'forbidden' | 'invalid_year' | 'server_error' }.
//
// Amounts per payment, refunds counted payment by payment:
//   gross_eur          what the learner paid minus what was refunded
//   net_to_teacher_eur the teacher's share minus the same proportional share
//                      of the refund (the formula release-transfers pays)
//   commission_eur     gross_eur minus net_to_teacher_eur (Artium's fee,
//                      reduced proportionally by refunds)
// Quarters follow the payment's created_at (Paris), the only payment date the
// ledger keeps.
//
// Tax identifiers (tin, siret, vat, business_reg): decrypted only when the
// caller holds the 'view_tax_ids' permission (has_admin_permission, evaluated
// with the caller's own JWT). Otherwise they appear masked ("•••" + last 2) and
// with_tax_ids is 'no' on every row. The same permission also guards the rest
// of the DAC7 personal data: without it birth_date, address_line1,
// address_line2, postal_code and city are "•••" too (names, countries and
// amounts stay). The export is audited BEFORE any data is
// returned ('tax.export': year, rows, with_tax_ids, by); if the audit can't be
// written nothing is returned. Identifier values are never logged.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Expose-Headers": "Content-Disposition",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}

// DAC7 applies to residents of EU member states.
const EU = new Set([
  "AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR", "HU", "IE",
  "IT", "LV", "LT", "LU", "MT", "NL", "PL", "PT", "RO", "SK", "SI", "ES", "SE",
]);

// ---------------------------------------------------------------------
// Decryption: same format as save-payout-profile. base64(0x01 || iv (12) ||
// ciphertext), AES-256-GCM, additional data "<profile_id>:<field>".
// ---------------------------------------------------------------------
const KEY_VERSION = 1;
const aad = (profileId: string, field: string) => new TextEncoder().encode(`${profileId}:${field}`);
function b64decode(s: string) {
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}

async function loadKey() {
  const raw = Deno.env.get("TAX_DATA_KEY");
  if (!raw) throw new Error("TAX_DATA_KEY missing");
  const bytes = b64decode(raw.trim());
  if (bytes.length !== 32) throw new Error("TAX_DATA_KEY wrong length");
  return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["decrypt"]);
}

async function decrypt(key: CryptoKey, cipher: string | null, profileId: string, field: string) {
  if (!cipher) return null;
  try {
    const bytes = b64decode(cipher);
    if (bytes[0] !== KEY_VERSION) return null;
    const pt = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: bytes.slice(1, 13), additionalData: aad(profileId, field) },
      key,
      bytes.slice(13),
    );
    return new TextDecoder().decode(pt);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------
// A cell that starts with = + - @ (or a tab / CR) would be run as a formula by
// Excel: prefix it with an apostrophe. Then quote when it holds ; " or a newline.
function cell(v: unknown) {
  let s = v === null || v === undefined ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[;"\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
const eur = (cents: number) => (cents / 100).toFixed(2).replace(".", ",");

type Sums = { n: number; gross: number; commission: number; net: number };
const zero = (): Sums => ({ n: 0, gross: 0, commission: 0, net: 0 });

const parisMonth = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Paris", month: "numeric" });

const COLUMNS = [
  "profile_id", "legal_first_name", "legal_last_name", "company_name", "legal_status", "birth_date",
  "address_line1", "address_line2", "postal_code", "city", "address_country",
  "residence_country", "tax_residence_country", "establishment_country",
  "dac7_reportable", "dac7_note",
  "tin", "tin_country", "siret", "vat", "business_reg", "with_tax_ids",
  ...["q1", "q2", "q3", "q4", "year"].flatMap((q) => [
    `${q}_lessons_count`, `${q}_gross_eur`, `${q}_commission_eur`, `${q}_net_to_teacher_eur`,
  ]),
  "bank_account_identifier",
];

const chunk = <T>(a: T[], n: number) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));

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
      return json({ error: "invalid_year" }, 400);
    }
    const year = body?.year;
    if (!Number.isInteger(year) || year < 2024 || year > new Date().getUTCFullYear()) {
      return json({ error: "invalid_year" }, 400);
    }

    // Checked up front, with or without the permission: a missing key is a
    // broken deployment, not something to paper over with masked values.
    const key = await loadKey();

    const { data: allowed, error: permError } = await anonClient.rpc("has_admin_permission", { p: "view_tax_ids" });
    if (permError) throw new Error("permission check failed");
    const withTaxIds = allowed === true;

    // ---- the year's paid lessons (Paris calendar year; January is +01:00) ----
    const from = `${year}-01-01T00:00:00+01:00`;
    const to = `${year + 1}-01-01T00:00:00+01:00`;
    const perTeacher = new Map<string, { q: Sums[]; total: Sums }>();
    for (let offset = 0; ; offset += 1000) {
      const { data: rows, error } = await adminClient
        .from("payments")
        .select("teacher_profile_id, created_at, gross_amount_cents, teacher_amount_cents, refunded_cents")
        .eq("kind", "lesson")
        .in("status", ["paid", "partially_refunded"])
        .not("teacher_profile_id", "is", null)
        .gte("created_at", from)
        .lt("created_at", to)
        .order("created_at", { ascending: true })
        .order("id", { ascending: true })
        .range(offset, offset + 999);
      if (error) throw new Error("payments read failed");
      for (const r of rows ?? []) {
        const gross = r.gross_amount_cents as number;
        const refunded = Math.min(r.refunded_cents as number, gross);
        const share = r.teacher_amount_cents as number;
        const net = share - (gross > 0 ? Math.round(share * refunded / gross) : 0);
        const grossNet = gross - refunded;
        const quarter = Math.floor((Number(parisMonth.format(new Date(r.created_at as string))) - 1) / 3);
        let t = perTeacher.get(r.teacher_profile_id as string);
        if (!t) perTeacher.set(r.teacher_profile_id as string, t = { q: [zero(), zero(), zero(), zero()], total: zero() });
        for (const s of [t.q[quarter], t.total]) {
          s.n += 1;
          s.gross += grossNet;
          s.net += net;
          s.commission += grossNet - net;
        }
      }
      if (!rows || rows.length < 1000) break;
    }

    // ---- who they are ----
    const ids = [...perTeacher.keys()];
    const byId = <T extends Record<string, any>>(rows: T[] | null, idField: string) =>
      new Map((rows ?? []).map((r) => [r[idField] as string, r]));
    const profiles = new Map<string, any>();
    const compliance = new Map<string, any>();
    const taxIds = new Map<string, any>();
    for (const part of chunk(ids, 100)) {
      const [pp, c, tx] = await Promise.all([
        adminClient.from("teacher_payout_profile")
          .select("profile_id, legal_first_name, legal_last_name, company_name, legal_status, birth_date, address_line1, address_line2, postal_code, city, address_country")
          .in("profile_id", part),
        adminClient.from("teacher_compliance")
          .select("profile_id, residence_country, tax_residence_country, establishment_country")
          .in("profile_id", part),
        adminClient.from("teacher_tax_ids")
          .select("profile_id, tin_cipher, tin_last2, tin_country, siret_cipher, siret_last2, vat_cipher, vat_last2, business_reg_cipher, business_reg_last2")
          .in("profile_id", part),
      ]);
      if (pp.error || c.error || tx.error) throw new Error("teacher data read failed");
      byId(pp.data, "profile_id").forEach((v, k) => profiles.set(k, v));
      byId(c.data, "profile_id").forEach((v, k) => compliance.set(k, v));
      byId(tx.data, "profile_id").forEach((v, k) => taxIds.set(k, v));
    }

    // Clear value for an authorised admin, "•••" + last 2 otherwise.
    const identifier = async (id: string, field: string) => {
      const t = taxIds.get(id);
      const cipher: string | null = t?.[`${field}_cipher`] ?? null;
      if (!cipher) return "";
      if (!withTaxIds) {
        const last2: string | null = t?.[`${field}_last2`] ?? null;
        return `•••${last2 ?? ""}`;
      }
      return (await decrypt(key, cipher, id, field)) ?? "[unreadable]";
    };

    // ---- rows ----
    const lines: string[] = [COLUMNS.join(";")];
    // Sorted by legal name, so the accountant can find someone.
    const sorted = ids.sort((a, b) => {
      const pa = profiles.get(a), pb = profiles.get(b);
      return `${pa?.legal_last_name ?? "~"} ${pa?.legal_first_name ?? ""} ${a}`
        .localeCompare(`${pb?.legal_last_name ?? "~"} ${pb?.legal_first_name ?? ""} ${b}`);
    });
    for (const id of sorted) {
      const p = profiles.get(id) ?? {};
      const c = compliance.get(id) ?? {};
      const t = taxIds.get(id);
      const money = perTeacher.get(id)!;
      const reportable = c.residence_country ? (EU.has(c.residence_country) ? "yes" : "no") : "unknown";
      // Blank stays blank; a value is hidden unless the caller holds the permission.
      const personal = (v: unknown) => (withTaxIds || v === null || v === undefined || v === "" ? v : "•••");
      const row: unknown[] = [
        id, p.legal_first_name, p.legal_last_name, p.company_name, p.legal_status, personal(p.birth_date),
        personal(p.address_line1), personal(p.address_line2), personal(p.postal_code), personal(p.city), p.address_country,
        c.residence_country, c.tax_residence_country, c.establishment_country,
        reportable, "[accountant to confirm]",
        await identifier(id, "tin"), t?.tin_country, await identifier(id, "siret"),
        await identifier(id, "vat"), await identifier(id, "business_reg"), withTaxIds ? "yes" : "no",
      ];
      for (const s of [...money.q, money.total]) row.push(s.n, eur(s.gross), eur(s.commission), eur(s.net));
      row.push("held by Stripe (not available to the platform)");
      lines.push(row.map(cell).join(";"));
    }

    // Audit first: no record, no data.
    const { error: auditError } = await adminClient.rpc("write_audit_log", {
      p_action: "tax.export",
      p_entity: "tax_export",
      p_entity_id: String(year),
      p_changes: { year, rows: sorted.length, with_tax_ids: withTaxIds, by: user.id },
    });
    if (auditError) throw new Error("audit write failed");

    return new Response("﻿" + lines.join("\r\n") + "\r\n", {
      status: 200,
      headers: {
        ...CORS,
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="artium-dac7-${year}.csv"`,
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    // Messages above never carry personal data or identifier values.
    console.error("admin-tax-export failed", (err as Error)?.message);
    return json({ error: "server_error" }, 500);
  }
});
