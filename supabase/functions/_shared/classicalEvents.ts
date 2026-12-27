// Event sources for daily-classical: Ticketmaster (only with an API key) and two
// open-data agendas. No Deno or npm imports, so it also runs under Node.
//
// Licences: Paris "Que faire à Paris" is ODbL (credit "Ville de Paris");
// OpenAgenda is Licence Ouverte 1.0 (credit "OpenAgenda"). Only public event
// fields are requested: the datasets also carry organisers' contact details,
// which are never asked for.

import { cleanUrl, errorCode, plainText, readCapped, truncate } from "./classicalFeeds.ts";

export type Kind = "concert" | "opera" | "festival" | "other";
export type EventRow = {
  source: "ticketmaster" | "paris" | "openagenda";
  source_event_id: string;
  title: string;
  kind: Kind;
  starts_at: string | null;
  local_date: string;
  local_time: string | null;
  venue: string | null;
  city: string | null;
  country_code: string;
  url: string;
};
// `hint` is shown to the editor only, never stored.
export type Candidate = EventRow & { hint?: string };
// `minor`: part of the source failed, not enough to be worth a second run.
export type SourceReport = { fetched: number; usable: number; error?: string; minor?: boolean };

export const norm = (s: string) =>
  (s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, " ").trim();

const CLASSICAL =
  /\b(musique classique|classique|classical|opera|lyrique|symphoni\w*|philharmoni\w*|orchestre|baroque|recital|musique de chambre|musique ancienne|quatuor|quintette|concertos?|oratorio|requiem|cantates?|vivaldi|mozart|bach|beethoven|chopin|debussy|schubert|brahms|haendel|handel|haydn|ravel|faure|verdi|puccini|tchaikovsk\w*|choeur|chorale|soprano|violoncelle|pianiste|violoniste)\b/;
export const looksClassical = (text: string) => CLASSICAL.test(norm(text.replace(/œ/g, "oe")));

export function kindOf(title: string, tags = ""): Kind {
  const t = norm(`${title} ${tags}`);
  if (/\bfestival\b/.test(t)) return "festival";
  if (/\b(opera|operette)\b/.test(t)) return "opera";
  return "concert";
}

const DAY = 86_400_000;
const WINDOW_DAYS = 60;

// "2026-12-29T20:45:00+02:00" -> the wall-clock date and time as written.
const wall = (iso: string) => ({ date: iso.slice(0, 10), time: /T\d{2}:\d{2}/.test(iso) ? `${iso.slice(11, 16)}:00` : null });

