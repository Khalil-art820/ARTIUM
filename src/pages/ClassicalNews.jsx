import React, { useEffect, useMemo, useRef, useState } from "react";
import { currentLanguage } from "../i18n/runtime";
import { readLang } from "../components/ArtiumMenu.jsx";
import { CATEGORIES, KINDS, fetchEdition, fetchEvents, fetchNews, fetchPlaces, loadSample } from "./classicalNewsApi";
import "./classical-news.css";

const LIVE = { fetchNews, fetchEdition, fetchEvents, fetchPlaces };

// "News | Classical Music Events": a printed arts page. Stories arrive already
// translated by the daily job, so everything that came from the database is
// data-no-translate; the page's own words are exact strings for the i18n layer.

const LOCALES = { en: "en-GB", de: "de-DE", es: "es-ES", fr: "fr-FR", nl: "nl-NL", it: "it-IT", "pt-BR": "pt-BR", pl: "pl-PL" };
const TAB_KEY = "artium_classical_tab";

const CATEGORY_LABEL = { stage: "On stage", competitions: "Competitions", people: "People", recordings: "Recordings", education: "Education", industry: "Industry" };
const KIND_LABEL = { concert: "Concert", opera: "Opera", festival: "Festival", other: "Event" };

// Artium's own photographs only, never a publication's, and none with a
// recognisable face: beside a story that names a musician, a reader would take
// the photo to be that person. `pos` keeps the subject in frame when a portrait
// photo is cropped to landscape.
const PHOTOS = {
  piano: { src: "/gate-cards/piano.webp", pos: "50% 68%" },
  strings: { src: "/gate-cards/cello-hands.webp", pos: "50% 50%" },
  voice: { src: "/gate-cards/voice.webp", pos: "50% 72%" },
  trumpet: { src: "/gate-cards/trumpet.webp", pos: "50% 60%" },
  masters: { src: "/gate-cards/masters.webp", pos: "50% 30%" },
};
const KEYWORDS = [
  ["piano", /\bpian(o|ist)/i],
  ["strings", /\b(violin(ist)?|viola|violist|cello|cellist)\b/i],
  ["voice", /\b(opera|soprano|mezzo|tenor|baritone|choir|chorus|singer|vocal)/i],
  ["masters", /\b(conductor|conducts|maestro|orchestra|philharmonic|symphony)/i],
];
const BY_CATEGORY = { stage: "masters", competitions: "strings", people: "masters", recordings: "piano", education: "voice", industry: "trumpet" };

