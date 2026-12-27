// All data access for "News | Classical Music Events" (the page and its admin
// section). The daily-classical job fills the tables; nothing here writes them
// except through the admin's rpc.
//
// Preview without the database (local development only; stripped from the
// production build): set window.__classicalStub to an object with any of the
// function names below, each returning (or resolving to) the same shape, then
// open the page.
import { supabase } from "../lib/supabase";
import sampleUrl from "./classicalSample.json?url";

export const NEWS_PAGE = 30;
export const EVENTS_PAGE = 40;
export const CATEGORIES = ["stage", "competitions", "people", "recordings", "education", "industry"];
// The job never files anything as "other", so it is not offered as a filter.
export const KINDS = ["concert", "opera", "festival"];

const stubbed = (name, real) => (...args) => {
  const stub = import.meta.env.DEV && typeof window !== "undefined" && window.__classicalStub;
  return stub && stub[name] ? Promise.resolve(stub[name](...args)) : real(...args);
};

// The tables not being there yet (the migration has not run) is "no edition
// yet", not a failure.
const isMissing = (error) => !!error && (error.code === "42P01" || error.code === "PGRST205" || /does not exist|could not find the table|schema cache/i.test(error.message || ""));
const fail = (error, extra) => ({ ...extra, error: isMissing(error) ? null : error });

/** -> { rows, hasMore, error } */
export const fetchNews = stubbed("fetchNews", async ({ offset = 0, category = "all" } = {}) => {
  let q = supabase.from("classical_news")
    .select("id, url, source_name, published_at, category, importance, titles, summaries, created_at")
    .eq("hidden", false)
    .order("published_at", { ascending: false })
    .order("id", { ascending: false })
    .range(offset, offset + NEWS_PAGE - 1);
  if (category !== "all") q = q.eq("category", category);
  const { data, error } = await q;
  if (error) return fail(error, { rows: [], hasMore: false });
  return { rows: data || [], hasMore: (data || []).length === NEWS_PAGE, error: null };
});

/** The latest edition, for the masthead: -> { updatedAt, publications } */
export const fetchEdition = stubbed("fetchEdition", async () => {
  const { data, error } = await supabase.from("classical_news")
    .select("source_name, created_at")
    .eq("hidden", false)
    .order("created_at", { ascending: false })
    .limit(300);
  if (error || !data?.length) return { updatedAt: null, publications: 0 };
  // One run writes its stories within minutes; six hours allows a retry.
  const since = new Date(data[0].created_at).getTime() - 6 * 3600 * 1000;
  const names = new Set(data.filter((r) => new Date(r.created_at).getTime() >= since).map((r) => r.source_name));
  return { updatedAt: data[0].created_at, publications: names.size };
});

