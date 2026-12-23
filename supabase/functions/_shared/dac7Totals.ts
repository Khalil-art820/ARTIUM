// DAC7 figures per teacher for one calendar year (Paris time). The one place
// they are computed: the accountant's CSV (admin-tax-export) and the teacher's
// yearly statement (tax-statement) both use it, so the two always agree.
//
// Amounts per payment, refunds counted payment by payment:
//   gross       what the learner paid minus what was refunded
//   net         the teacher's share minus the same proportional share of the
//               refund (the formula release-transfers pays)
//   commission  gross minus net
// Quarters follow the payment's created_at (Paris), the only payment date the
// ledger keeps.
//
// Sandbox payments are left out (owner, 2026-12-23): the live site and the
// Stripe sandbox share one database, and the only marker of a sandbox payment
// is its Checkout Session id ("cs_test_..." vs "cs_live_..."). A row with no
// session id (the link failed after checkout) is kept: it can't be shown to
// be a test, and leaving out a real lesson is the worse mistake.

export const isSandboxPayment = (checkoutSessionId: string | null | undefined) =>
  typeof checkoutSessionId === "string" && checkoutSessionId.startsWith("cs_test_");

export type Sums = { n: number; gross: number; commission: number; net: number };
export type TeacherTotals = { q: Sums[]; total: Sums };
export type PaymentRow = {
  teacher_profile_id: string;
  created_at: string;
  gross_amount_cents: number;
  teacher_amount_cents: number;
  refunded_cents: number;
  checkout_session_id?: string | null;
};

const zero = (): Sums => ({ n: 0, gross: 0, commission: 0, net: 0 });

const parisMonth = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Paris", month: "numeric" });

// includeSandbox is for the admin's test views only (tax-statement): never for
// anything filed, frozen, published or sent to a teacher.
export function sumPayments(rows: PaymentRow[], { includeSandbox = false } = {}): Map<string, TeacherTotals> {
  const perTeacher = new Map<string, TeacherTotals>();
  for (const r of rows) {
    if (!includeSandbox && isSandboxPayment(r.checkout_session_id)) continue;
    const gross = r.gross_amount_cents;
    const refunded = Math.min(r.refunded_cents, gross);
    const share = r.teacher_amount_cents;
    const net = share - (gross > 0 ? Math.round(share * refunded / gross) : 0);
    const grossNet = gross - refunded;
    const quarter = Math.floor((Number(parisMonth.format(new Date(r.created_at))) - 1) / 3);
    let t = perTeacher.get(r.teacher_profile_id);
    if (!t) perTeacher.set(r.teacher_profile_id, t = { q: [zero(), zero(), zero(), zero()], total: zero() });
    for (const s of [t.q[quarter], t.total]) {
      s.n += 1;
      s.gross += grossNet;
      s.net += net;
      s.commission += grossNet - net;
    }
  }
  return perTeacher;
}

// The year's paid lessons (Paris calendar year; January is +01:00), paginated.
// `client` is a service-role Supabase client. teacherIds limits the read to
// those teachers; left out, it reads everyone.
// deno-lint-ignore no-explicit-any
export async function loadYearPayments(client: any, year: number, teacherIds?: string[]): Promise<PaymentRow[]> {
  const from = `${year}-01-01T00:00:00+01:00`;
  const to = `${year + 1}-01-01T00:00:00+01:00`;
  // One pass for everyone, or one per 100 ids (URL length).
  const parts: (string[] | null)[] = [];
  if (!teacherIds) parts.push(null);
  else for (let i = 0; i < teacherIds.length; i += 100) parts.push(teacherIds.slice(i, i + 100));

  const all: PaymentRow[] = [];
  for (const part of parts) {
    for (let offset = 0; ; offset += 1000) {
      let query = client
        .from("payments")
        .select("teacher_profile_id, created_at, gross_amount_cents, teacher_amount_cents, refunded_cents, checkout_session_id")
        .eq("kind", "lesson")
        .in("status", ["paid", "partially_refunded"])
        .not("teacher_profile_id", "is", null)
        .gte("created_at", from)
        .lt("created_at", to);
      if (part) query = query.in("teacher_profile_id", part);
      const { data: rows, error } = await query
        .order("created_at", { ascending: true })
        .order("id", { ascending: true })
        .range(offset, offset + 999);
      if (error) throw new Error("payments read failed");
      all.push(...((rows ?? []) as PaymentRow[]));
      if (!rows || rows.length < 1000) break;
    }
  }
  return all;
}

// DAC7 applies to residents of EU member states.
const EU = new Set([
  "AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR", "HU", "IE",
  "IT", "LV", "LT", "LU", "MT", "NL", "PL", "PT", "RO", "SK", "SI", "ES", "SE",
]);

export function dac7Reportable(residenceCountry: string | null | undefined): "yes" | "no" | "unknown" {
  return residenceCountry ? (EU.has(residenceCountry) ? "yes" : "no") : "unknown";
}

// ---------------------------------------------------------------------
// Frozen statements (tax_statements): what teachers were sent for a
// published year. The export files the same amounts.
// ---------------------------------------------------------------------
export type Amounts = { lessons: number; gross_cents: number; commission_cents: number; net_cents: number };
export type FrozenFigures = { quarters: (Amounts & { q: number })[]; total: Amounts };

export function totalsFromStatement(s: FrozenFigures): TeacherTotals {
  const sums = (a: Amounts): Sums => ({ n: a.lessons, gross: a.gross_cents, commission: a.commission_cents, net: a.net_cents });
  return { q: s.quarters.map(sums), total: sums(s.total) };
}

// No entry (undefined) counts as all zeros: every lesson since refunded in full.
export function sameTotals(a: TeacherTotals | undefined, b: TeacherTotals | undefined): boolean {
  const flat = (t: TeacherTotals | undefined) =>
    [0, 1, 2, 3, 4].flatMap((i) => {
      const s = (i < 4 ? t?.q[i] : t?.total) ?? zero();
      return [s.n, s.gross, s.commission, s.net];
    }).join();
  return flat(a) === flat(b);
}

// null when the year isn't published.
// deno-lint-ignore no-explicit-any
export async function publishedAt(client: any, year: number): Promise<string | null> {
  const { data, error } = await client.from("tax_statement_years").select("published_at").eq("year", year).maybeSingle();
  if (error) throw new Error("tax_statement_years read failed");
  return data?.published_at ?? null;
}

// The stored copies for a year, keyed by teacher. The caller checks that the
// year is published.
// deno-lint-ignore no-explicit-any
export async function loadFrozen<S = FrozenFigures>(client: any, year: number, teacherId?: string) {
  const out = new Map<string, { statement: S; frozen_at: string }>();
  for (let offset = 0; ; offset += 1000) {
    let query = client.from("tax_statements").select("profile_id, statement, frozen_at").eq("year", year);
    if (teacherId) query = query.eq("profile_id", teacherId);
    const { data: rows, error } = await query.order("profile_id", { ascending: true }).range(offset, offset + 999);
    if (error) throw new Error("tax_statements read failed");
    for (const r of rows ?? []) out.set(r.profile_id, { statement: r.statement as S, frozen_at: r.frozen_at });
    if (!rows || rows.length < 1000) break;
  }
  return out;
}
