import React, { Suspense, useEffect, useMemo, useRef, useState } from "react";
import { PO } from "./tokens.js";
import { CardGlyph, DocGlyph, IdCardGlyph, LockIcon } from "./icons.jsx";
import {
  BottomSheet, Button, Callout, Checkbox, EligibleCountries, Hero, LegalText, PayoutScreen, PickerField, RadioRow,
  ReadOnlyField, SelectField, SheetRow, StickyFooter, TextField, eligibleCountryNames,
} from "./ui.jsx";
import {
  ageOn, compact, digits, maxBirthDate, needsCompanyName, normVat, statusOptions, taxPlan, tinLabel,
  validBizReg, validEmail, validFrPostcode, validName, normBizReg, validNumeroFiscal, validSiret, validTinGeneric, validVat,
} from "./rules.js";
import { supabase } from "../../lib/supabase.js";
import { createEmbeddedSession, refreshStripeStatus, savePayoutProfile, startHostedOnboarding, stripeKey } from "./api.js";

const EmbeddedOnboarding = React.lazy(() => import("./EmbeddedOnboarding.jsx"));

// Stripe wants a full locale; these are the app's eight languages.
const STRIPE_LOCALE = { en: "en-US", de: "de-DE", es: "es-ES", fr: "fr-FR", it: "it-IT", nl: "nl-NL", pl: "pl-PL", "pt-BR": "pt-BR" };

/* ---- Words ---- */
// Legal status, in the member's own situation. FR offers four, elsewhere two.
export function statusText(status, establishment, additional) {
  const fr = establishment === "FR";
  if (status === "individual") return fr ? "Particulier" : "Individual";
  if (status === "sole_trader" && additional) return "Additional activity of my existing registration";
  if (status === "sole_trader") return "Micro-entrepreneur / Entrepreneur individuel (EI)";
  if (status === "company") return fr ? "Société (SASU, EURL, SARL, SAS…)" : "Business / company";
  if (status === "association") return "Association";
  return "";
}
const STATUS_DESC = {
  individual_fr: "I give lessons as a private individual and declare the income myself.",
  sole_trader_fr: "I have a SIRET.",
  additional_fr: "I already have a SIRET for another activity and declare these lessons as an additional activity.",
};

// One plain sentence per server code. Never the server's own text.
const SAVE_MSG = {
  not_eligible: "Payouts open once your conservatory verification is approved.",
  where_you_work_missing: "Go back to the first step and choose where you live and work.",
  invalid_name: "Enter your name as it appears on your ID.",
  invalid_birth_date: "Enter a valid date of birth.",
  too_young: "You must be 18 or older to receive payouts.",
  invalid_status: "Choose your legal status again.",
  invalid_address: "Check your address.",
  invalid_phone: "Enter your phone number with its country code, for example +33 6 12 34 56 78.",
  invalid_email: "Enter a valid email address.",
  invalid_tin: "This tax number doesn't look right. Check it and try again.",
  tin_required: "Enter your tax number, or tick the box below if your country doesn't issue one.",
  invalid_siret: "This SIRET doesn't look right. Please check the 14 digits.",
  siret_required: "Enter your SIRET.",
  invalid_vat: "This VAT number doesn't look right.",
  business_reg_required: "Enter your company registration number.",
  invalid_business_reg: "This registration number doesn't look right.",
  missing_company_name: "Enter your company name.",
  certification_required: "Please tick this box to continue.",
  invalid_request: "Please check your details and try again.",
  server_error: "Something went wrong on our side. Please try again.",
};
// Which field a code belongs under, when the server doesn't say.
const SAVE_FIELD = {
  invalid_name: "first", invalid_birth_date: "dob", too_young: "dob", invalid_address: "line1", invalid_phone: "phone", invalid_email: "email",
  invalid_tin: "tin", tin_required: "tin", invalid_siret: "siret", siret_required: "siret", invalid_vat: "vat",
  business_reg_required: "bizReg", invalid_business_reg: "bizReg", missing_company_name: "company", certification_required: "certified",
};
const SERVER_FIELD = {
  legal_first_name: "first", legal_last_name: "last", birth_date: "dob", company_name: "company", address: "line1", line1: "line1", line2: "line2",
  postal_code: "postal", city: "city", country: "country", phone: "phone", payout_email: "email", email: "email",
  tin: "tin", siret: "siret", vat: "vat", business_reg: "bizReg",
};
const ONBOARD_MSG = {
  not_eligible: "Payouts open once your conservatory verification is approved.",
  profile_incomplete: "Please finish your information first, then connect your bank.",
  country_not_enabled: "Your country isn't enabled for teacher payouts on Artium yet. Your information is saved, and we'll let you know when payouts open.",
  where_you_work_missing: "Go back to the first step and choose where you live and work.",
  account_country_mismatch: "Your payment account was set up for another country. Please contact us at contact@art-ium.com so we can move it.",
  server_error: "We couldn't start the secure setup. Please try again.",
};
export const onboardMessage = (code) => ONBOARD_MSG[code] || ONBOARD_MSG.server_error;

