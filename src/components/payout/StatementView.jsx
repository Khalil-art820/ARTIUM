import React, { useCallback, useEffect, useRef, useState } from "react";
import ReactDOM from "react-dom";
import { currentLanguage } from "../../i18n/runtime.js";
import { PO } from "./tokens.js";
import { Button, PoStyle } from "./ui.jsx";
import { statusText } from "./PayoutFlow.jsx";
import { taxStatement } from "./statementApi.js";

// One yearly tax statement, as a printable A4-style document, and the
// full-screen layer it opens in (teachers and the admin preview share both).

const LOCALES = { en: "en-GB", de: "de-DE", es: "es-ES", fr: "fr-FR", nl: "nl-NL", it: "it-IT", "pt-BR": "pt-BR", pl: "pl-PL" };
const QUARTERS = ["Jan–Mar", "Apr–Jun", "Jul–Sep", "Oct–Dec"];
const COLUMNS = [["lessons", "Lessons"], ["gross_cents", "Paid by students"], ["commission_cents", "Artium commission"], ["net_cents", "Paid to you"]];

// Phones get one block per quarter instead of five squeezed columns; paper
// always gets the table. When printing, everything but the statement is hidden:
// the layer is a direct child of <body>, so its siblings can simply go.
const SHEET_CSS = `
.ts-narrow { display: none; }
@media screen and (max-width: 560px) { .ts-wide { display: none; } .ts-narrow { display: block; } }
@media print {
  @page { size: A4; margin: 14mm; }
  html, body { height: auto !important; min-height: 0 !important; overflow: visible !important; background: #fff !important; }
  body > *:not(.ts-overlay) { display: none !important; }
  .ts-overlay { position: static !important; display: block !important; background: #fff !important; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  .ts-chrome { display: none !important; }
  .ts-scroll { overflow: visible !important; padding: 0 !important; }
  .ts-paper { max-width: none !important; margin: 0 !important; padding: 0 !important; border: none !important; box-shadow: none !important; }
  .ts-wide { display: table !important; }
  .ts-narrow { display: none !important; }
  .ts-block { break-inside: avoid; }
}
`;

const h3 = { margin: "22px 0 4px", paddingBottom: 6, borderBottom: `1px solid ${PO.cardBorder}`, fontSize: 15, fontWeight: 700, color: PO.text };
const small = { margin: "8px 0 0", fontSize: 12.5, lineHeight: 1.5, color: PO.textSecondary };
const cell = { padding: "8px 0 8px 10px", textAlign: "right", verticalAlign: "bottom", borderBottom: `1px solid ${PO.cardBorder}` };