// The instant of a Paris wall-clock time (the Paris dataset writes summer
// offsets all year, so its offsets are ignored).
function parisInstant(date: string, time: string): string {
  const guess = Date.parse(`${date}T${time}Z`);
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Paris", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  }).formatToParts(new Date(guess));
  const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
  const shown = Date.parse(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:00Z`);
  return new Date(guess - (shown - guess)).toISOString();
}

// More than 300 days from first to last date: a permanent offer, not an event.
const allYear = (from?: string, to?: string) => !!from && !!to && Date.parse(to) - Date.parse(from) > 300 * DAY;

function nextOccurrence(starts: string[], now: number): string | null {
  const upcoming = starts.filter((s) => Date.parse(s) >= now && Date.parse(s) <= now + WINDOW_DAYS * DAY);
  upcoming.sort((a, b) => Date.parse(a) - Date.parse(b));
  return upcoming[0] ?? null;
}

// Titles, venues and cities are published as they are: a listing that carries a
// link, an e-mail address or a phone number is an advert, and is skipped.
const DATE = /\b\d{1,2}[./-]\d{1,2}[./-](19|20)\d\d\b/g;
const SPAM = [
  /https?:\/\/|www\./i,
  /[\w.+-]@[\w-]+\.[a-z]{2,}/i,
  /\b[a-z0-9-]{2,}\.(com|net|org|info|biz|xyz|online|shop|site|club|top)\b/i,
  /\b[a-z0-9-]{2,}\.(fr|de|ch|uk|io|co|ru|cn|ly|me)\b(?![.'’])/,
  /\b[a-z0-9-]+\.[a-z]{2,}\/\S/i,
  /(\+|\b0)([\s().-]{0,2}\d){8,}/, // +33 6 12 34 56 78, 06.12.34.56.78
  /(\(\d{3}\)|\b\d{3})[\s.-]?\d{3}[\s.-]\d{4}\b/, // (212) 555-1234
  /\d{10,}/,
];
// Postgres refuses a whole batch over one impossible date such as 2027-13-45.
export const isRealDate = (v: unknown): boolean => {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
};

export const isSpam = (...values: (string | null)[]) =>
  values.some((v) => !!v && SPAM.some((re) => re.test(v.replace(DATE, " "))));

async function getJson(url: string, timeout = 20_000) {
  const res = await fetch(url, { headers: { "User-Agent": "ArtiumNews/1.0 (feed reader)" }, signal: AbortSignal.timeout(timeout) });
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`http_${res.status}`);
  }
  return JSON.parse(new TextDecoder().decode(await readCapped(res, 20_000_000)));
}

const text = (v: unknown, max: number): string | null => (typeof v === "string" && plainText(v) ? truncate(plainText(v), max) : null);

// ---- Paris -------------------------------------------------------------
const PARIS = "https://opendata.paris.fr/api/explore/v2.1/catalog/datasets/que-faire-a-paris-/exports/json";

export function parseParis(records: Record<string, any>[], now = Date.now()): Candidate[] {
  const out: Candidate[] = [];
  for (const r of records) {
    const title = text(r.title, 200);
    const url = cleanUrl(String(r.url ?? ""), ["paris.fr"]);
    const venue = text(r.address_name, 200);
    const city = text(r.address_city, 100);
    if (!title || !url || !r.id || isSpam(title, venue, city)) continue;
    if (allYear(r.date_start, r.date_end)) continue;
    const about = `${title} ${plainText(String(r.lead_text ?? ""))} ${plainText(String(r.description ?? "")).slice(0, 1500)}`;
    if (!looksClassical(about)) continue;
    const starts = String(r.occurrences ?? "").split(";").map((o) => o.split("_")[0]).filter(Boolean);
    let date: string, time: string | null;
    if (starts.length) {
      const next = nextOccurrence(starts, now);
      if (!next) continue;
      ({ date, time } = wall(next));
    } else {
      const start = String(r.date_start ?? "");
      if (!(Date.parse(start) >= now && Date.parse(start) <= now + WINDOW_DAYS * DAY)) continue;
      date = start.slice(0, 10);
      time = null;
    }
    out.push({
      source: "paris",
      source_event_id: String(r.id),
      title,
      kind: kindOf(title, String(r.qfap_tags ?? "")),
      starts_at: time ? parisInstant(date, time) : null,
      local_date: date,
      local_time: time,
      venue,
      city,
      country_code: "FR",
      url,
      hint: truncate(plainText(String(r.lead_text ?? "")), 160),
    });
  }
  return out;
}

async function fetchParis() {
  const q = new URLSearchParams({
    where: 'date_end >= now() and date_start <= now(days=60) and qfap_tags like "Concert"',
    select: "id,url,title,lead_text,description,date_start,date_end,occurrences,address_name,address_city,qfap_tags",
  });
  const records = await getJson(`${PARIS}?${q}`);
  return { fetched: records.length as number, events: parseParis(records) };
}

// ---- OpenAgenda (all of France) ---------------------------------------
const AGENDA = "https://public.opendatasoft.com/api/explore/v2.1/catalog/datasets/evenements-publics-openagenda/exports/json";

export function parseOpenAgenda(records: Record<string, any>[], now = Date.now()): Candidate[] {
  const out: Candidate[] = [];
  for (const r of records) {
    const title = text(r.title_fr, 200);
    const url = cleanUrl(String(r.canonicalurl ?? ""), ["openagenda.com"]);
    const venue = text(r.location_name, 200);
    const city = text(r.location_city, 100);
    if (!title || !url || !r.uid || isSpam(title, venue, city)) continue;
    if (allYear(r.firstdate_begin, r.lastdate_end)) continue;
    // status: 1 scheduled, 2 rescheduled, 3 moved online, 4 postponed, 5 full, 6 cancelled.
    if (/"id":\s*(4|6)\b/.test(typeof r.status === "string" ? r.status : JSON.stringify(r.status ?? ""))) continue;
    const keywords = (Array.isArray(r.keywords_fr) ? r.keywords_fr.join(", ") : String(r.keywords_fr ?? "")).slice(0, 2000);
    if (!looksClassical(`${title} ${keywords}`)) continue;
    let starts: string[] = [];
    try {
      const t = typeof r.timings === "string" ? JSON.parse(r.timings) : r.timings;
      starts = (t ?? []).map((x: { begin?: string }) => x.begin).filter(Boolean);
    } catch { /* unreadable timings: no known next date */ }
    const next = nextOccurrence(starts, now);
    if (!next) continue;
    const { date, time } = wall(next);
    const cc = String(r.location_countrycode ?? "FR").toUpperCase();
    out.push({
      source: "openagenda",
      source_event_id: String(r.uid),
      title,
      kind: kindOf(title, keywords),
      starts_at: new Date(next).toISOString(),
      local_date: date,
      local_time: time,
      venue,
      city,
      country_code: /^[A-Z]{2}$/.test(cc) ? cc : "FR",
      url,
      hint: truncate(plainText(`${keywords}. ${r.description_fr ?? ""}`), 160),
    });
  }
  return out;
}

async function fetchOpenAgenda() {
  const words = ["musique classique", "opéra", "lyrique", "baroque", "symphonique", "récital", "musique de chambre", "orchestre"];
  const q = new URLSearchParams({
    where: `lastdate_end >= now() and firstdate_begin <= now(days=60) and (${words.map((w) => `search(keywords_fr, "${w}")`).join(" or ")})`,
    select: "uid,canonicalurl,title_fr,description_fr,keywords_fr,timings,firstdate_begin,lastdate_end,location_name,location_city,location_countrycode,status",
  });
  const records = await getJson(`${AGENDA}?${q}`, 30_000);
  return { fetched: records.length as number, events: parseOpenAgenda(records) };
}

// ---- Ticketmaster Discovery API v2 ------------------------------------
const TM_COUNTRIES = ["US", "CA", "MX", "GB", "IE", "FR", "DE", "AT", "CH", "NL", "BE", "LU", "ES", "IT", "PT", "PL", "CZ", "HU", "DK", "NO", "SE", "FI", "GR", "AU", "NZ"];
const TM_PAGES = 2; // of 200; the API refuses size*page >= 1000.
// Up to this many countries may fail without the run counting as failed (and
// being retried).
const TM_TOLERATED = 3;

export function parseTicketmaster(events: Record<string, any>[], country: string): Candidate[] {
  const out: Candidate[] = [];
  for (const e of events) {
    const start = e?.dates?.start ?? {};
    const venue = e?._embedded?.venues?.[0];
    const title = text(e?.name, 200);
    // https only: the API documentation doesn't say which hosts it links to.
    const url = cleanUrl(String(e?.url ?? ""));
    const place = text(venue?.name, 200);
    const city = text(venue?.city?.name, 100);
    if (!title || !url || !e.id || isSpam(title, place, city) || !isRealDate(start.localDate) || start.dateTBD || start.dateTBA) continue;
    if (["cancelled", "canceled", "postponed"].includes(e?.dates?.status?.code)) continue;
    const c = e?.classifications?.[0];
    const labels = `${c?.genre?.name ?? ""} ${c?.subGenre?.name ?? ""}`;
    const cc = String(venue?.country?.countryCode ?? country).toUpperCase();
    out.push({
      source: "ticketmaster",
      source_event_id: String(e.id),
      title,
      kind: kindOf(title, labels),
      starts_at: start.dateTime && !Number.isNaN(Date.parse(start.dateTime)) ? new Date(start.dateTime).toISOString() : null,
      local_date: start.localDate,
      local_time: /^\d{2}:\d{2}/.test(start.localTime ?? "") && !start.noSpecificTime ? start.localTime.slice(0, 5) + ":00" : null,
      venue: place,
      city,
      country_code: /^[A-Z]{2}$/.test(cc) ? cc : country,
      url,
    });
  }
  return out;
}

async function fetchTicketmaster(key: string) {
  const iso = (t: number) => new Date(t).toISOString().slice(0, 19) + "Z";
  const events: Candidate[] = [];
  let fetched = 0;
  let failed: string | undefined;
  let failures = 0;
  // Request starts spaced 220 ms apart: under the 5 per second limit.
  let slot = Date.now();
  const paced = async (url: string) => {
    slot = Math.max(slot + 220, Date.now());
    await new Promise((r) => setTimeout(r, slot - Date.now()));
    return await getJson(url, 12_000);
  };
  await Promise.all(TM_COUNTRIES.map(async (country) => {
    try {
      for (let page = 0; page < TM_PAGES; page++) {
        // The key is in the URL: the URL is never logged.
        const q = new URLSearchParams({
          apikey: key, countryCode: country, classificationName: "classical,opera", size: "200", page: String(page),
          sort: "date,asc", locale: "*", startDateTime: iso(Date.now()), endDateTime: iso(Date.now() + 90 * DAY),
        });
        const data = await paced(`https://app.ticketmaster.com/discovery/v2/events.json?${q}`);
        const list = data?._embedded?.events ?? [];
        fetched += list.length;
        events.push(...parseTicketmaster(list, country));
        if (page + 1 >= (data?.page?.totalPages ?? 0)) break;
      }
    } catch (e) {
      failed = errorCode(e);
      failures++;
    }
  }));
  return { fetched, events, error: failed, minor: failures > 0 && failures <= TM_TOLERATED };
}