/** -> { rows, total, hasMore, error } */
export const fetchEvents = stubbed("fetchEvents", async ({ offset = 0, from, to = null, country = "", city = "", kind = "", search = "" }) => {
  let q = supabase.from("classical_events")
    .select("id, source, title, kind, starts_at, local_date, local_time, venue, city, country_code, url", { count: "exact" })
    .eq("hidden", false)
    .gte("local_date", from)
    .order("local_date", { ascending: true })
    .order("local_time", { ascending: true, nullsFirst: false })
    .order("id", { ascending: true })
    .range(offset, offset + EVENTS_PAGE - 1);
  if (to) q = q.lte("local_date", to);
  if (country) q = q.eq("country_code", country);
  if (city) q = q.eq("city", city);
  if (kind) q = q.eq("kind", kind);
  // Characters that are syntax inside PostgREST's or() are dropped.
  const term = search.replace(/[,()"\\%*_]/g, " ").replace(/\s+/g, " ").trim();
  if (term) q = q.or(`title.ilike.%${term}%,venue.ilike.%${term}%,city.ilike.%${term}%`);
  const { data, error, count } = await q;
  if (error) return fail(error, { rows: [], total: 0, hasMore: false });
  const rows = data || [];
  return { rows, total: count ?? rows.length, hasMore: offset + rows.length < (count ?? 0), error: null };
});

/** Countries and cities that have upcoming events: -> [{ country_code, city }] */
export const fetchPlaces = stubbed("fetchPlaces", async (from) => {
  const all = [];
  for (let offset = 0; offset < 5000; offset += 1000) {
    const { data, error } = await supabase.from("classical_events")
      .select("country_code, city")
      .eq("hidden", false)
      .gte("local_date", from)
      .order("id", { ascending: true })
      .range(offset, offset + 999);
    if (error || !data) break;
    all.push(...data);
    if (data.length < 1000) break;
  }
  return all;
});

/**
 * The sample edition an admin sees until the daily job is switched on (owner,
 * 2026-12-27: no paid runs before launch). -> the page's four readers over the
 * sample, or null once any real story or event exists, or if that can't be told.
 */
export async function loadSample() {
  const first = (table) => supabase.from(table).select("id").limit(1);
  const real = await Promise.all([first("classical_news"), first("classical_events")]);
  if (real.some((r) => r.error || r.data?.length)) return null;
  const res = await fetch(sampleUrl);
  if (!res.ok) return null;
  const { news, events } = await res.json();
  const page = (list, offset, size) => ({ rows: list.slice(offset, offset + size), total: list.length, hasMore: list.length > offset + size, error: null });
  return {
    fetchNews: async ({ offset = 0, category = "all" } = {}) => page(news.filter((n) => category === "all" || n.category === category), offset, NEWS_PAGE),
    fetchEdition: async () => ({ updatedAt: news[0]?.created_at || null, publications: new Set(news.map((n) => n.source_name)).size }),
    fetchEvents: async ({ offset = 0, from, to = null, country = "", city = "", kind = "", search = "" }) => {
      const term = search.trim().toLowerCase();
      return page(events.filter((e) => e.local_date >= from && (!to || e.local_date <= to)
        && (!country || e.country_code === country) && (!city || e.city === city) && (!kind || e.kind === kind)
        && (!term || `${e.title}\n${e.venue}\n${e.city}`.toLowerCase().includes(term))), offset, EVENTS_PAGE);
    },
    fetchPlaces: async (from) => events.filter((e) => e.local_date >= from).map(({ country_code, city }) => ({ country_code, city })),
  };
}

/* ---- Admin ---- */

export const fetchRuns = stubbed("fetchRuns", async () => {
  const { data, error } = await supabase.from("classical_runs")
    .select("started_at, finished_at, status, news_added, events_upserted, detail")
    .order("started_at", { ascending: false })
    .limit(5);
  return { rows: data || [], error: error || null };
});

export const fetchAdminItems = stubbed("fetchAdminItems", async (kind) => {
  if (kind === "news") {
    const { data, error } = await supabase.from("classical_news")
      .select("id, url, titles, source_name, published_at, hidden")
      .order("created_at", { ascending: false }).limit(40);
    return { rows: data || [], error: error || null };
  }
  const query = (column) => supabase.from("classical_events")
    .select("id, url, title, city, local_date, source, hidden")
    .order(column, { ascending: false }).limit(40);
  let { data, error } = await query("created_at");
  if (error) ({ data, error } = await query("local_date"));
  return { rows: data || [], error: error || null };
});

export const setHidden = stubbed("setHidden", async (kind, id, hidden) => {
  const { error } = await supabase.rpc("classical_set_hidden", { p_kind: kind, p_id: id, p_hidden: hidden });
  return { error: error || null };
});

/** -> { ok, started } or { error: 'cooldown' | 'forbidden' | 'already_running' | 'server_error' } */
export const runNow = stubbed("runNow", async () => {
  const { data, error } = await supabase.functions.invoke("daily-classical", { body: { action: "run" } });
  if (!error) return data || { error: "server_error" };
  // A refusal arrives as a non-2xx response; its body names the reason.
  try {
    const body = await error.context.json();
    if (body?.error) return { error: body.error };
  } catch { /* not a JSON response */ }
  return { error: "server_error" };
});
