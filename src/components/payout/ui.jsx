import React, { useEffect, useId, useRef, useState } from "react";
import { PO } from "./tokens.js";
import { CaretIcon, ChevronLeftIcon, CheckIcon, CloseIcon, HelpIcon, InfoIcon } from "./icons.jsx";

// Building blocks of the payment account flow: Meta's "Set up payout account"
// components, in Artium's colours. Nothing here knows about payouts.

export const PO_CSS = `
.po-root, .po-root * { box-sizing: border-box; }
.po-root { font-family: var(--po-font, inherit); color: ${PO.text}; -webkit-font-smoothing: antialiased; }
.po-root button, .po-root input, .po-root select { font-family: inherit; }
.po-root :focus-visible { outline: 2px solid ${PO.link}; outline-offset: 2px; }
.po-input:focus-visible { outline: none; }
.po-field:focus-within .po-box { border-color: ${PO.link}; box-shadow: 0 0 0 1px ${PO.link}; }
.po-field:focus-within .po-label { color: ${PO.link}; }
.po-btn { transition: background-color .15s, opacity .15s; }
.po-btn.is-primary:not(:disabled):active { background: ${PO.primaryPressed}; }
.po-cb:focus-visible + span { outline: 2px solid ${PO.link}; outline-offset: 2px; }
.po-link { background: none; border: none; padding: 0; margin: 0; color: ${PO.link}; font: inherit; font-weight: 600; cursor: pointer; text-decoration: underline; text-underline-offset: 2px; }
.po-sheet-in { animation: po-sheet .22s ease-out; }
.po-scrim-in { animation: po-fade .2s ease-out; }
@keyframes po-sheet { from { transform: translateY(24%); opacity: 0; } to { transform: none; opacity: 1; } }
@keyframes po-fade { from { opacity: 0; } to { opacity: 1; } }
@keyframes po-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .po-sheet-in, .po-scrim-in { animation: none; } .po-btn, .po-label { transition: none !important; } }
`;

export function PoStyle() { return <style>{PO_CSS}</style>; }