const MASK = { tin: "•••••••••••", siret: "••••••••••••", vat: "•••••••••", biz: "••••••" };

function initialForm(profile, compliance, authEmail) {
  const p = profile || {};
  return {
    first: p.legal_first_name || "", last: p.legal_last_name || "", dob: p.birth_date || "",
    status: p.legal_status || "", additional: p.legal_status === "sole_trader" && !!p.additional_activity, company: p.company_name || "",
    line1: p.address_line1 || "", line2: p.address_line2 || "", postal: p.postal_code || "", city: p.city || "",
    country: p.address_country || compliance.residence || "",
    phone: compliance.phone || "", email: p.payout_email || authEmail || "",
    tin: "", noTin: !!p.no_tin_issued, siret: "", vat: "", bizReg: "",
    repTin: false, repSiret: false, repVat: false, repBiz: false,
    certified: false, paperless: p.paperless_dac7 ?? true,
  };
}

export default function PayoutFlow({ initialStep = 1, profile, compliance, authEmail, countries, deps, onExit, onSaved, onFinished }) {
  const { countryLabel, normalizePhone, validPhone, fontFamily, lang, isCountryErr, dbErrMsg } = deps;
  // Where the member lives and works: asked in step 1, saved when leaving it.
  // The two "same as" boxes are on unless a saved value differs.
  const [cmp, setCmp] = useState(() => ({
    residence: compliance.residence || "",
    establishment: compliance.establishment || "",
    taxResidence: compliance.taxResidence || "",
    sameEst: !compliance.establishment || compliance.establishment === compliance.residence,
    sameTax: !compliance.taxResidence || compliance.taxResidence === compliance.residence,
  }));
  const est = (cmp.sameEst ? cmp.residence : cmp.establishment) || "";
  const taxRes = (cmp.sameTax ? cmp.residence : cmp.taxResidence) || "";
  const [placeBusy, setPlaceBusy] = useState(false);
  const [placeMsg, setPlaceMsg] = useState("");
  const [step, setStep] = useState(initialStep);
  const [f, setF] = useState(() => initialForm(profile, compliance, authEmail));
  const [srv, setSrv] = useState({});           // field -> message from the server
  const [touched, setTouched] = useState({});
  const [general, setGeneral] = useState("");
  const [saving, setSaving] = useState(false);
  const [sheet, setSheet] = useState(false);
  const [help, setHelp] = useState(false);
  const [more, setMore] = useState(false);
  // Step 4
  const [phase, setPhase] = useState("form");   // form | embedded | fallback | finishing
  const [secret, setSecret] = useState(null);
  const [connecting, setConnecting] = useState(false);
  const [connectMsg, setConnectMsg] = useState("");
  const [notEnabled, setNotEnabled] = useState(false);
  const [needInfo, setNeedInfo] = useState(false);
  const stripeOk = !!stripeKey();

  const opts = statusOptions(est);
  useEffect(() => { if (f.status && !opts.includes(f.status)) setF((x) => ({ ...x, status: "" })); }, [est]); // eslint-disable-line
  // FR shows a 5th row after Micro/EI. It is still legal_status sole_trader;
  // only additional_activity differs, so tax questions are identical.
  const rows = est === "FR" ? opts.flatMap((s) => (s === "sole_trader" ? ["sole_trader", "additional"] : [s])) : opts;
  const plan = taxPlan({ establishment: est, taxResidence: taxRes, status: f.status });

  const set = (p) => {
    setF((x) => ({ ...x, ...p }));
    setSrv((s) => { const n = { ...s }; let ch = false; for (const k of Object.keys(p)) if (n[k]) { delete n[k]; ch = true; } return ch ? n : s; });
    setGeneral("");
  };
  const blur = (k) => () => setTouched((t) => (t[k] ? t : { ...t, [k]: true }));

  const countryRow = (iso) => (countries || []).find((c) => c.iso2 === iso);
  const countryName = (iso) => { const r = countryRow(iso); return r ? countryLabel(r, lang) : iso; };
  const countryOpts = useMemo(() => (countries || [])
    .filter((c) => c.teacher_registration_enabled !== false || c.iso2 === f.country)
    .map((c) => ({ iso2: c.iso2, label: countryLabel(c, lang) }))
    .sort((a, b) => a.label.localeCompare(b.label, lang)), [countries, f.country, lang]); // eslint-disable-line
  // Teacher-filtered: closed countries are hidden unless already chosen.
  const placeOpts = (cur) => (countries || [])
    .filter((c) => c.teacher_registration_enabled !== false || c.iso2 === cur)
    .map((c) => ({ iso2: c.iso2, label: countryLabel(c, lang) }))
    .sort((a, b) => a.label.localeCompare(b.label, lang));
  const setPlace = (patch) => { setCmp((x) => ({ ...x, ...patch })); setPlaceMsg(""); };
  const placeOk = !!(cmp.residence && est && taxRes);
  const row = countryRow(est);
  const countryClosed = !!row && row.teacher_paid_lessons_enabled !== true;
  const eligibleNames = useMemo(() => eligibleCountryNames(countries, countryLabel, lang), [countries, lang]); // eslint-disable-line
  // Whether teaching is on right now: saving an unpayable country turns it off.
  const [teachingOn, setTeachingOn] = useState(false);
  useEffect(() => {
    if (!deps || !deps.profileId) return undefined;
    let live = true;
    Promise.resolve(supabase.from("profiles").select("teaching_open, country_code").eq("id", deps.profileId).maybeSingle())
      .then(({ data }) => {
        if (!live || !data) return;
        setTeachingOn(!!data.teaching_open);
        // No saved place yet: start from the country of residence on the profile.
        if (data.country_code) setCmp((x) => (x.residence ? x : { ...x, residence: data.country_code }));
      }, () => {});
    return () => { live = false; };
  }, [deps && deps.profileId]); // eslint-disable-line

  // Saved numbers come back masked; they are kept unless the member replaces them.
  const p = profile || {};
  const maskedTin = !!p.has_tin && !f.repTin && !f.noTin && p.tin_country === taxRes;
  const maskedSiret = !!p.has_siret && !f.repSiret;
  const maskedVat = !!p.has_vat && !f.repVat;
  const maskedBiz = !!p.has_business_reg && !f.repBiz;

  /* ---- Rules, per field. "" = fine ---- */
  const age = ageOn(f.dob);
  const bad = {};
  if (!validName(f.first)) bad.first = f.first.trim() ? "name" : "empty";
  if (!validName(f.last)) bad.last = f.last.trim() ? "name" : "empty";
  if (age == null) bad.dob = "dob"; else if (age < 18) bad.dob = "young";
  if (needsCompanyName(f.status) && !f.company.trim()) bad.company = "empty";
  if (!f.line1.trim()) bad.line1 = "empty"; else if (f.line1.trim().length > 100) bad.line1 = "long";
  if (f.line2.trim().length > 100) bad.line2 = "long";
  if (!f.postal.trim()) bad.postal = "empty"; else if (f.country === "FR" && !validFrPostcode(f.postal)) bad.postal = "fr";
  if (!f.city.trim()) bad.city = "empty";
  if (!f.country) bad.country = "empty";
  if (!validPhone(f.phone)) bad.phone = "phone";
  if (!validEmail(f.email)) bad.email = "email";
  if (plan.numeroFiscal && !maskedTin && !validNumeroFiscal(f.tin)) bad.tin = f.tin.trim() ? "nf" : "empty";
  if (plan.tin && !f.noTin && !maskedTin && !validTinGeneric(f.tin)) bad.tin = f.tin.trim() ? "tin" : "empty";
  if (plan.siret && !maskedSiret && !validSiret(f.siret)) bad.siret = f.siret.trim() ? "siret" : "empty";
  if (plan.bizReg && !maskedBiz && !validBizReg(f.bizReg)) bad.bizReg = f.bizReg.trim() ? "biz" : "empty";
  if (plan.vat && !maskedVat && f.vat.trim() && !validVat(f.vat, plan.siret && !maskedSiret ? f.siret : "")) bad.vat = "vat";
  const CLIENT_MSG = {
    first: { empty: "Enter your legal first name.", name: SAVE_MSG.invalid_name }, last: { empty: "Enter your legal last name.", name: SAVE_MSG.invalid_name },
    dob: { dob: "Enter your date of birth.", young: SAVE_MSG.too_young },
    company: { empty: SAVE_MSG.missing_company_name },
    line1: { empty: "Enter your address.", long: SAVE_MSG.invalid_address }, line2: { long: SAVE_MSG.invalid_address }, postal: { empty: "Enter your postcode.", fr: "Enter a 5-digit postcode." }, city: { empty: "Enter your city." }, country: { empty: "Choose a country." },
    phone: { phone: SAVE_MSG.invalid_phone }, email: { email: SAVE_MSG.invalid_email },
    tin: { empty: SAVE_MSG.tin_required, nf: "A numéro fiscal has 13 digits and starts with 0, 1, 2 or 3.", tin: SAVE_MSG.invalid_tin },
    siret: { empty: SAVE_MSG.siret_required, siret: SAVE_MSG.invalid_siret },
    bizReg: { empty: SAVE_MSG.business_reg_required, biz: SAVE_MSG.invalid_business_reg }, vat: { vat: SAVE_MSG.invalid_vat },
  };
  // A server message wins; a rule's message shows once the field was left (or
  // right away for the under-18 case, which the spec wants inline).
  const err = (k) => srv[k] || (bad[k] && (touched[k] || bad[k] === "young") && !(bad[k] === "empty" && !touched[k]) ? CLIENT_MSG[k]?.[bad[k]] : "") || "";
  const step1Ok = !bad.first && !bad.last && !bad.dob && placeOk && !placeBusy;
  const step3Ok = Object.keys(bad).length === 0 && f.certified && !saving;

  /* ---- Navigation ---- */
  const back = () => {
    if (phase === "embedded" || phase === "fallback") { setPhase("form"); return; }
    if (phase === "finishing") return;
    if (step > 1) setStep(step - 1); else onExit();
  };

  /* ---- Step 1: save where the member lives and works, then go on ---- */
  async function leaveStep1(closeAfter) {
    const same = cmp.residence === (compliance.residence || "") && est === (compliance.establishment || "") && taxRes === (compliance.taxResidence || "");
    if (!same) {
      setPlaceBusy(true); setPlaceMsg("");
      const { error } = await supabase.from("teacher_compliance").upsert({
        profile_id: deps.profileId,
        residence_country: cmp.residence,
        establishment_country: est,
        tax_residence_country: taxRes,
      }, { onConflict: "profile_id" });
      setPlaceBusy(false);
      if (error) { setPlaceMsg(isCountryErr && isCountryErr(error.message) ? dbErrMsg(error.message) : "We couldn't save where you live and work. Please try again."); return; }
      onSaved && onSaved(null);
    }
    if (closeAfter) { onExit(); return; }
    if (!f.country) set({ country: cmp.residence });
    setStep(2);
  }

  /* ---- Step 3: save ---- */
  async function submit() {
    setSaving(true); setGeneral(""); setSrv({});
    const tax = {};
    if (plan.numeroFiscal && !maskedTin) tax.tin = digits(f.tin);
    if (plan.tin && !f.noTin && !maskedTin) tax.tin = f.tin.trim();
    if (plan.tin && f.noTin && p.has_tin) tax.tin = "";   // an explicit empty removes the saved number
    if (plan.siret && !maskedSiret) tax.siret = digits(f.siret);
    if (plan.vat && !maskedVat && f.vat.trim()) tax.vat = normVat(f.vat);
    else if (p.has_vat && f.repVat && !f.vat.trim()) tax.vat = "";   // an explicit empty removes the saved VAT number
    if (plan.bizReg && !maskedBiz) tax.business_reg = normBizReg(f.bizReg);
    const body = {
      legal_first_name: f.first.trim(), legal_last_name: f.last.trim(), birth_date: f.dob, legal_status: f.status,
      ...(f.status === "sole_trader" ? { additional_activity: !!f.additional } : {}),
      ...(needsCompanyName(f.status) ? { company_name: f.company.trim() } : {}),
      address: { line1: f.line1.trim(), ...(f.line2.trim() ? { line2: f.line2.trim() } : {}), postal_code: f.postal.trim(), city: f.city.trim(), country: f.country },
      phone: normalizePhone(f.phone), payout_email: f.email.trim(),
      tax, ...(plan.tin && f.noTin ? { no_tin_issued: true } : {}),
      certified: true, paperless_dac7: !!f.paperless,
    };
    const r = await savePayoutProfile(body);
    setSaving(false);
    if (r.ok && r.json.ok !== false) { onSaved && onSaved(r.json.profile || null); setStep(4); return; }
    const code = r.json.error;
    const msg = SAVE_MSG[code] || SAVE_MSG.server_error;
    const fk = String(r.json.field || "").replace(/^(address|tax)\./, "");
    let field = SERVER_FIELD[fk] || SAVE_FIELD[code];
    // A message for a field that isn't on screen goes in the general area.
    const shown = {
      company: needsCompanyName(f.status), tin: plan.numeroFiscal || (plan.tin && !f.noTin), siret: plan.siret, vat: plan.vat, bizReg: plan.bizReg,
    };
    if (field in shown && !shown[field]) field = null;
    if (field) {
      setSrv({ [field]: msg });
      // A saved number that the server says is missing or wrong: show its input.
      if (field === "tin") set({ repTin: true });
      if (field === "siret") set({ repSiret: true });
      if (field === "vat") set({ repVat: true });
      if (field === "bizReg") set({ repBiz: true });
      setTouched((t) => ({ ...t, [field]: true }));
      // Fields on step 1 live on this screen too, so the message is already in view.
    } else setGeneral(msg);
  }

  /* ---- Step 4: connect ---- */
  async function connect() {
    setConnecting(true); setConnectMsg(""); setNeedInfo(false);
    if (!stripeOk) {
      const r = await startHostedOnboarding();
      if (r.error) afterOnboardError(r.error);
      setConnecting(false);
      return;
    }
    const r = await createEmbeddedSession();
    setConnecting(false);
    if (r.error) { afterOnboardError(r.error); return; }
    setSecret(r.secret); setPhase("embedded");
  }
  function afterOnboardError(code) {
    if (code === "country_not_enabled") setNotEnabled(true);
    else { setConnectMsg(onboardMessage(code)); if (code === "profile_incomplete") setNeedInfo(true); }
  }
  async function exitedStripe() {
    setPhase("finishing");
    try { await refreshStripeStatus(); } catch { /* the webhook catches up */ }
    onFinished && onFinished();
  }
  async function hosted() {
    setConnecting(true);
    const r = await startHostedOnboarding();
    if (r.error) { setPhase("form"); afterOnboardError(r.error); }
    setConnecting(false);
  }

  const common = { fontFamily, onBack: back, onClose: onExit, onHelp: () => setHelp(true), title: "Set up payout account" };
  const helpSheet = (
    <BottomSheet open={help} onClose={() => setHelp(false)} label="Help">
      <div style={{ padding: "6px 18px 14px" }}>
        <p style={{ margin: 0, fontSize: 16, fontWeight: 700, color: PO.text }}>Need help?</p>
        <p style={{ margin: "8px 0 0", fontSize: 14.5, lineHeight: 1.5, color: PO.textSecondary }}>Our team will reply by email.</p>
        <p style={{ margin: "8px 0 0", fontSize: 15 }}><a href="mailto:contact@art-ium.com" style={{ color: PO.link, fontWeight: 600 }}>contact@art-ium.com</a></p>
      </div>
    </BottomSheet>
  );

  /* ---- Step 1: identity ---- */
  if (step === 1) {
    return (
      <PayoutScreen {...common} step={1}
        footer={<StickyFooter>{countryClosed
          ? <Button disabled={!placeOk || placeBusy} loading={placeBusy} onClick={() => leaveStep1(true)}>Save and close</Button>
          : <Button disabled={!step1Ok} loading={placeBusy} onClick={() => leaveStep1(false)}>Next</Button>}</StickyFooter>}>
        <Hero glyph={<DocGlyph />} title="Set up your payment account" subtitle="Takes about 5 minutes. You can stop and finish later." />
        <Callout>Your information is used to pay you and for the yearly tax reporting Artium must do in France (DAC7). Please make sure it's accurate.</Callout>
        <div style={{ marginTop: 8 }}>
          <TextField label="Legal first name" value={f.first} onChange={(v) => set({ first: v })} onBlur={blur("first")} error={err("first")} autoComplete="given-name" autoCapitalize="words"
            helper="As it appears on your ID. Accents are fine." />
          <TextField label="Legal last name" value={f.last} onChange={(v) => set({ last: v })} onBlur={blur("last")} error={err("last")} autoComplete="family-name" autoCapitalize="words" />
          <TextField label="Date of birth" type="date" value={f.dob} onChange={(v) => set({ dob: v })} onBlur={blur("dob")} error={err("dob")} max={maxBirthDate()} min="1900-01-01" autoComplete="bday" />
          <p style={{ margin: "18px 0 0", fontSize: 13.5, lineHeight: 1.5, color: PO.textSecondary }}>Nationality doesn't matter — where you live and work does.</p>
          <SelectField label="Country of residence" value={cmp.residence} onChange={(v) => setPlace({ residence: v })} autoComplete="country">
            <option value="" />
            {placeOpts(cmp.residence).map((c) => <option key={c.iso2} value={c.iso2}>{c.label}</option>)}
          </SelectField>
          <p style={{ margin: "16px 0 0", fontSize: 13.5, fontWeight: 600, color: PO.text }}>Country of professional establishment</p>
          <Checkbox checked={cmp.sameEst} onChange={(v) => setPlace({ sameEst: v })}>Same as country of residence</Checkbox>
          {!cmp.sameEst && (
            <SelectField label="Country of professional establishment" value={cmp.establishment} onChange={(v) => setPlace({ establishment: v })}>
              <option value="" />
              {placeOpts(cmp.establishment).map((c) => <option key={c.iso2} value={c.iso2}>{c.label}</option>)}
            </SelectField>
          )}
          <p style={{ margin: "16px 0 0", fontSize: 13.5, fontWeight: 600, color: PO.text }}>Country of tax residence</p>
          <Checkbox checked={cmp.sameTax} onChange={(v) => setPlace({ sameTax: v })}>Same as country of residence</Checkbox>
          {!cmp.sameTax && (
            <SelectField label="Country of tax residence" value={cmp.taxResidence} onChange={(v) => setPlace({ taxResidence: v })}>
              <option value="" />
              {placeOpts(cmp.taxResidence).map((c) => <option key={c.iso2} value={c.iso2}>{c.label}</option>)}
            </SelectField>
          )}
          {placeMsg && <p role="alert" style={{ margin: "10px 0 0", fontSize: 13, lineHeight: 1.4, color: PO.error }}>{placeMsg}</p>}
          {countryClosed && (
            <Callout tone="warn" extra={<>
              {teachingOn && <p style={{ margin: "6px 0 0", fontSize: 14.5, lineHeight: 1.45, color: PO.text }}>Saving this country turns teaching off on your profile.</p>}
              <EligibleCountries names={eligibleNames} />
            </>}>
              {`Artium can't pay teachers based in ${countryName(est)} yet. Paid lessons are only open in countries where our payment provider, Stripe, can pay you.`}
            </Callout>
          )}
        </div>
        {helpSheet}
      </PayoutScreen>
    );
  }

  /* ---- Step 2: legal status (a bottom sheet) ---- */
  if (step === 2) {
    const pick = (s) => { set(s === "additional" ? { status: "sole_trader", additional: true } : { status: s, additional: false }); setSheet(false); };
    return (
      <PayoutScreen {...common} step={2}
        footer={<StickyFooter><Button disabled={!f.status} onClick={() => setStep(3)}>Next</Button></StickyFooter>}>
        <Hero glyph={<DocGlyph />} title="Choose your legal status" subtitle="This tells us which tax details to ask for next." />
        <div style={{ marginTop: 18 }}>
          <PickerField label="Legal status" valueLabel={statusText(f.status, est, f.additional)} onOpen={() => setSheet(true)} />
        </div>
        <BottomSheet open={sheet} onClose={() => setSheet(false)} label="Legal status">
          {rows.map((s) => (
            <SheetRow key={s} selected={s === "additional" ? f.status === "sole_trader" && f.additional : s === "sole_trader" ? f.status === s && !f.additional : f.status === s} onClick={() => pick(s)} description={est === "FR" ? STATUS_DESC[`${s}_fr`] : undefined}>{s === "additional" ? statusText("sole_trader", est, true) : statusText(s, est)}</SheetRow>
          ))}
        </BottomSheet>
        <AutoOpen when={!f.status} open={() => setSheet(true)} />
        {helpSheet}
      </PayoutScreen>
    );
  }

  /* ---- Step 3: enter your info ---- */
  if (step === 3) {
    const nf = plan.numeroFiscal;
    return (
      <PayoutScreen {...common} step={3}
        footer={
          <StickyFooter>
            {general && <p role="alert" style={{ margin: "0 2px 2px", fontSize: 13, lineHeight: 1.4, color: PO.error, textAlign: "center" }}>{general}</p>}
            <Button disabled={!step3Ok} loading={saving} onClick={submit}>Next</Button>
            <Button variant="secondary" onClick={onExit}>Add later</Button>
          </StickyFooter>
        }>
        <Hero glyph={<IdCardGlyph />} title="Enter your info" subtitle="This is used to set up your payment account and for tax reporting." />
        <div style={{ marginTop: 8 }}>
          <TextField label="Legal first name" value={f.first} onChange={(v) => set({ first: v })} onBlur={blur("first")} error={err("first")} autoComplete="given-name" autoCapitalize="words"
            helper="As it appears on your ID. Accents are fine." />
          <TextField label="Legal last name" value={f.last} onChange={(v) => set({ last: v })} onBlur={blur("last")} error={err("last")} autoComplete="family-name" autoCapitalize="words" />
          <TextField label="Date of birth" type="date" value={f.dob} onChange={(v) => set({ dob: v })} onBlur={blur("dob")} error={err("dob")} max={maxBirthDate()} min="1900-01-01" autoComplete="bday" />
          {needsCompanyName(f.status) && (
            <TextField label={f.status === "association" ? "Association name" : "Company name"} value={f.company} onChange={(v) => set({ company: v })} onBlur={blur("company")} error={err("company")} autoComplete="organization" autoCapitalize="words" />
          )}
          <TextField label="Address line 1" value={f.line1} onChange={(v) => set({ line1: v })} onBlur={blur("line1")} error={err("line1")} autoComplete="address-line1" autoCapitalize="words" />
          <TextField label="Address line 2 (optional)" value={f.line2} onChange={(v) => set({ line2: v })} error={err("line2")} autoComplete="address-line2" autoCapitalize="words" />
          <TextField label="Postcode" value={f.postal} onChange={(v) => set({ postal: v })} onBlur={blur("postal")} error={err("postal")} autoComplete="postal-code" autoCapitalize="characters" />
          <TextField label="City" value={f.city} onChange={(v) => set({ city: v })} onBlur={blur("city")} error={err("city")} autoComplete="address-level2" autoCapitalize="words" />
          <SelectField label="Country" value={f.country} onChange={(v) => set({ country: v })} onBlur={blur("country")} error={err("country")} autoComplete="country">
            <option value="" />
            {countryOpts.map((o) => <option key={o.iso2} value={o.iso2} translate="no">{o.label}</option>)}
          </SelectField>
          <TextField label="Phone number" type="tel" value={f.phone} onChange={(v) => set({ phone: v })} onBlur={blur("phone")} error={err("phone")} inputMode="tel" autoComplete="tel"
            helper="With its country code, for example +33 6 12 34 56 78." />
          <TextField label="Email for payout notifications" type="email" value={f.email} onChange={(v) => set({ email: v })} onBlur={blur("email")} error={err("email")} inputMode="email" autoComplete="email"
            helper="Your payout notifications will be sent here." />

          {/* Tax numbers: typed here, sent once, never kept in the browser. */}
          {nf && (maskedTin
            ? <ReadOnlyField label="Numéro fiscal (13 digits)" value={`${MASK.tin}${p.tin_last2 || ""}`} action={<ReplaceBtn onClick={() => set({ repTin: true })} />} />
            : <TextField label="Numéro fiscal (13 digits)" value={f.tin} onChange={(v) => set({ tin: v })} onBlur={blur("tin")} error={err("tin")} inputMode="numeric" maxLength={17}
                helper="Shown on your tax notice (avis d'impôt), top-left of the first page." />)}
          {plan.tin && !f.noTin && (maskedTin
            ? <ReadOnlyField label={tinLabel(taxRes)} value={`${MASK.tin}${p.tin_last2 || ""}`} action={<ReplaceBtn onClick={() => set({ repTin: true })} />} />
            : <TextField label={tinLabel(taxRes)} value={f.tin} onChange={(v) => set({ tin: v })} onBlur={blur("tin")} error={err("tin")} autoCapitalize="characters"
                helper="As issued by your country's tax authority." />)}
          {plan.tin && (
            <Checkbox checked={f.noTin} onChange={(v) => set({ noTin: v, tin: "" })}>My country doesn't issue tax identification numbers</Checkbox>
          )}
          {plan.siret && (maskedSiret
            ? <ReadOnlyField label="SIRET (14 digits)" value={`${MASK.siret}${p.siret_last2 || ""}`} action={<ReplaceBtn onClick={() => set({ repSiret: true })} />} />
            : <TextField label="SIRET (14 digits)" value={f.siret} onChange={(v) => set({ siret: v })} onBlur={blur("siret")} error={err("siret")} inputMode="numeric" maxLength={18} />)}
          {plan.bizReg && (maskedBiz
            ? <ReadOnlyField label="Company registration number" value={`${MASK.biz}${p.business_reg_last2 || ""}`} action={<ReplaceBtn onClick={() => set({ repBiz: true })} />} />
            : <TextField label="Company registration number" value={f.bizReg} onChange={(v) => set({ bizReg: v })} onBlur={blur("bizReg")} error={err("bizReg")} autoCapitalize="characters" />)}
          {plan.vat && (maskedVat
            ? <ReadOnlyField label={est === "FR" ? "Numéro de TVA intracommunautaire (if applicable)" : "VAT number (if applicable)"} value={`${MASK.vat}${p.vat_last2 || ""}`} action={<ReplaceBtn onClick={() => set({ repVat: true })} />} />
            : <TextField label={est === "FR" ? "Numéro de TVA intracommunautaire (if applicable)" : "VAT number (if applicable)"} value={f.vat} onChange={(v) => set({ vat: v })} onBlur={blur("vat")} error={err("vat")} autoCapitalize="characters"
                helper={est === "FR" ? "Leave blank if you're not registered for VAT (e.g. franchise en base de TVA)." : "Leave blank if you're not registered for VAT."} />)}

          <Checkbox checked={f.certified} onChange={(v) => set({ certified: v })} error={srv.certified}>
            <span style={more ? undefined : { display: "-webkit-box", WebkitLineClamp: 4, WebkitBoxOrient: "vertical", overflow: "hidden" }}>
              I certify that the information and tax identification number(s) I have entered are true, correct and complete, and belong to me or to the business I'm authorised to represent. I understand that Artium uses this information to set up my payment account, to pay me through Stripe, and to meet its legal obligations, including the yearly reporting to the French tax authorities (articles 1649 ter A to E of the French General Tax Code, DAC7), as described in the Privacy Policy. I'm an independent provider and responsible for declaring my income and meeting my own tax, social-security and professional obligations.
            </span>
          </Checkbox>
          <div style={{ margin: "2px 0 0 29px" }}>
            <button type="button" className="po-link" style={{ fontSize: 13.5 }} aria-expanded={more} onClick={() => setMore((m) => !m)}>{more ? "Less" : "More"}</button>
          </div>
        </div>
        {helpSheet}
      </PayoutScreen>
    );
  }

  /* ---- Step 4: choose how to get paid ---- */
  const connectLabel = "Connect payout method";
  if (phase === "embedded" || phase === "finishing") {
    return (
      <PayoutScreen {...common} step={4} onBack={phase === "finishing" ? undefined : back}>
        <div style={{ paddingTop: 10 }}>
          {phase === "finishing"
            ? <p role="status" style={{ textAlign: "center", color: PO.textSecondary, fontSize: 15, marginTop: 40 }}>Checking your details with Stripe…</p>
            : (
              <Suspense fallback={<p role="status" style={{ textAlign: "center", color: PO.textSecondary, fontSize: 15, marginTop: 40 }}>Loading the secure form…</p>}>
                <EmbeddedOnboarding firstSecret={secret} locale={STRIPE_LOCALE[lang] || "en-US"} fontFamily={fontFamily}
                  onExit={exitedStripe} onLoadError={() => setPhase("fallback")} />
              </Suspense>
            )}
        </div>
        {helpSheet}
      </PayoutScreen>
    );
  }
  if (phase === "fallback") {
    return (
      <PayoutScreen {...common} step={4}
        footer={<StickyFooter><Button loading={connecting} onClick={hosted}>Continue on Stripe</Button><Button variant="secondary" onClick={() => setPhase("form")}>Back</Button></StickyFooter>}>
        <Hero glyph={<CardGlyph />} title="Continue on Stripe" subtitle="The secure form couldn't open inside Artium. You can finish on Stripe's own page and you'll come straight back here." />
        {helpSheet}
      </PayoutScreen>
    );
  }
  return (
    <PayoutScreen {...common} step={4}
      footer={(notEnabled || countryClosed) ? (
        <StickyFooter><Button onClick={onExit}>Back to Payment account</Button></StickyFooter>
      ) : (
        <StickyFooter legal={
          <LegalText>
            By tapping <b>Connect payout method</b>, you'll enter your bank details and verify your identity with Stripe, Artium's payment provider. Artium never sees your bank details.
          </LegalText>
        }>
          {connectMsg && <p role="alert" style={{ margin: "0 2px 2px", fontSize: 13, lineHeight: 1.4, color: PO.error, textAlign: "center" }}>{connectMsg}</p>}
          {needInfo
            ? <Button onClick={() => setStep(3)}>Review my information</Button>
            : <Button loading={connecting} icon={<LockIcon />} onClick={connect}>{connectLabel}</Button>}
          <Button variant="secondary" onClick={onExit}>Add later</Button>
        </StickyFooter>
      )}>
      <Hero glyph={<CardGlyph />} title="Choose how you'd like to get paid" subtitle="Payments are sent to your bank account. You can change it at any time in Settings → Payment account." />
      {(notEnabled || countryClosed) ? (
        <Callout tone="warn">Your country isn't enabled for teacher payouts on Artium yet. Your information is saved, and we'll let you know when payouts open.</Callout>
      ) : (
        <div role="radiogroup" aria-label="Payout method" style={{ marginTop: 18, borderTop: `1px solid ${PO.border}` }}>
          <RadioRow selected onSelect={() => {}} name="payout-method" title="Bank transfer (SEPA)" badge="EUR" description="Paid to your IBAN, usually 1–3 business days after release." />
        </div>
      )}
      {!stripeOk && !(notEnabled || countryClosed) && <p style={{ margin: "10px 2px 0", fontSize: 13, lineHeight: 1.45, color: PO.textSecondary }}>You'll finish setting up on Stripe's own page, then come straight back here.</p>}
      {helpSheet}
    </PayoutScreen>
  );
}

// Opens the status sheet once, on arrival, when nothing is chosen yet.
function AutoOpen({ when, open }) {
  const done = useRef(false);
  useEffect(() => { if (when && !done.current) { done.current = true; open(); } }, []); // eslint-disable-line
  return null;
}

function ReplaceBtn({ onClick }) {
  return <button type="button" className="po-link" style={{ fontSize: 14, flexShrink: 0 }} onClick={onClick}>Replace</button>;
}
