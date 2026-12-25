import React, { useCallback, useEffect, useRef, useState } from "react";
import { supabase } from "../../lib/supabase.js";
import { PO } from "./tokens.js";
import { DocGlyph, OkCircleIcon } from "./icons.jsx";
import { Button, Checkbox, EligibleCountries, Hero, PoStyle, eligibleCountryNames } from "./ui.jsx";
import PayoutFlow, { statusText } from "./PayoutFlow.jsx";
import TaxStatements from "./TaxStatements.jsx";
import { fetchPayoutAccount, fetchPayoutProfile, refreshStripeStatus } from "./api.js";

// The body of Settings → Payout account: the entry card, the status card, and
// the full-screen setup flow. Reads my_payout_profile() and the account row.

export default function PayoutSection({ profileId, compliance, authEmail, countries, deps, onDone, onProfileSaved }) {
  const [profile, setProfile] = useState(undefined);   // undefined = loading, null = none
  const [account, setAccount] = useState(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [flow, setFlow] = useState(null);               // null | { step }
  const [flowKey, setFlowKey] = useState(0);
  const refreshed = useRef(false);

  const reload = useCallback(async () => {
    try {
      const [p, a] = await Promise.all([fetchPayoutProfile(), fetchPayoutAccount(profileId)]);
      setProfile(p); setAccount(a); setLoadFailed(false);
    } catch { setLoadFailed(true); setProfile((cur) => (cur === undefined ? null : cur)); }
  }, [profileId]);
  useEffect(() => { reload(); }, [reload]);

  // Once per visit, when a Stripe account exists, ask Stripe for the latest
  // requirements, last4 and bank. Best effort: the webhook is the truth.
  useEffect(() => {
    if (refreshed.current || profile === undefined) return;
    if (account && account.stripe_onboarding_status && account.stripe_onboarding_status !== "not_started") {
      refreshed.current = true;
      refreshStripeStatus().then(reload, () => {});
    }
  }, [profile, account, reload]);

  // Back from Stripe's own page (?payouts=return): refresh the stored status once.
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get("payouts") !== "return") return;
    refreshStripeStatus().then(reload, () => {});
  }, [reload]);

  const open = (step) => { setFlowKey((k) => k + 1); setFlow({ step }); };

  if (flow) {
    return (
      <PayoutFlow key={flowKey} initialStep={flow.step} profile={profile} compliance={compliance || {}} authEmail={authEmail} countries={countries} deps={deps}
        onExit={() => { setFlow(null); reload(); }}
        onSaved={() => { reload(); onProfileSaved && onProfileSaved(); }}
        onFinished={async () => { await reload(); setFlow(null); }} />
    );
  }

  // The saved country of establishment, when it is known and not payable yet.
  const estRow = compliance && compliance.establishment ? (countries || []).find((c) => c.iso2 === compliance.establishment) : null;
  const closedRow = estRow && estRow.teacher_paid_lessons_enabled !== true ? estRow : null;

  if (profile === undefined) return <p role="status" style={{ fontSize: 14, color: PO.textSecondary }}>Loading…</p>;

  return (
    <div className="po-root" style={{ "--po-font": deps.fontFamily }}>
      <PoStyle />
      {loadFailed && <p role="alert" style={{ fontSize: 13.5, color: PO.error, margin: "0 0 12px" }}>We couldn't load your payout account. Please try again in a moment.</p>}
      {!profile || !profile.submitted_at
        ? (closedRow
            ? <ClosedCard name={deps.countryLabel(closedRow, deps.lang)} names={eligibleCountryNames(countries, deps.countryLabel, deps.lang)} onChange={() => open(1)} />
            : <EntryCard disabled={!compliance || !compliance.loaded} onStart={() => open(1)} />)
        : <StatusView profile={profile} account={account} compliance={compliance || {}} countries={countries} deps={deps}
            onContinue={() => open(4)} onUpdate={() => open(1)} onDone={onDone} onChanged={reload} />}
    </div>
  );
}