/* ---- Full-screen layer: header, segmented progress, scrolling body, sticky footer ---- */
export function PayoutScreen({ title, step, total = 5, onBack, onClose, onHelp, children, footer, fontFamily }) {
  const [scrolled, setScrolled] = useState(false);
  const headRef = useRef(null);
  const bodyRef = useRef(null);
  // A new step starts at the top and puts keyboard / screen-reader focus on
  // the screen, so the first thing read is its title.
  useEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
    if (headRef.current) headRef.current.focus({ preventScroll: true });
  }, [step]);
  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = prev; };
  }, []);
  const iconBtn = { width: 40, height: 40, display: "flex", alignItems: "center", justifyContent: "center", background: "none", border: "none", borderRadius: 20, color: PO.text, cursor: "pointer", padding: 0 };
  return (
    <div className="po-root" role="dialog" aria-modal="true" aria-label={title} style={{ "--po-font": fontFamily, position: "fixed", inset: 0, zIndex: 400, background: "#fff", display: "flex", flexDirection: "column", maxWidth: 560, margin: "0 auto" }}>
      <PoStyle />
      <header style={{ flexShrink: 0, background: "#fff", paddingTop: "env(safe-area-inset-top)" }}>
        <div style={{ height: 52, display: "grid", gridTemplateColumns: "88px 1fr 88px", alignItems: "center", padding: "0 6px" }}>
          <div>{onBack && <button type="button" onClick={onBack} aria-label="Back" style={iconBtn}><ChevronLeftIcon /></button>}</div>
          <h1 ref={headRef} tabIndex={-1} style={{ margin: 0, fontSize: 17, fontWeight: 700, textAlign: "center", color: PO.text, outline: "none", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{title}</h1>
          <div style={{ display: "flex", justifyContent: "flex-end" }}>
            {onHelp && <button type="button" onClick={onHelp} aria-label="Help" style={iconBtn}><HelpIcon /></button>}
            {onClose && <button type="button" onClick={onClose} aria-label="Close" style={iconBtn}><CloseIcon /></button>}
          </div>
        </div>
        <ProgressBar step={step} total={total} />
        <div style={{ height: 8, boxShadow: scrolled ? "0 3px 4px -2px rgba(0,0,0,.08)" : "none", transition: "box-shadow .15s" }} />
      </header>
      <div ref={bodyRef} onScroll={(e) => setScrolled(e.currentTarget.scrollTop > 2)} style={{ flex: 1, overflowY: "auto", WebkitOverflowScrolling: "touch", padding: "6px 14px 24px" }}>
        {children}
      </div>
      {footer}
    </div>
  );
}

export function ProgressBar({ step, total = 5 }) {
  return (
    <div role="progressbar" aria-valuemin={1} aria-valuemax={total} aria-valuenow={step} aria-label={`Step ${step} of ${total}`} style={{ display: "flex", gap: 5, padding: "0 14px" }}>
      {Array.from({ length: total }, (_, i) => (
        <span key={i} style={{ flex: 1, height: 5, borderRadius: 3, background: i < step ? PO.primary : PO.progressOff }} />
      ))}
    </div>
  );
}

export function StickyFooter({ children, legal }) {
  return (
    <div style={{ flexShrink: 0, background: "#fff", padding: "13px 14px calc(14px + env(safe-area-inset-bottom))", boxShadow: "0 -1px 3px rgba(0,0,0,.05)" }}>
      <div style={{ display: "flex", flexDirection: "column", gap: 7 }}>{children}</div>
      {legal}
    </div>
  );
}

export function Button({ variant = "primary", disabled, loading, onClick, children, icon, type = "button" }) {
  const primary = variant === "primary";
  const off = disabled || loading;
  return (
    <button type={type} onClick={off ? undefined : onClick} disabled={disabled} aria-busy={loading || undefined}
      className={`po-btn is-${variant}`}
      style={{
        width: "100%", height: PO.btnH, borderRadius: PO.btnRadius, border: "none", fontSize: 16, fontWeight: 700,
        display: "flex", alignItems: "center", justifyContent: "center", gap: 8,
        cursor: off ? "default" : "pointer",
        background: primary ? (disabled ? PO.secondaryBg : PO.primary) : PO.secondaryBg,
        color: primary ? (disabled ? PO.disabledText : "#fff") : (disabled ? PO.disabledText : PO.text),
        opacity: loading ? 0.75 : 1,
      }}>
      {loading ? <span aria-hidden="true" style={{ width: 16, height: 16, borderRadius: "50%", border: "2px solid currentColor", borderTopColor: "transparent", animation: "po-spin .8s linear infinite" }} /> : icon}
      {children}
    </button>
  );
}

export function LegalText({ children }) {
  return <p style={{ margin: "8px 4px 0", textAlign: "center", fontSize: 12, lineHeight: 1.45, color: PO.textSecondary }}>{children}</p>;
}

/* ---- Hero, callout ---- */
export function Hero({ glyph, title, subtitle }) {
  return (
    <div style={{ textAlign: "center", padding: "20px 8px 4px" }}>
      <div aria-hidden="true" style={{ width: 50, height: 50, borderRadius: "50%", background: PO.grad, margin: "0 auto", display: "flex", alignItems: "center", justifyContent: "center" }}>{glyph}</div>
      <h2 style={{ margin: "16px 0 0", fontSize: 19.5, lineHeight: 1.25, fontWeight: 700, color: PO.text }}>{title}</h2>
      {subtitle && <p style={{ margin: "8px auto 0", maxWidth: 340, fontSize: 14, lineHeight: 1.45, color: PO.placeholder }}>{subtitle}</p>}
    </div>
  );
}

export function Callout({ children, tone = "info", extra }) {
  const warn = tone === "warn";
  return (
    <div role={warn ? "alert" : undefined} style={{ display: "flex", gap: 10, alignItems: "flex-start", margin: "18px 0 0", padding: "13px 12px", borderRadius: 12, background: warn ? PO.amberBg : PO.calloutBg }}>
      <span style={{ flexShrink: 0, marginTop: 1, color: warn ? PO.amber : PO.primary }}><InfoIcon size={20} /></span>
      {extra ? (
        <div style={{ minWidth: 0 }}>
          <p style={{ margin: 0, fontSize: 14.5, lineHeight: 1.45, color: PO.text }}>{children}</p>
          {extra}
        </div>
      ) : <p style={{ margin: 0, fontSize: 14.5, lineHeight: 1.45, color: PO.text }}>{children}</p>}
    </div>
  );
}

/* ---- Fields: outlined, 52px, floating label ---- */
function Helper({ id, error, helper }) {
  if (!error && !helper) return null;
  return error
    ? <p id={id} role="alert" style={{ margin: "6px 2px 0", fontSize: 12.5, lineHeight: 1.4, color: PO.error }}>{error}</p>
    : <p id={id} style={{ margin: "6px 2px 0", fontSize: 12.5, lineHeight: 1.4, color: PO.textSecondary }}>{helper}</p>;
}

function shell({ label, floated, error, select, children, right }) {
  return (
    <div className="po-box" style={{ position: "relative", height: PO.fieldH, borderRadius: PO.radius, border: `1px solid ${error ? PO.error : (select ? PO.borderSelect : PO.border)}`, background: "#fff" }}>
      <span className="po-label" style={{
        position: "absolute", left: 11, right: right ? 36 : 11, pointerEvents: "none", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis",
        top: floated ? 7 : 15, fontSize: floated ? 12 : 16, lineHeight: floated ? "14px" : "22px",
        color: error ? PO.error : (floated ? PO.textSecondary : PO.placeholder), transition: "all .12s ease",
      }}>{label}</span>
      {children}
    </div>
  );
}

export function TextField({ label, value, onChange, onBlur, helper, error, type = "text", inputMode, autoComplete, maxLength, readOnly, name, max, min, required, spellCheck = false, autoCapitalize = "off", mask }) {
  const id = useId();
  const [focus, setFocus] = useState(false);
  const floated = focus || (value != null && String(value) !== "") || type === "date";
  const hid = (helper || error) ? `${id}-h` : undefined;
  return (
    <div className="po-field" style={{ marginTop: 10 }}>
      {shell({
        label, floated, error,
        children: (
          <input id={id} className="po-input" name={name} type={type} value={value ?? ""} readOnly={readOnly}
            onChange={(e) => onChange && onChange(mask ? mask(e.target.value) : e.target.value)}
            onFocus={() => setFocus(true)} onBlur={() => { setFocus(false); onBlur && onBlur(); }}
            inputMode={inputMode} autoComplete={autoComplete || "off"} maxLength={maxLength} max={max} min={min}
            required={required} spellCheck={spellCheck} autoCapitalize={autoCapitalize}
            aria-label={label} aria-invalid={error ? true : undefined} aria-describedby={hid}
            style={{ position: "absolute", inset: 0, width: "100%", height: "100%", border: "none", background: "transparent", outline: "none", padding: "21px 11px 4px", fontSize: 16, color: readOnly ? PO.textSecondary : PO.text, borderRadius: PO.radius }} />
        ),
      })}
      <Helper id={hid} error={error} helper={helper} />
    </div>
  );
}

export function SelectField({ label, value, onChange, onBlur, helper, error, children, disabled, name, autoComplete }) {
  const id = useId();
  const hid = (helper || error) ? `${id}-h` : undefined;
  const floated = value !== "" && value != null;
  return (
    <div className="po-field" style={{ marginTop: 10 }}>
      {shell({
        label, floated, error, select: true, right: true,
        children: (
          <>
            <select id={id} className="po-input" name={name} value={value ?? ""} disabled={disabled} autoComplete={autoComplete}
              onChange={(e) => onChange(e.target.value)} onBlur={onBlur} aria-label={label} aria-invalid={error ? true : undefined} aria-describedby={hid}
              style={{ position: "absolute", inset: 0, width: "100%", height: "100%", border: "none", background: "transparent", outline: "none", padding: "21px 34px 4px 11px", fontSize: 16, color: PO.text, appearance: "none", WebkitAppearance: "none", borderRadius: PO.radius }}>
              {children}
            </select>
            <span aria-hidden="true" style={{ position: "absolute", right: 12, top: 18, color: PO.textSecondary, pointerEvents: "none" }}><CaretIcon /></span>
          </>
        ),
      })}
      <Helper id={hid} error={error} helper={helper} />
    </div>
  );
}

// A field that opens a bottom sheet instead of a native list.
export function PickerField({ label, valueLabel, onOpen, error, helper }) {
  const id = useId();
  const hid = (helper || error) ? `${id}-h` : undefined;
  return (
    <div className="po-field" style={{ marginTop: 10 }}>
      {shell({
        label, floated: !!valueLabel, error, select: true, right: true,
        children: (
          <button type="button" className="po-input" onClick={onOpen} aria-haspopup="dialog" aria-describedby={hid}
            style={{ position: "absolute", inset: 0, width: "100%", height: "100%", border: "none", background: "transparent", textAlign: "left", padding: "21px 34px 4px 11px", fontSize: 16, color: PO.text, cursor: "pointer", borderRadius: PO.radius, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
            {valueLabel}
            <span aria-hidden="true" style={{ position: "absolute", right: 12, top: 18, color: PO.textSecondary }}><CaretIcon /></span>
          </button>
        ),
      })}
      <Helper id={hid} error={error} helper={helper} />
    </div>
  );
}

// A value that can't be edited here: the label above, the value below.
export function ReadOnlyField({ label, value, action }) {
  return (
    <div style={{ marginTop: 10, minHeight: PO.fieldH, borderRadius: PO.radius, border: `1px solid ${PO.border}`, background: "#FAFAFB", padding: "9px 11px", display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
      <div style={{ minWidth: 0 }}>
        <div style={{ fontSize: 12, lineHeight: "14px", color: PO.textSecondary }}>{label}</div>
        <div style={{ fontSize: 16, lineHeight: "22px", color: PO.text, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{value}</div>
      </div>
      {action}
    </div>
  );
}

/* ---- Selection controls ---- */
export function Checkbox({ checked, onChange, children, error }) {
  const id = useId();
  const textId = `${id}-t`;
  return (
    <div style={{ marginTop: 14 }}>
      <label htmlFor={id} style={{ display: "flex", gap: 11, alignItems: "flex-start", cursor: "pointer", padding: "4px 0" }}>
        <input id={id} className="po-cb" type="checkbox" checked={checked} aria-labelledby={textId} onChange={(e) => onChange(e.target.checked)}
          style={{ position: "absolute", opacity: 0, width: 1, height: 1 }} />
        <span aria-hidden="true" style={{ flexShrink: 0, marginTop: 2, width: 18, height: 18, borderRadius: 3, border: `1.5px solid ${checked ? PO.primary : (error ? PO.error : PO.checkbox)}`, background: checked ? PO.primary : "#fff", display: "flex", alignItems: "center", justifyContent: "center" }}>
          {checked && <CheckIcon size={12} />}
        </span>
        <span id={textId} style={{ fontSize: 13.5, lineHeight: 1.45, fontWeight: 500, color: PO.textSecondary }}>{children}</span>
      </label>
      {error && <p role="alert" style={{ margin: "4px 0 0 29px", fontSize: 12.5, color: PO.error }}>{error}</p>}
    </div>
  );
}

export function RadioRow({ selected, onSelect, title, badge, description, name }) {
  return (
    <button type="button" role="radio" aria-checked={selected} onClick={onSelect} name={name}
      style={{ width: "100%", display: "flex", gap: 14, alignItems: "flex-start", textAlign: "left", background: "none", border: "none", padding: "14px 2px", cursor: "pointer", color: PO.text }}>
      <span aria-hidden="true" style={{ flexShrink: 0, marginTop: 2, width: 20, height: 20, borderRadius: "50%", border: `1.5px solid ${selected ? PO.primary : PO.radio}`, display: "flex", alignItems: "center", justifyContent: "center" }}>
        {selected && <span style={{ width: 10, height: 10, borderRadius: "50%", background: PO.primary }} />}
      </span>
      <span style={{ flex: 1, minWidth: 0 }}>
        <span style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <span style={{ fontSize: 16, fontWeight: 500 }}>{title}</span>
          {badge && <span style={{ fontSize: 11.5, fontWeight: 600, padding: "2px 9px", borderRadius: 999, background: PO.tint, color: "#111112" }}>{badge}</span>}
        </span>
        {description && <span style={{ display: "block", marginTop: 3, fontSize: 13.5, lineHeight: 1.4, color: PO.textSecondary }}>{description}</span>}
      </span>
    </button>
  );
}

/* ---- Bottom sheet: rounded top 16, drag handle, 40% scrim, plain rows ---- */
export function BottomSheet({ open, onClose, label, children }) {
  const ref = useRef(null);
  const drag = useRef(null);
  const [dy, setDy] = useState(0);
  useEffect(() => {
    if (!open) return;
    const prevFocus = document.activeElement;
    if (ref.current) ref.current.focus();
    const key = (e) => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } };
    document.addEventListener("keydown", key, true);
    return () => { document.removeEventListener("keydown", key, true); if (prevFocus && prevFocus.focus) prevFocus.focus({ preventScroll: true }); };
  }, [open, onClose]);
  if (!open) return null;
  const down = (e) => { drag.current = e.touches[0].clientY; };
  const move = (e) => { if (drag.current != null) setDy(Math.max(0, e.touches[0].clientY - drag.current)); };
  const up = () => { if (dy > 90) onClose(); drag.current = null; setDy(0); };
  return (
    <div style={{ position: "fixed", inset: 0, zIndex: 500, maxWidth: 560, margin: "0 auto" }}>
      <div className="po-scrim-in" onClick={onClose} aria-hidden="true" style={{ position: "absolute", inset: 0, background: "rgba(0,0,0,.4)" }} />
      <div ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-label={label} className="po-sheet-in"
        style={{ position: "absolute", left: 0, right: 0, bottom: 0, maxHeight: "86%", overflowY: "auto", background: "#fff", borderRadius: "16px 16px 0 0", paddingBottom: "calc(12px + env(safe-area-inset-bottom))", transform: dy ? `translateY(${dy}px)` : undefined, outline: "none" }}>
        <div onTouchStart={down} onTouchMove={move} onTouchEnd={up} style={{ padding: "7px 0 8px", touchAction: "none" }}>
          <div style={{ width: 33, height: 3, borderRadius: 2, background: PO.handle, margin: "0 auto" }} />
        </div>
        {children}
      </div>
    </div>
  );
}

export function SheetRow({ children, description, onClick, selected }) {
  return (
    <button type="button" onClick={onClick} aria-current={selected ? "true" : undefined}
      style={{ display: "block", width: "100%", textAlign: "left", background: "none", border: "none", padding: "11px 18px", minHeight: 48, cursor: "pointer", color: PO.text, fontWeight: selected ? 600 : 400 }}>
      <span style={{ display: "block", fontSize: 16, lineHeight: 1.35 }}>{children}</span>
      {description && <span style={{ display: "block", marginTop: 2, fontSize: 13.5, lineHeight: 1.4, fontWeight: 400, color: PO.textSecondary }}>{description}</span>}
    </button>
  );
}

/* ---- Where payouts are available ----
   A country is eligible when list_countries says teacher_paid_lessons_enabled
   (Artium has it open AND Stripe can pay there). Shared by the payment account
   screens and the signup note in App.jsx, which passes its own colours. */
export function eligibleCountryNames(countries, countryLabel, lang) {
  return (countries || [])
    .filter((c) => c.teacher_paid_lessons_enabled === true)
    .map((c) => countryLabel(c, lang))
    .sort((a, b) => a.localeCompare(b, lang));
}

export function EligibleCountries({ names, linkColor = PO.link, textColor = PO.textSecondary, fontSize = 13.5 }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  if (!names || names.length === 0) return null;
  return (
    <div style={{ marginTop: 6 }}>
      <button type="button" aria-expanded={open} aria-controls={id} onClick={() => setOpen((v) => !v)}
        style={{ background: "none", border: "none", padding: 0, margin: 0, color: linkColor, font: "inherit", fontSize, fontWeight: 600, cursor: "pointer", textDecoration: "underline", textUnderlineOffset: 2 }}>
        See where payouts are available
      </button>
      {open && (
        <p id={id} translate="no" style={{ margin: "6px 0 0", fontSize: fontSize - 1, lineHeight: 1.5, color: textColor }}>{names.join(", ")}</p>
      )}
    </div>
  );
}
