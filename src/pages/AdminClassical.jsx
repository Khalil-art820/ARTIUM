import React, { useEffect, useRef, useState } from "react";
import { fetchAdminItems, fetchRuns, runNow, setHidden } from "./classicalNewsApi";

// Admin > News & events: what the daily job did, a manual refresh, and hiding
// a story or event. English only.

const RUN_REFUSED = {
  cooldown: "It ran a short while ago. Please wait before refreshing again.",
  forbidden: "This account is not allowed to run the refresh.",
  already_running: "A refresh is already running.",
  server_error: "The refresh could not be started.",
};
// The job reports short codes; these are the ones an admin can act on or that
// need saying plainly. Anything else is shown as it came.
const SAY = {
  not_configured: "no key set yet, so its concerts are left out",
  ai_not_configured: "the AI key is missing, so nothing could be written",
  timeout: "did not answer in time",
  no_items: "sent nothing readable",
  failed: "failed",
  api_401: "the key was refused",
  api_429: "too many requests, or the spending limit was reached",
};
const STATUS_LABEL = { ok: "Everything worked", partial: "Worked, with some problems", failed: "Failed" };
const NAMES = { ticketmaster: "Ticketmaster", paris: "Ville de Paris", openagenda: "OpenAgenda" };
const STATUS_COLOR = { ok: "#1E7F4F", partial: "#9A6400", failed: "#B23B3B" };

const when = (v) => (v ? new Date(v).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "");

// The job's `detail` is free-form: pull out whatever reads as a problem, by
// source where one is named, and keep the raw record available underneath.
function problemsIn(detail) {
  const out = [];
  const text = (v) => (typeof v === "string" ? SAY[v] || v : v?.message || JSON.stringify(v));
  const visit = (node, name, depth) => {
    if (!node || typeof node !== "object" || depth > 4) return;
    if (Array.isArray(node)) { node.forEach((n) => visit(n, name, depth + 1)); return; }
    const id = node.source_name || node.source_id || node.source || node.name || node.id || name;
    const who = NAMES[id] || id;
    if (node.confirm_error) out.push(`${who || "events"}: ${text(node.confirm_error)}`);
    if (Array.isArray(node.failed_batches)) node.failed_batches.forEach((e) => out.push(`${who || "news"}: a batch failed (${text(e)})`));
    const own = node.error || node.problem;
    if (own) out.push(who ? `${who}: ${text(own)}` : text(own));
    else if (node.ok === false) out.push(`${who || "A source"}: failed`);
    for (const [k, v] of Object.entries(node)) {
      if (["error", "problem", "confirm_error", "failed_batches"].includes(k)) continue;
      if ((k === "errors" || k === "problems") && v) {
        if (Array.isArray(v)) v.forEach((e) => out.push(typeof e === "string" ? e : `${e.source || e.source_id || e.name || "Source"}: ${text(e.error || e.message || e)}`));
        else if (typeof v === "object") Object.entries(v).forEach(([s, e]) => out.push(`${s}: ${text(e)}`));
        else out.push(text(v));
      } else if (v && typeof v === "object") visit(v, Array.isArray(node[k]) ? undefined : k, depth + 1);
    }
  };
  visit(detail, undefined, 0);
  return [...new Set(out)];
}