export default function StatementView({ statement, adminPreview = false }) {
  const s = statement || {};
  const seller = s.seller || {};
  const platform = s.platform || {};
  const lang = currentLanguage();
  const locale = LOCALES[lang] || "en-GB";

  const money = (cents) => new Intl.NumberFormat(locale, { style: "currency", currency: "EUR", minimumFractionDigits: 2, maximumFractionDigits: 2 }).format((Number(cents) || 0) / 100);
  const value = (row, key) => (key === "lessons" ? new Intl.NumberFormat(locale).format(Number(row?.lessons) || 0) : money(row?.[key]));
  const country = (code) => {
    if (!code || !/^[A-Za-z]{2}$/.test(code)) return code || "";
    try { return new Intl.DisplayNames([locale], { type: "region" }).of(code.toUpperCase()) || code; } catch { return code; }
  };
  const date = (iso) => {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleDateString(locale, { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  };

  const person = [seller.first_name, seller.last_name].filter(Boolean).join(" ");
  const addressLines = [seller.address_line1, seller.address_line2, [seller.postal_code, seller.city].filter(Boolean).join(" "), country(seller.address_country)].filter(Boolean);
  const status = statusText(seller.legal_status, seller.address_country || seller.residence_country);

  // [label, value, keep the value untranslated]. Empty rows are left out.
  const details = [
    ["Name", person, true],
    ["Company", seller.company_name, true],
    ["Legal status", status, false],
    ["Date of birth", seller.birth_date ? date(seller.birth_date) : "", true],
    ["Address", addressLines.length ? addressLines.map((l, i) => <span key={i} style={{ display: "block" }}>{l}</span>) : "", true],
    ["Country of residence", country(seller.residence_country), true],
    ["Tax residence", country(seller.tax_residence_country), true],
    seller.no_tin_issued
      ? ["Tax number", "No tax number issued in your country", false]
      : ["Tax number", seller.tin_masked ? [seller.tin_masked, country(seller.tin_country)].filter(Boolean).join(" · ") : "", true],
    ["SIRET", seller.siret_masked, true],
    ["VAT number", seller.vat_masked, true],
    ["Company registration number", seller.business_reg_masked, true],
  ].filter((r) => r[1]);

  const quarters = [1, 2, 3, 4].map((q) => (s.quarters || []).find((r) => Number(r.q) === q) || { q });
  const rows = [...quarters.map((r, i) => ({ key: i, label: QUARTERS[i], row: r })), { key: "total", label: "Year total", row: s.total || {}, total: true }];

  return (
    <article className="ts-paper" style={{ maxWidth: 720, margin: "0 auto", padding: "22px 18px 26px", background: "#fff", border: `1px solid ${PO.cardBorder}`, borderRadius: 8, boxShadow: PO.cardShadow, color: PO.text }}>
      <style>{SHEET_CSS}</style>
      {/* Admin-only test view: never shown to teachers, and never printed. */}
      {adminPreview && s.sandbox && (
        <p className="ts-chrome" role="status" style={{ margin: "0 0 10px", padding: "10px 12px", borderRadius: 10, background: "#FDECEC", color: "#A61B1B", fontSize: 13.5, fontWeight: 700 }}>
          Includes Stripe sandbox (test) payments: not real figures.
        </p>
      )}
      {adminPreview && !s.published_at && (
        <p className="ts-chrome" role="status" style={{ margin: "0 0 16px", padding: "10px 12px", borderRadius: 10, background: PO.amberBg, color: PO.amber, fontSize: 13.5, fontWeight: 700 }}>
          {`Preview — teachers can't see this until you publish ${s.year}`}
        </p>
      )}
      <h2 style={{ margin: 0, fontSize: 21, lineHeight: 1.25, fontWeight: 700 }}>{`Yearly tax statement ${s.year}`}</h2>
      <div data-no-translate="" style={{ marginTop: 10, fontSize: 13, lineHeight: 1.5, color: PO.textSecondary, wordBreak: "break-word" }}>
        <div style={{ fontWeight: 700, color: PO.text }}>{platform.name}</div>
        {platform.details && <div style={{ whiteSpace: "pre-line" }}>{platform.details}</div>}
        {platform.country && <div>{country(platform.country)}</div>}
        {platform.website && <div>{platform.website}</div>}
      </div>

      <h3 style={h3}>Your details as reported</h3>
      <dl style={{ margin: 0 }}>
        {details.map(([label, v, raw]) => (
          <div key={label} className="ts-block" style={{ display: "flex", flexWrap: "wrap", gap: "2px 12px", padding: "6px 0" }}>
            <dt style={{ flex: "0 0 190px", fontSize: 12.5, color: PO.textSecondary }}>{label}</dt>
            <dd data-no-translate={raw ? "" : undefined} style={{ flex: "1 1 180px", margin: 0, fontSize: 13.5, fontWeight: 600, wordBreak: "break-word" }}>{v}</dd>
          </div>
        ))}
      </dl>

      <h3 style={h3}>Amounts by quarter</h3>
      <table className="ts-wide" style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
        <thead>
          <tr>
            <th scope="col" style={{ ...cell, paddingLeft: 0, textAlign: "left", fontSize: 12, fontWeight: 600, color: PO.textSecondary }}>Quarter</th>
            {COLUMNS.map(([k, t]) => <th key={k} scope="col" style={{ ...cell, fontSize: 12, fontWeight: 600, color: PO.textSecondary }}>{t}</th>)}
          </tr>
        </thead>
        <tbody>
          {rows.map(({ key, label, row, total }) => (
            <tr key={key} className="ts-block" style={{ fontWeight: total ? 700 : 500 }}>
              <th scope="row" style={{ ...cell, paddingLeft: 0, textAlign: "left", fontWeight: total ? 700 : 600 }}>{label}</th>
              {COLUMNS.map(([k]) => <td key={k} data-no-translate="" style={{ ...cell, whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" }}>{value(row, k)}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
      <div className="ts-narrow">
        {rows.map(({ key, label, row, total }) => (
          <div key={key} style={{ padding: "10px 0", borderBottom: `1px solid ${PO.cardBorder}` }}>
            <div style={{ fontSize: 13.5, fontWeight: 700 }}>{label}</div>
            {COLUMNS.map(([k, t]) => (
              <div key={k} style={{ display: "flex", justifyContent: "space-between", gap: 12, marginTop: 3, fontSize: 13, fontWeight: total ? 700 : 500 }}>
                <span style={{ color: PO.textSecondary }}>{t}</span>
                <span data-no-translate="" style={{ whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" }}>{value(row, k)}</span>
              </div>
            ))}
          </div>
        ))}
      </div>

      {s.account_note && <p style={{ ...small, marginTop: 16 }}>{s.account_note}</p>}
      <p style={{ ...small, marginTop: s.account_note ? 8 : 16 }}>Artium reports this information to the French tax administration (DGFiP) under the EU DAC7 rules.</p>
      <p style={small}>Income from lessons may be taxable. You're responsible for declaring it (impots.gouv.fr, urssaf.fr).</p>
    </article>
  );
}

// Full screen: loads one statement with `request` (the edge function body),
// shows it, and prints it.
export function StatementSheet({ request, adminPreview = false, fontFamily, onClose }) {
  const [state, setState] = useState({ loading: true });
  const ref = useRef(null);
  const body = JSON.stringify(request);

  const load = useCallback(async () => {
    setState({ loading: true });
    const r = await taxStatement(JSON.parse(body));
    setState(r.data?.statement ? { statement: r.data.statement } : { error: r.error || "server_error" });
  }, [body]);
  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    const prevFocus = document.activeElement;
    ref.current?.focus();
    return () => { prevFocus?.focus?.({ preventScroll: true }); };
  }, []);

  return ReactDOM.createPortal(
    <div ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Yearly tax statement"
      className="ts-overlay po-root" onKeyDown={(e) => { if (e.key === "Escape") onClose(); }}
      style={{ "--po-font": fontFamily, position: "fixed", inset: 0, zIndex: 600, display: "flex", flexDirection: "column", background: PO.calloutBg, outline: "none" }}>
      <PoStyle />
      <div className="ts-chrome" style={{ flexShrink: 0, background: "#fff", borderBottom: `1px solid ${PO.cardBorder}`, paddingTop: "env(safe-area-inset-top)" }}>
        <div style={{ height: 52, display: "flex", justifyContent: "flex-end", alignItems: "center", padding: "0 12px" }}>
          <button type="button" onClick={onClose} style={{ background: "none", border: "none", padding: "10px 6px", fontSize: 15, fontWeight: 700, color: PO.link, cursor: "pointer" }}>Close</button>
        </div>
      </div>
      <div className="ts-scroll" style={{ flex: 1, overflowY: "auto", WebkitOverflowScrolling: "touch", padding: "14px 12px 24px" }}>
        {state.loading && <p role="status" style={{ textAlign: "center", fontSize: 14, color: PO.textSecondary }}>Loading your statement…</p>}
        {state.error && (
          <div style={{ maxWidth: 360, margin: "0 auto", textAlign: "center" }}>
            <p role="alert" style={{ fontSize: 14, color: PO.error }}>
              {state.error === "not_found" ? "There is no statement for this year."
                : state.error === "forbidden" && adminPreview ? "This needs the tax-data permission (ask the owner)."
                : "We couldn't load your statement. Please try again."}
            </p>
            {state.error !== "not_found" && <Button variant="secondary" onClick={load}>Try again</Button>}
          </div>
        )}
        {state.statement && <StatementView statement={state.statement} adminPreview={adminPreview} />}
      </div>
      {state.statement && (
        <div className="ts-chrome" style={{ flexShrink: 0, background: "#fff", padding: "12px 14px calc(12px + env(safe-area-inset-bottom))", boxShadow: "0 -1px 3px rgba(0,0,0,.05)" }}>
          <div style={{ maxWidth: 420, margin: "0 auto" }}>
            <Button onClick={() => window.print()}>Print or save as PDF</Button>
          </div>
        </div>
      )}
    </div>,
    document.body,
  );
}
