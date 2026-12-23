// deno test supabase/functions/_shared/dac7Totals.test.ts
import assert from "node:assert/strict";
import { dac7Reportable, type PaymentRow, sameTotals, sumPayments, totalsFromStatement } from "./dac7Totals.ts";

const row = (over: Partial<PaymentRow> = {}): PaymentRow => ({
  teacher_profile_id: "t1",
  created_at: "2026-05-10T12:00:00Z",
  gross_amount_cents: 5000,
  teacher_amount_cents: 4250,
  refunded_cents: 0,
  ...over,
});

Deno.test("no refund: commission is gross minus the teacher's share", () => {
  const t = sumPayments([row()]).get("t1")!;
  assert.deepEqual(t.total, { n: 1, gross: 5000, commission: 750, net: 4250 });
  assert.deepEqual(t.q[1], t.total);
});

Deno.test("partial refund reduces share and commission in proportion", () => {
  const t = sumPayments([row({ refunded_cents: 2500 })]).get("t1")!;
  assert.deepEqual(t.total, { n: 1, gross: 2500, commission: 375, net: 2125 });
});

Deno.test("full refund, or more than gross, leaves zero but counts the lesson", () => {
  const t = sumPayments([row({ refunded_cents: 5000 }), row({ refunded_cents: 6000 })]).get("t1")!;
  assert.deepEqual(t.total, { n: 2, gross: 0, commission: 0, net: 0 });
});

Deno.test("quarters follow Paris time across the new year", () => {
  // 00:30 on 1 January in Paris: the first quarter, not the fourth.
  const jan = sumPayments([row({ created_at: "2026-12-31T23:30:00Z" })]).get("t1")!;
  assert.equal(jan.q[0].n, 1);
  assert.equal(jan.q[3].n, 0);
  // 23:30 on 31 December in Paris: still the fourth.
  const dec = sumPayments([row({ created_at: "2026-12-31T22:30:00Z" })]).get("t1")!;
  assert.equal(dec.q[3].n, 1);
  // Summer time (+02:00): 22:30 UTC on 30 June is 1 July in Paris.
  const jul = sumPayments([row({ created_at: "2026-06-30T22:30:00Z" })]).get("t1")!;
  assert.equal(jul.q[2].n, 1);
});

Deno.test("rounding is per payment, and gross is always net plus commission", () => {
  // 850 * 333 / 1000 = 283.05 -> 283; 85 * 50 / 100 = 42.5 -> 43.
  const a = row({ gross_amount_cents: 1000, teacher_amount_cents: 850, refunded_cents: 333 });
  const b = row({ gross_amount_cents: 100, teacher_amount_cents: 85, refunded_cents: 50 });
  const t = sumPayments([a, b, b]).get("t1")!;
  assert.deepEqual(t.total, { n: 3, gross: 767, commission: 116, net: 651 });
  assert.equal(t.total.gross, t.total.net + t.total.commission);
});

Deno.test("teachers are kept apart", () => {
  const m = sumPayments([row(), row({ teacher_profile_id: "t2" }), row()]);
  assert.equal(m.get("t1")!.total.n, 2);
  assert.equal(m.get("t2")!.total.n, 1);
});

Deno.test("reportable follows EU residence", () => {
  assert.equal(dac7Reportable("FR"), "yes");
  assert.equal(dac7Reportable("CH"), "no");
  assert.equal(dac7Reportable(null), "unknown");
});

Deno.test("frozen figures round-trip, and a late refund shows as a difference", () => {
  const live = sumPayments([row(), row()]).get("t1")!;
  const amounts = (s: typeof live.total) => ({ lessons: s.n, gross_cents: s.gross, commission_cents: s.commission, net_cents: s.net });
  const frozen = totalsFromStatement({ quarters: live.q.map((s, i) => ({ q: i + 1, ...amounts(s) })), total: amounts(live.total) });
  assert.ok(sameTotals(frozen, live));
  assert.ok(!sameTotals(frozen, sumPayments([row(), row({ refunded_cents: 100 })]).get("t1")));
  assert.ok(!sameTotals(frozen, undefined));
});

Deno.test("sandbox payments are left out; live and unlinked ones count", () => {
  const totals = sumPayments([
    row({ checkout_session_id: "cs_test_a1" }),
    row({ teacher_profile_id: "t2", checkout_session_id: "cs_test_b2" }),
    row({ checkout_session_id: "cs_live_c3" }),
    row({ checkout_session_id: null }),
  ]);
  assert.equal(totals.get("t1")!.total.n, 2);
  assert.equal(totals.has("t2"), false);
});

Deno.test("sandbox rows are counted only when asked for", () => {
  const rows = [row({ checkout_session_id: "cs_live_1" }), row({ checkout_session_id: "cs_test_1" })];
  assert.equal(sumPayments(rows).get("t1")!.total.n, 1);
  assert.equal(sumPayments(rows, { includeSandbox: false }).get("t1")!.total.n, 1);
  assert.equal(sumPayments(rows, { includeSandbox: true }).get("t1")!.total.n, 2);
});
