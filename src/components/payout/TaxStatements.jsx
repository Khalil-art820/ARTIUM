import React, { useEffect, useState } from "react";
import { PO } from "./tokens.js";
import { StatementSheet } from "./StatementView.jsx";
import { taxStatement } from "./statementApi.js";

// Settings → Payout account: the teacher's published yearly statements. Shows
// nothing when there are none or when they can't be read, so it never gets in
// the way of the payout screen.
export default function TaxStatements({ fontFamily }) {
  const [years, setYears] = useState([]);
  const [open, setOpen] = useState(null);

  useEffect(() => {
    let live = true;
    taxStatement({ action: "my_years" }).then((r) => { if (live && Array.isArray(r.data?.years)) setYears(r.data.years); });
    return () => { live = false; };
  }, []);

  if (years.length === 0) return null;
  return (
    <section style={{ marginTop: 18 }}>
      <h3 style={{ margin: 0, paddingBottom: 6, borderBottom: `1px solid ${PO.cardBorder}`, fontSize: 15.5, fontWeight: 700, color: PO.text }}>Yearly tax statements</h3>
      {years.map((y) => (
        <button key={y} type="button" onClick={() => setOpen(y)} aria-haspopup="dialog"
          style={{ display: "flex", width: "100%", alignItems: "center", justifyContent: "space-between", gap: 12, minHeight: 48, padding: "10px 0", background: "none", border: "none", borderBottom: `1px solid ${PO.cardBorder}`, textAlign: "left", fontSize: 15, fontWeight: 600, color: PO.text, cursor: "pointer" }}>
          <span>{`Your ${y} statement`}</span>
          <span aria-hidden="true" style={{ color: PO.textSecondary }}>›</span>
        </button>
      ))}
      {open !== null && <StatementSheet request={{ action: "my_statement", year: open }} fontFamily={fontFamily} onClose={() => setOpen(null)} />}
    </section>
  );
}