function hashOf(s) {
  let h = 0;
  for (const c of String(s)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return h;
}
// A story gets the photo that suits it, unless that would repeat one of the two
// photos just above it.
function photoFor(story, used) {
  const text = `${story.titles?.en || ""} ${story.summaries?.en || ""}`;
  let key = (KEYWORDS.find(([, re]) => re.test(text)) || [])[0] || BY_CATEGORY[story.category] || "masters";
  const recent = used.slice(-2);
  if (recent.includes(key)) {
    const others = Object.keys(PHOTOS).filter((k) => !recent.includes(k) && k !== "trumpet");
    key = others[hashOf(story.id) % others.length];
  }
  return key;
}

const localISO = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const fromISO = (iso) => { const [y, m, d] = iso.split("-").map(Number); return new Date(y, m - 1, d); };
const daysAgo = (n) => { const d = new Date(); d.setDate(d.getDate() - n); return localISO(d); };
const safeUrl = (u) => (typeof u === "string" && u.startsWith("https://") ? u : null);
const fmt = (date, locale, opts) => date.toLocaleDateString(locale, opts);

function rangeEnd(when) {
  const d = new Date();
  if (when === "week") d.setDate(d.getDate() + ((7 - d.getDay()) % 7));      // to Sunday
  else if (when === "month") d.setMonth(d.getMonth() + 1, 0);                // to the last day
  else return null;
  return localISO(d);
}

function updatedLine(edition, locale) {
  if (!edition?.updatedAt) return null;
  const at = new Date(edition.updatedAt);
  const day = localISO(at);
  const n = edition.publications;
  const from = n === 1 ? "from 1 publication" : `from ${n} publications`;
  if (day === daysAgo(0)) return at.getHours() < 12 ? `Updated this morning ${from}` : `Updated today ${from}`;
  if (day === daysAgo(1)) return `Updated yesterday ${from}`;
  return `Last updated on ${fmt(at, locale, { day: "numeric", month: "long" })}`;
}

const Out = () => (
  <svg className="cn-out" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M7 17L17 7M8 7h9v9" />
  </svg>
);

function Meta({ story, locale }) {
  const at = new Date(story.published_at);
  return (
    <p className="cn-meta">
      <span data-no-translate="">{story.source_name}</span>
      {!isNaN(at) && (
        <time dateTime={story.published_at} data-no-translate="">
          {`${fmt(at, locale, { day: "numeric", month: "short" })}, ${at.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" })}`}
        </time>
      )}
    </p>
  );
}

function ReadOn({ story, className }) {
  const url = safeUrl(story.url);
  if (!url) return null;
  return (
    <a className={className} href={url} target="_blank" rel="noopener noreferrer">
      <span>{`Read on ${story.source_name}`}</span><Out />
    </a>
  );
}

function Story({ story, lead = false, photo = null, lang, locale }) {
  const title = story.titles?.[lang] || story.titles?.en || "";
  const summary = story.summaries?.[lang] || story.summaries?.en || "";
  const Heading = lead ? "h2" : "h3";
  return (
    <article className={lead ? "cn-lead" : `cn-story${photo ? " has-thumb" : ""}`}>
      {photo && (
        <span className={lead ? "cn-lead-photo" : "cn-thumb"} aria-hidden="true">
          <img src={PHOTOS[photo].src} style={{ objectPosition: PHOTOS[photo].pos }} alt="" loading={lead ? "eager" : "lazy"} />
        </span>
      )}
      <div className="cn-story-text">
        {CATEGORY_LABEL[story.category] && <p className="cn-kicker">{CATEGORY_LABEL[story.category]}</p>}
        <Heading className="cn-headline" data-no-translate="">{title}</Heading>
        {summary && <p className="cn-summary" data-no-translate="">{summary}</p>}
        <Meta story={story} locale={locale} />
        <ReadOn story={story} className={lead ? "cn-btn" : "cn-link"} />
      </div>
    </article>
  );
}

function Problem({ onRetry }) {
  return (
    <div className="cn-empty" role="alert">
      <p>We couldn't load this page. Please try again.</p>
      <button type="button" className="cn-btn" onClick={onRetry}>Try again</button>
    </div>
  );
}
const Loading = () => <p className="cn-loading" role="status">Loading…</p>;

// Paged loading shared by both halves. `params` is the current filter set;
// a late answer for an older set is dropped.
function usePaged(fetcher, params) {
  const [state, setState] = useState({ rows: [], total: 0, hasMore: false, loading: true, more: false, error: null });
  const [attempt, setAttempt] = useState(0);
  const run = useRef(0);
  const key = JSON.stringify(params);

  const load = async (offset) => {
    const id = offset ? run.current : ++run.current;
    setState((s) => (offset ? { ...s, more: true } : { ...s, loading: true, error: null }));
    let res;
    try { res = await fetcher({ ...params, offset }); } catch (error) { res = { rows: [], hasMore: false, error }; }
    if (id !== run.current) return;
    setState((s) => {
      // A failed "load more" keeps what is on screen and can be pressed again.
      if (res.error && offset) return { ...s, more: false };
      const seen = new Set(offset ? s.rows.map((r) => r.id) : []);
      const rows = offset ? [...s.rows, ...res.rows.filter((r) => !seen.has(r.id))] : res.rows;
      return { rows, total: res.total ?? rows.length, hasMore: res.hasMore, loading: false, more: false, error: res.error };
    });
  };

  useEffect(() => { load(0); return () => { run.current += 1; }; }, [key, attempt]); // eslint-disable-line react-hooks/exhaustive-deps
  return { ...state, loadMore: () => load(state.rows.length), retry: () => setAttempt((n) => n + 1) };
}

function News({ api, lang, locale }) {
  const [category, setCategory] = useState("all");
  const { rows, loading, error, hasMore, more, loadMore, retry } = usePaged(api.fetchNews, { category });

  // The lead: the most important story of the newest edition.
  const lead = useMemo(() => {
    if (!rows.length) return null;
    const newest = Math.max(...rows.map((r) => new Date(r.created_at).getTime() || 0));
    return rows.filter((r) => (new Date(r.created_at).getTime() || 0) >= newest - 6 * 3600 * 1000)
      .reduce((best, r) => (!best || (r.importance || 0) > (best.importance || 0) ? r : best), null) || rows[0];
  }, [rows]);

  // Photos are handed out in reading order: the lead, then every third story,
  // so the list stays typographic. Earlier choices never change as more load.
  const { groups, leadPhoto } = useMemo(() => {
    const used = lead ? [photoFor(lead, [])] : [];
    const first = used[0] || null;
    const out = [];
    rows.filter((r) => r.id !== lead?.id).forEach((story, i) => {
      let photo = null;
      if (i % 3 === 0) { photo = photoFor(story, used); used.push(photo); }
      const at = new Date(story.published_at);
      const day = isNaN(at) ? "" : localISO(at);
      let group = out[out.length - 1];
      if (!group || group.day !== day) { group = { day, items: [] }; out.push(group); }
      group.items.push({ story, photo });
    });
    return { groups: out, leadPhoto: first };
  }, [rows, lead]);

  const dayLabel = (day) => {
    if (day === daysAgo(0)) return <h2 className="cn-day">Today</h2>;
    if (day === daysAgo(1)) return <h2 className="cn-day">Yesterday</h2>;
    return <h2 className="cn-day" data-no-translate="">{day ? fmt(fromISO(day), locale, { weekday: "long", day: "numeric", month: "long" }) : ""}</h2>;
  };

  return (
    <>
      <div className="cn-chips" role="group" aria-label="Story categories">
        {["all", ...CATEGORIES].map((c) => (
          <button key={c} type="button" className={`cn-chip${category === c ? " is-on" : ""}`} aria-pressed={category === c} onClick={() => setCategory(c)}>
            {c === "all" ? "All" : CATEGORY_LABEL[c]}
          </button>
        ))}
      </div>
      <p className="cn-sr" aria-live="polite">{loading ? "" : rows.length === 1 ? "1 story" : `${rows.length} stories`}</p>
      {loading ? <Loading /> : error ? <Problem onRetry={retry} /> : !rows.length ? (
        <div className="cn-empty">
          <p>{category === "all" ? "The first edition is on its way." : "No stories in this category yet."}</p>
        </div>
      ) : (
        <>
          {lead && <Story story={lead} lead photo={leadPhoto} lang={lang} locale={locale} />}
          {groups.map((g) => (
            <section key={g.day} className="cn-group">
              {dayLabel(g.day)}
              <div className="cn-stories">
                {g.items.map(({ story, photo }) => <Story key={story.id} story={story} photo={photo} lang={lang} locale={locale} />)}
              </div>
            </section>
          ))}
          {hasMore && <button type="button" className="cn-more" onClick={loadMore} disabled={more}>{more ? "Loading…" : "Load more"}</button>}
        </>
      )}
    </>
  );
}

// An outlined chip with the phone's own picker laid over it.
function Pick({ label, value, onChange, options, disabled = false }) {
  const chosen = options.find((o) => o.value === value);
  const on = !!value && value !== "any";
  return (
    <label className={`cn-chip cn-pick${on ? " is-on" : ""}${disabled ? " is-off" : ""}`}>
      <span aria-hidden="true" {...(on && chosen?.raw ? { "data-no-translate": "" } : {})}>{on && chosen ? chosen.label : label}</span>
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6" /></svg>
      <select aria-label={label} value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
        {options.map((o) => <option key={o.value} value={o.value} {...(o.raw ? { "data-no-translate": "" } : {})}>{o.label}</option>)}
      </select>
    </label>
  );
}

// Where the concert listings come from, credited under the list (their
// licences ask for it). Ids as written by the daily job.
const SOURCES = {
  paris: { name: "Ville de Paris – Que faire à Paris (ODbL)", url: "https://opendata.paris.fr/explore/dataset/que-faire-a-paris-/" },
  openagenda: { name: "OpenAgenda (Licence Ouverte)", url: "https://openagenda.com/" },
  ticketmaster: { name: "Ticketmaster", url: "https://www.ticketmaster.com/" },
};

const NO_FILTERS = { country: "", city: "", when: "any", kind: "", search: "" };

function Concerts({ api, lang, locale, myCountry }) {
  const [filters, setFilters] = useState(NO_FILTERS);
  const [typed, setTyped] = useState("");
  const [places, setPlaces] = useState([]);
  const [noneIn, setNoneIn] = useState("");   // the reader's country, when it has no concerts yet
  const today = daysAgo(0);

  useEffect(() => {
    let live = true;
    api.fetchPlaces(today).then((p) => { if (live) setPlaces(p || []); }).catch(() => {});
    return () => { live = false; };
  }, [today, api]);
  useEffect(() => {
    const t = setTimeout(() => setFilters((f) => (f.search === typed.trim() ? f : { ...f, search: typed.trim() })), 350);
    return () => clearTimeout(t);
  }, [typed]);

  const set = (patch) => setFilters((f) => ({ ...f, ...patch }));
  const clear = () => { setFilters(NO_FILTERS); setTyped(""); setNoneIn(""); };
  // "Near me" for a country with nothing listed: every country instead of an
  // empty page, and say so.
  useEffect(() => {
    if (!myCountry || filters.country !== myCountry || !places.length) return;
    if (places.some((p) => p.country_code === myCountry)) return;
    set({ country: "", city: "" });
    setNoneIn(myCountry);
  }, [filters.country, places, myCountry]); // eslint-disable-line react-hooks/exhaustive-deps
  const filtered = !!(filters.country || filters.city || filters.kind || filters.search || filters.when !== "any");

  const { rows, total, loading, error, hasMore, more, loadMore, retry } = usePaged(api.fetchEvents, {
    from: today, to: rangeEnd(filters.when), country: filters.country, city: filters.city, kind: filters.kind, search: filters.search,
  });

  const countryName = useMemo(() => {
    let names = null;
    try { names = new Intl.DisplayNames([lang], { type: "region" }); } catch { /* very old browser */ }
    return (code) => { if (!code) return ""; try { return names?.of(code.toUpperCase()) || code; } catch { return code; } };
  }, [lang]);
  const sorted = (list) => list.sort((a, b) => a.label.localeCompare(b.label, lang));
  const countryOptions = sorted([...new Set([...places.map((p) => p.country_code), filters.country].filter(Boolean))].map((c) => ({ value: c, label: countryName(c), raw: true })));
  const cityOptions = sorted([...new Set(places.filter((p) => !filters.country || p.country_code === filters.country).map((p) => p.city).filter(Boolean))].map((c) => ({ value: c, label: c, raw: true })));
  const nearOn = !!myCountry && filters.country === myCountry && !filters.city;

  const groups = [];
  rows.forEach((e) => {
    let g = groups[groups.length - 1];
    if (!g || g.day !== e.local_date) { g = { day: e.local_date, items: [] }; groups.push(g); }
    g.items.push(e);
  });

  return (
    <>
      <div className="cn-search">
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="M20 20l-3.5-3.5" /></svg>
        <input type="search" value={typed} onChange={(e) => setTyped(e.target.value)} placeholder="Search concerts, venues, cities" aria-label="Search concerts, venues, cities" />
      </div>
      <div className="cn-chips" role="group" aria-label="Concert filters">
        {myCountry && (
          <button type="button" className={`cn-chip${nearOn ? " is-on" : ""}`} aria-pressed={nearOn}
            onClick={() => { setNoneIn(""); set(nearOn ? { country: "", city: "" } : { country: myCountry, city: "" }); }}>Near me</button>
        )}
        <Pick label="Country" value={filters.country} onChange={(country) => { setNoneIn(""); set({ country, city: "" }); }} options={[{ value: "", label: "All countries" }, ...countryOptions]} />
        <Pick label="City" value={filters.city} onChange={(city) => set({ city })} options={[{ value: "", label: "All cities" }, ...cityOptions]} />
        <Pick label="When" value={filters.when} onChange={(when) => set({ when })} options={[{ value: "any", label: "Any date" }, { value: "week", label: "This week" }, { value: "month", label: "This month" }]} />
        <Pick label="Type" value={filters.kind} onChange={(kind) => set({ kind })} options={[{ value: "", label: "All types" }, ...KINDS.map((k) => ({ value: k, label: KIND_LABEL[k] }))]} />
      </div>
      {noneIn && <p className="cn-note" role="status">{`No concerts listed in ${countryName(noneIn)} yet. Showing all countries.`}</p>}
      <div className="cn-count">
        <p aria-live="polite">{loading || error || !total ? "" : total === 1 ? "1 concert" : `${total} concerts`}</p>
        {filtered && <button type="button" className="cn-clear" onClick={clear}>Clear filters</button>}
      </div>
      {loading ? <Loading /> : error ? <Problem onRetry={retry} /> : !rows.length ? (
        <div className="cn-empty" role="status">
          <p>{filtered ? "No concerts match these filters" : "The first edition is on its way."}</p>
          {filtered && <button type="button" className="cn-btn" onClick={clear}>Clear filters</button>}
        </div>
      ) : (
        <>
          {groups.map((g) => {
            const d = fromISO(g.day);
            return (
              <section key={g.day} className="cn-date">
                <h2 className="cn-tile">
                  <span className="cn-sr" data-no-translate="">{fmt(d, locale, { weekday: "long", day: "numeric", month: "long", year: "numeric" })}</span>
                  <span aria-hidden="true" data-no-translate="">
                    <small>{fmt(d, locale, { weekday: "short" })}</small>
                    <b>{d.getDate()}</b>
                    <small>{fmt(d, locale, { month: "short" })}</small>
                  </span>
                </h2>
                <ul className="cn-events">
                  {g.items.map((e) => {
                    const url = safeUrl(e.url);
                    const time = /^\d{1,2}:\d{2}/.test(e.local_time || "") ? e.local_time.slice(0, 5) : "";
                    const where = [e.city, countryName(e.country_code)].filter(Boolean).join(", ");
                    return (
                      <li key={e.id} className="cn-event">
                        <p className="cn-kicker"><span>{KIND_LABEL[e.kind] || KIND_LABEL.other}</span>{time && <span data-no-translate="">{time}</span>}</p>
                        <h3 className="cn-headline" data-no-translate="">{e.title}</h3>
                        {e.venue && <p className="cn-venue" data-no-translate="">{e.venue}</p>}
                        {where && <p className="cn-where" data-no-translate="">{where}</p>}
                        {url && <a className="cn-link" href={url} target="_blank" rel="noopener noreferrer"><span>Details and tickets</span><Out /></a>}
                      </li>
                    );
                  })}
                </ul>
              </section>
            );
          })}
          {hasMore && <button type="button" className="cn-more" onClick={loadMore} disabled={more}>{more ? "Loading…" : "Load more"}</button>}
          <p className="cn-credits">
            <span>Concert data:</span>
            {Object.keys(SOURCES).filter((id) => rows.some((e) => e.source === id)).map((id) => (
              <a key={id} href={SOURCES[id].url} target="_blank" rel="noopener noreferrer" data-no-translate="">{SOURCES[id].name}</a>
            ))}
          </p>
        </>
      )}
    </>
  );
}

/**
 * `topBar` and `bottomBar` come from App, so the page wears the same chrome as
 * the rest of the app for whichever account is reading. `myCountry` is the
 * reader's ISO country code, when their profile has one. Until the daily job has
 * written anything, an admin sees a labelled sample edition; nobody else does.
 */
export default function ClassicalNews({ topBar, bottomBar, myCountry = "", isAdmin = false }) {
  const code = currentLanguage() !== "en" ? currentLanguage() : readLang();
  const lang = LOCALES[code] ? code : "en";
  const locale = LOCALES[lang];
  const [tab, setTab] = useState(() => { try { return sessionStorage.getItem(TAB_KEY) === "concerts" ? "concerts" : "news"; } catch { return "news"; } });
  const [edition, setEdition] = useState(null);
  const [sample, setSample] = useState(undefined);   // admins only: undefined until checked
  const ready = !isAdmin || sample !== undefined;
  const api = (isAdmin && sample) || LIVE;

  useEffect(() => { try { sessionStorage.setItem(TAB_KEY, tab); } catch { /* private mode */ } }, [tab]);
  useEffect(() => { window.scrollTo(0, 0); }, []);
  useEffect(() => {
    if (!isAdmin) return undefined;
    let live = true;
    loadSample().catch(() => null).then((s) => { if (live) setSample(s); });
    return () => { live = false; };
  }, [isAdmin]);
  useEffect(() => {
    if (!ready) return undefined;
    let live = true;
    api.fetchEdition().then((e) => { if (live) setEdition(e); }).catch(() => {});
    return () => { live = false; };
  }, [ready, api]);

  const updated = updatedLine(edition, locale);

  return (
    <div className="artium-aw cc-disc cn artium-has-tabs">
      {topBar}
      <main className="cn-in">
        <header className="cn-mast">
          <p className="cn-date-line" data-no-translate="">{fmt(new Date(), locale, { weekday: "long", day: "numeric", month: "long", year: "numeric" })}</p>
          <h1>News | Classical Music Events</h1>
          {updated && <p className="cn-updated">{updated}</p>}
          {api !== LIVE && <p className="cn-sample" data-no-translate="">Sample edition, visible only to your admin account</p>}
        </header>

        <div className="cn-seg" role="group" aria-label="News or concerts">
          <button type="button" className={tab === "news" ? "is-on" : ""} aria-pressed={tab === "news"} onClick={() => setTab("news")}>News</button>
          <button type="button" className={tab === "concerts" ? "is-on" : ""} aria-pressed={tab === "concerts"} onClick={() => setTab("concerts")}>Concerts</button>
        </div>

        {!ready ? <Loading /> : tab === "news"
          ? <News key={api === LIVE ? "live" : "sample"} api={api} lang={lang} locale={locale} />
          : <Concerts key={api === LIVE ? "live" : "sample"} api={api} lang={lang} locale={locale} myCountry={myCountry} />}

        {tab === "news" && (
          <footer className="cn-foot">
            <p>Headlines and summaries are written by Artium with the help of AI from the publications named. Read the original for the full story.</p>
          </footer>
        )}
      </main>
      {bottomBar}
    </div>
  );
}