export async function fetchEvents(ticketmasterKey?: string) {
  const jobs: [EventRow["source"], Promise<{ fetched: number; events: Candidate[]; error?: string; minor?: boolean }>][] = [
    ["paris", fetchParis()],
    ["openagenda", fetchOpenAgenda()],
  ];
  if (ticketmasterKey) jobs.push(["ticketmaster", fetchTicketmaster(ticketmasterKey)]);
  const settled = await Promise.allSettled(jobs.map(([, p]) => p));
  const events: Candidate[] = [];
  const report: Record<string, SourceReport> = {};
  if (!ticketmasterKey) report.ticketmaster = { fetched: 0, usable: 0, error: "not_configured" };
  settled.forEach((r, i) => {
    const source = jobs[i][0];
    if (r.status === "fulfilled") {
      events.push(...r.value.events);
      report[source] = { fetched: r.value.fetched, usable: r.value.events.length, ...(r.value.error ? { error: r.value.error, minor: r.value.minor } : {}) };
    } else {
      report[source] = { fetched: 0, usable: 0, error: errorCode(r.reason) };
    }
  });
  return { events, report };
}

export const sameShowKey = (e: { title: string; venue: string | null; city: string | null }) =>
  `${norm(e.title)}|${norm(e.venue || e.city || "")}`;