function EntryCard({ onStart, disabled }) {
  return (
    <section style={{ border: `1px solid ${PO.cardBorder}`, borderRadius: PO.cardRadius, background: "#fff", boxShadow: PO.cardShadow, padding: "10px 16px 18px" }}>
      <Hero glyph={<DocGlyph />} title="Set up your payout account" subtitle="Takes about 5 minutes. You can stop and finish later." />
      <div style={{ marginTop: 18 }}>
        <Button disabled={disabled} onClick={onStart}>Set up payout account</Button>
      </div>
    </section>
  );
}

function ClosedCard({ name, names, onChange }) {
  return (
    <section style={{ border: `1px solid ${PO.cardBorder}`, borderRadius: PO.cardRadius, background: "#fff", boxShadow: PO.cardShadow, padding: "10px 16px 18px" }}>
      <Hero glyph={<DocGlyph />} title={`Payouts aren't available in ${name}`}
        subtitle="Artium can't pay teachers based there yet. Paid lessons are only open in countries where our payment provider, Stripe, can pay you. Teaching is off on your profile while payouts aren't available, and we'll let you know when that changes." />
      <div style={{ marginTop: 6, textAlign: "center" }}><EligibleCountries names={names} /></div>
      <div style={{ marginTop: 18 }}>
        <Button variant="secondary" onClick={onChange}>Change my country</Button>
      </div>
    </section>
  );
}

function Row({ label, children }) {
  return (
    <div style={{ padding: "9px 0" }}>
      <div style={{ fontSize: 12.5, color: PO.textSecondary }}>{label}</div>
      <div style={{ marginTop: 2, fontSize: 15.5, fontWeight: 700, color: PO.text, wordBreak: "break-word" }}>{children}</div>
    </div>
  );
}