export default function AdminClassical({ card }) {
  const [runs, setRuns] = useState({ rows: [], error: null, loaded: false });
  const [kind, setKind] = useState("news");
  const [items, setItems] = useState({ rows: [], error: null, loaded: false });
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const kindRef = useRef(kind);
  kindRef.current = kind;
  const timers = useRef([]);

  const loadRuns = () => fetchRuns().then((r) => setRuns({ ...r, loaded: true })).catch((error) => setRuns({ rows: [], error, loaded: true }));
  const loadItems = (k = kindRef.current) => fetchAdminItems(k)
    .then((r) => { if (k === kindRef.current) setItems({ ...r, loaded: true }); })
    .catch((error) => setItems({ rows: [], error, loaded: true }));

  useEffect(() => { loadRuns(); return () => timers.current.forEach(clearTimeout); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setItems({ rows: [], error: null, loaded: false }); loadItems(kind); }, [kind]); // eslint-disable-line react-hooks/exhaustive-deps

  async function refresh() {
    setBusy(true); setMessage("");
    let res;
    try { res = await runNow(); } catch { res = { error: "server_error" }; }
    setBusy(false);
    if (res?.error) { setMessage(RUN_REFUSED[res.error] || RUN_REFUSED.server_error); return; }
    if (res?.started === false) { setMessage("Nothing was started: today's run has already succeeded."); return; }
    setMessage("Refresh started. It takes a few minutes.");
    // A few looks back, not a standing poll.
    timers.current = [3000, 30000, 90000, 180000].map((ms) => setTimeout(() => { loadRuns(); loadItems(); }, ms));
  }

  async function toggle(item) {
    const next = !item.hidden;
    const { error } = await setHidden(kind === "news" ? "news" : "event", item.id, next);
    if (error) { window.alert("Could not update: " + error.message); return; }
    setItems((s) => ({ ...s, rows: s.rows.map((r) => (r.id === item.id ? { ...r, hidden: next } : r)) }));
  }

  const last = runs.rows[0];
  const problems = last ? problemsIn(last.detail) : [];
  const muted = { fontSize: 13, color: "#717171", margin: 0, lineHeight: 1.5 };
  const pill = (on) => ({ minHeight: 40, padding: "0 16px", borderRadius: 999, border: `1px solid ${on ? "#000000" : "#DDDDDD"}`, background: on ? "#000000" : "#FFFFFF", color: on ? "#FFFFFF" : "#222222", fontSize: 13, fontWeight: 600, cursor: "pointer" });

  return (
    <div data-no-translate="" style={{ display: "flex", flexDirection: "column", gap: 12, overflowWrap: "anywhere" }}>
      <div style={{ ...card, display: "flex", flexDirection: "column", gap: 10 }}>
        <p style={{ margin: 0, fontSize: 15, fontWeight: 700, color: "#000000" }}>Last run</p>
        {!runs.loaded ? <p style={muted}>Loading…</p> : runs.error ? <p style={muted}>Could not read the run log: {runs.error.message}</p> : !last ? <p style={muted}>The job has not run yet.</p> : (
          <>
            <p style={muted}>
              <strong style={{ color: STATUS_COLOR[last.status] || "#222222" }}>{STATUS_LABEL[last.status] || last.status || (last.finished_at ? "Unknown" : "Running")}</strong>
              {` · ${when(last.started_at)}`}{last.finished_at ? ` to ${when(last.finished_at)}` : ""}
            </p>
            <p style={muted}>{`News added: ${last.news_added ?? 0} · Events updated: ${last.events_upserted ?? 0}`}</p>
            {problems.length > 0 && (
              <ul style={{ ...muted, paddingLeft: 18, color: "#B23B3B" }}>{problems.map((p) => <li key={p}>{p}</li>)}</ul>
            )}
            {last.detail && (
              <details style={muted}>
                <summary style={{ cursor: "pointer" }}>Full record</summary>
                <pre style={{ whiteSpace: "pre-wrap", fontSize: 11.5, margin: "8px 0 0" }}>{JSON.stringify(last.detail, null, 2)}</pre>
              </details>
            )}
          </>
        )}
        <button type="button" onClick={refresh} disabled={busy} style={{ ...pill(true), alignSelf: "flex-start", opacity: busy ? 0.5 : 1 }}>{busy ? "Starting…" : "Refresh now"}</button>
        {message && <p role="status" style={muted}>{message}</p>}
      </div>

      <div style={{ display: "flex", gap: 8 }}>
        <button type="button" style={pill(kind === "news")} aria-pressed={kind === "news"} onClick={() => setKind("news")}>Stories</button>
        <button type="button" style={pill(kind === "event")} aria-pressed={kind === "event"} onClick={() => setKind("event")}>Events</button>
      </div>

      {!items.loaded ? <p style={muted}>Loading…</p> : items.error ? <p style={muted}>Could not load: {items.error.message}</p> : !items.rows.length ? <p style={muted}>Nothing yet.</p> : items.rows.map((r) => (
        <div key={r.id} style={{ ...card, display: "flex", alignItems: "center", gap: 12 }}>
          <div style={{ flex: 1, minWidth: 0, opacity: r.hidden ? 0.5 : 1 }}>
            <p style={{ margin: 0, fontSize: 14, fontWeight: 600, color: "#000000", lineHeight: 1.35 }}>
              {String(r.url || "").startsWith("https://")
                ? <a href={r.url} target="_blank" rel="noopener noreferrer" style={{ color: "inherit" }}>{r.titles?.en || r.title || "Untitled"}</a>
                : r.titles?.en || r.title || "Untitled"}
            </p>
            <p style={{ ...muted, fontSize: 12 }}>
              {(kind === "news" ? [r.source_name, when(r.published_at)] : [r.local_date, r.city, r.source]).filter(Boolean).join(" · ")}{r.hidden ? " · Hidden" : ""}
            </p>
          </div>
          <button type="button" onClick={() => toggle(r)} style={pill(false)}>{r.hidden ? "Show" : "Hide"}</button>
        </div>
      ))}
    </div>
  );
}