// One row per show: a run of the same title at the same venue keeps its next
// date, and the same title+date+city from two sources is kept once (the order
// of preference: Ticketmaster, Paris, OpenAgenda). Then at most `max`, taken
// country by country in turn, soonest first, so one country can't fill the page.
export function dedupeAndCap(events: Candidate[], max = 400, today = new Date().toISOString().slice(0, 10)): Candidate[] {
  const rank = { ticketmaster: 0, paris: 1, openagenda: 2 };
  const sorted = events
    .filter((e) => e.local_date >= today)
    .sort((a, b) => a.local_date.localeCompare(b.local_date) || rank[a.source] - rank[b.source] || (a.local_time ?? "").localeCompare(b.local_time ?? ""));
  const shows = new Set<string>();
  const sameDay = new Set<string>();
  const byCountry = new Map<string, Candidate[]>();
  for (const e of sorted) {
    const show = sameShowKey(e);
    const day = `${norm(e.title)}|${e.local_date}|${norm(e.city || "")}`;
    if (shows.has(show) || sameDay.has(day)) continue;
    shows.add(show);
    sameDay.add(day);
    const list = byCountry.get(e.country_code) ?? [];
    list.push(e);
    byCountry.set(e.country_code, list);
  }
  const out: Candidate[] = [];
  for (let i = 0; out.length < max; i++) {
    let added = false;
    for (const list of byCountry.values()) {
      if (i < list.length && out.length < max) {
        out.push(list[i]);
        added = true;
      }
    }
    if (!added) break;
  }
  return out;
}