function StatusView({ profile: p, account, compliance, countries, deps, onContinue, onUpdate, onDone, onChanged }) {
  const { countryLabel, lang } = deps;
  const nameOf = (iso) => { const r = (countries || []).find((c) => c.iso2 === iso); return r ? countryLabel(r, lang) : (iso || ""); };
  const ready = account?.payout_status === "ready";
  const due = Array.isArray(account?.requirements_due) ? account.requirements_due : (account?.requirements_due && typeof account.requirements_due === "object" ? Object.keys(account.requirements_due) : []);
  const action = !ready && due.length > 0;
  const restricted = !ready && !action && (account?.payout_status === "disabled" || account?.payout_status === "restricted");
  const pending = !ready && !action && !restricted && account?.payout_status === "pending";
  const tone = ready ? { c: PO.ok, bg: PO.okBg } : (action || restricted) ? { c: PO.error, bg: PO.redBg } : pending ? { c: PO.amber, bg: PO.amberBg } : { c: PO.textSecondary, bg: PO.calloutBg };
  const [paper, setPaper] = useState(!!p.paperless_dac7);
  const [paperMsg, setPaperMsg] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => { setPaper(!!p.paperless_dac7); }, [p.paperless_dac7]);

  const name = [p.legal_first_name, p.legal_last_name].filter(Boolean).join(" ");
  const est = compliance.establishment || p.address_country;

  // The paperless choice is its own server call: it never touches the tax numbers.
  async function togglePaper(v) {
    setPaper(v); setPaperMsg(""); setBusy(true);
    let ok = false;
    try { const { data, error } = await supabase.rpc("set_payout_paperless", { p_value: v }); ok = !error && data !== null && data !== undefined; } catch { ok = false; }
    setBusy(false);
    if (ok) { onChanged(); return; }
    setPaper(!!p.paperless_dac7);
    setPaperMsg("We couldn't save this. Please try again.");
  }

  const taxLine = p.has_tin
    ? <>{"•••••••••••"}{p.tin_last2}{p.tin_country ? <span style={{ fontWeight: 500, color: PO.textSecondary }}> · {nameOf(p.tin_country)}</span> : null}</>
    : p.no_tin_issued ? "No tax number issued in your country" : null;

  return (
    <div>
      <h2 style={{ margin: "0 0 4px", fontSize: 22, fontWeight: 700, color: PO.text }}>Payout account</h2>
      <section style={{ marginTop: 12, border: `1px solid ${PO.cardBorder}`, borderRadius: PO.cardRadius, background: "#fff", boxShadow: PO.cardShadow, overflow: "hidden" }}>
        <div style={{ background: tone.bg, padding: "10px 16px", fontSize: 14, fontWeight: 700, color: PO.text }}>{nameOf(est)}</div>
        <div style={{ padding: "14px 16px 6px" }}>
          <p role="status" style={{ margin: 0, fontSize: 15.5, fontWeight: 700, color: tone.c, display: "flex", gap: 7, alignItems: "center" }}>
            {ready && <OkCircleIcon />}
            {ready ? "Your payout account is ready."
              : action ? "Action needed: Stripe needs a few more details to verify you."
              : restricted ? "Stripe has restricted your payout account. Please contact us at contact@art-ium.com."
              : pending ? "Stripe is checking your details."
              : "Your payout account isn't connected to a bank yet."}
          </p>
          {ready && <p style={{ margin: "6px 0 0", fontSize: 14, lineHeight: 1.45, color: PO.textSecondary }}>You can now receive paid bookings. No further action is needed.</p>}
          {ready && <p style={{ margin: "6px 0 0", fontSize: 14, lineHeight: 1.45, color: PO.textSecondary }}>You're paid automatically 48 hours after each lesson starts: Artium sends the money from your Stripe account to your bank, where it usually arrives within a few business days.</p>}
          {!ready && !restricted && (
            <div style={{ marginTop: 12 }}>
              <Button onClick={onContinue}>{action ? "Resume Stripe setup" : "Continue setup"}</Button>
            </div>
          )}
          <h3 style={{ margin: "16px 0 0", paddingBottom: 6, borderBottom: `1px solid ${PO.cardBorder}`, fontSize: 16, fontWeight: 700 }}>Your information</h3>
          <Row label="Legal name">{name}{p.company_name ? ` · ${p.company_name}` : ""}</Row>
          <Row label="Status">{p.legal_status === "sole_trader" && p.additional_activity ? "Additional activity (existing SIRET)" : statusText(p.legal_status, est)}</Row>
          {taxLine && <Row label="Tax number">{taxLine}</Row>}
          {p.has_siret && <Row label="SIRET">{"••••••••••••"}{p.siret_last2}</Row>}
          {p.has_vat && <Row label="VAT number">{"•••••••••"}{p.vat_last2}</Row>}
          {p.has_business_reg && <Row label="Company registration number">{"••••••"}{p.business_reg_last2}</Row>}
          <Row label="Address">
            <span style={{ display: "block" }}>{[p.address_line1, p.address_line2].filter(Boolean).join(", ")}</span>
            <span style={{ display: "block" }}>{[p.postal_code, p.city].filter(Boolean).join(" ")}</span>
            <span style={{ display: "block" }}>{nameOf(p.address_country)}</span>
          </Row>
          <Row label="Payout method">
            {account?.payout_method_last4
              ? <>IBAN •••• {account.payout_method_last4}{account.payout_method_bank ? <span style={{ display: "block", fontWeight: 500, color: PO.textSecondary }}>{account.payout_method_bank}</span> : null}</>
              : <span style={{ fontWeight: 500, color: PO.textSecondary }}>Not connected yet</span>}
          </Row>
          <div style={{ paddingBottom: 8 }} />
        </div>
      </section>

      <details style={{ marginTop: 18, borderBottom: `1px solid ${PO.cardBorder}`, paddingBottom: 10 }}>
        <summary style={{ cursor: "pointer", fontSize: 15.5, fontWeight: 700, color: PO.text, padding: "6px 0" }}>Get your yearly tax statement by email</summary>
        <Checkbox checked={paper} onChange={togglePaper}>I want paperless delivery. Send my yearly tax statement by email.</Checkbox>
        <p style={{ margin: "2px 0 0 29px", fontSize: 13, color: PO.textSecondary }}>Save paper, and get your documents online instead of in the mail.</p>
        {paperMsg && <p role="alert" style={{ margin: "6px 0 0 29px", fontSize: 13, color: PO.error }}>{paperMsg}</p>}
      </details>

      <TaxStatements fontFamily={deps.fontFamily} />

      {/* "Update" takes the place of the old "Done" button (owner, 2026-12-20):
          the back arrow at the top already closes the page. */}
      <div style={{ marginTop: 20 }}>
        <Button onClick={onUpdate}>Update</Button>
      </div>
    </div>
  );
}
