// News feeds for daily-classical: the list, the download and an RSS/Atom
// parser. Only the feed itself is read; article pages are never requested.
// No Deno or npm imports, so it also runs under Node for checks.

// `domains`: a story's link must be on one of them (or a subdomain).
export type FeedSource = { id: string; name: string; lang: string; url: string; domains: string[]; keep?: RegExp };

// The New York Times feed covers every genre: a first coarse filter so pop
// stories don't fill its share. The editor still decides.
const CLASSICAL_HINT =
  /classical|opera|orchestra|symphon|philharmon|conductor|composer|pianist|violin|cellist|soprano|tenor|baritone|mezzo|concerto|quartet|carnegie hall|lincoln center|met opera|choir|choral|recital|maestro|bach|mozart|beethoven/i;

// The Violin Channel, The Guardian and Gramophone refuse automated readers:
// deliberately absent.
export const FEEDS: FeedSource[] = [
  { id: "operawire", name: "OperaWire", lang: "en", url: "https://operawire.com/feed/", domains: ["operawire.com"] },
  { id: "pizzicato", name: "Pizzicato", lang: "en", url: "https://www.pizzicato.lu/feed/", domains: ["pizzicato.lu"] },
  { id: "earlymusicamerica", name: "Early Music America", lang: "en", url: "https://www.earlymusicamerica.org/feed/", domains: ["earlymusicamerica.org"] },
  { id: "van", name: "VAN Magazine", lang: "en", url: "https://van-magazine.com/feed/", domains: ["van-magazine.com"] },
  { id: "nyt", name: "The New York Times", lang: "en", url: "https://rss.nytimes.com/services/xml/rss/nyt/Music.xml", domains: ["nytimes.com"], keep: CLASSICAL_HINT },
  { id: "resmusica", name: "ResMusica", lang: "fr", url: "https://www.resmusica.com/feed/", domains: ["resmusica.com"] },
  { id: "diapason", name: "Diapason", lang: "fr", url: "https://www.diapasonmag.fr/feed", domains: ["diapasonmag.fr"] },
  { id: "forumopera", name: "Forum Opéra", lang: "fr", url: "https://www.forumopera.com/feed/", domains: ["forumopera.com"] },
  { id: "nmz", name: "neue musikzeitung", lang: "de", url: "https://www.nmz.de/rss.xml", domains: ["nmz.de"] },
  { id: "concerti", name: "concerti", lang: "de", url: "https://www.concerti.de/feed/", domains: ["concerti.de"] },
  { id: "scherzo", name: "Scherzo", lang: "es", url: "https://scherzo.es/feed/", domains: ["scherzo.es"] },
  { id: "platea", name: "Platea Magazine", lang: "es", url: "https://www.plateamagazine.com/?format=feed&type=rss", domains: ["plateamagazine.com"] },
];

export type FeedItem = {
  source_id: string;
  source_name: string;
  source_lang: string;
  url: string;
  title: string;
  description: string;
  published_at: string;
};

const NAMED: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", hellip: "…",
  ndash: "–", mdash: "—", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”",
  sbquo: "‚", bdquo: "„", laquo: "«", raquo: "»", szlig: "ß", oelig: "œ",
  OElig: "Œ", aelig: "æ", oslash: "ø", Oslash: "Ø", euro: "€", iexcl: "¡",
  iquest: "¿", deg: "°", middot: "·", shy: "",
};
const ACCENTS: Record<string, string> = {
  acute: "\u0301", grave: "\u0300", circ: "\u0302", uml: "\u0308",
  tilde: "\u0303", cedil: "\u0327", ring: "\u030a", caron: "\u030c",
};

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (all, e: string) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return n > 0 && n <= 0x10ffff && (n < 0xd800 || n > 0xdfff) ? String.fromCodePoint(n) : "";
    }
    if (e in NAMED) return NAMED[e];
    const m = e.match(/^([a-zA-Z])(acute|grave|circ|uml|tilde|cedil|ring|caron)$/);
    return m ? (m[1] + ACCENTS[m[2]]).normalize("NFC") : all;
  });
}

// Feed and agenda text is hostile input. Every raw value is cut to RAW_MAX
// before any pattern runs, and the patterns can't backtrack across a tag.
const RAW_MAX = 10_000;

// <script> and <style> with their content; an unclosed one takes the rest.
function dropBlocks(s: string): string {
  const open = /<(script|style)(?=[\s/>])/gi;
  let out = "";
  let from = 0;
  for (let m = open.exec(s); m; m = open.exec(s)) {
    const close = new RegExp(`</${m[1]}\\s*>`, "gi");
    close.lastIndex = open.lastIndex;
    const end = close.exec(s) ? close.lastIndex : s.length;
    out += s.slice(from, m.index) + " ";
    from = open.lastIndex = end;
  }
  return out + s.slice(from);
}
const stripTags = (s: string) => dropBlocks(s).replace(/<\/?[a-zA-Z!][^<>]*>/g, " ");

// Lone surrogates, which Postgres refuses (with the u flag a pair is one
// character and is not matched).
const wellFormed = (s: string) => s.replace(/\p{Cs}/gu, "");

// CDATA out, entities decoded, markup stripped. Twice over entities because
// some feeds escape their HTML (&lt;p&gt;) and then entities inside it.
export function plainText(raw: string): string {
  let cut = raw.slice(0, RAW_MAX);
  // Don't leave half a tag behind the cut.
  if (raw.length > RAW_MAX && cut.lastIndexOf("<") > cut.lastIndexOf(">")) cut = cut.slice(0, cut.lastIndexOf("<"));
  const unwrapped = cut.replace(/<!\[CDATA\[|\]\]>/g, "");
  return wellFormed(decodeEntities(stripTags(decodeEntities(stripTags(unwrapped)))))
    // Control characters become a space; invisible format characters (soft
    // hyphen, zero width, bidi overrides, tags) just go, so words stay whole.
    .replace(/\p{Cc}+/gu, " ")
    .replace(/\p{Cf}+/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function truncate(s: string, max: number): string {
  if (s.length <= max) return wellFormed(s);
  // Never cut a surrogate pair (an emoji) in half.
  const cut = wellFormed(s.slice(0, max - 1));
  const space = cut.lastIndexOf(" ");
  return (space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:.–—-]+$/, "") + "…";
}

// https only, tracking parameters and fragment dropped (the url is the
// de-duplication key).
export function cleanUrl(raw: string, domains?: string[]): string | null {
  if (raw.length > 2000) return null;
  try {
    const u = new URL(raw.trim());
    if (u.protocol === "http:") u.protocol = "https:";
    if (u.protocol !== "https:" || u.username || u.password) return null;
    if (domains && !domains.some((d) => u.hostname === d || u.hostname.endsWith(`.${d}`))) return null;
    for (const k of [...u.searchParams.keys()]) {
      if (/^(utm_|fbclid$|gclid$|mc_)/i.test(k)) u.searchParams.delete(k);
    }
    u.hash = "";
    const out = u.toString();
    return out.length <= 1000 ? out : null;
  } catch {
    return null;
  }
}

// The content of each <tag> in turn, found in one pass. `open` lets an element
// whose closing tag was cut off (a very long body) count up to the cap.
function fields(block: string, tag: string, limit = 1, open = false): string[] {
  const start = new RegExp(`<${tag}(?=[\\s/>])`, "gi");
  const close = new RegExp(`</${tag}\\s*>`, "gi");
  const out: string[] = [];
  while (out.length < limit && start.exec(block)) {
    const from = block.indexOf(">", start.lastIndex) + 1;
    if (!from) break;
    if (block[from - 2] === "/") {
      start.lastIndex = from;
      continue;
    }
    close.lastIndex = from;
    const end = close.exec(block);
    if (!end && !open) break;
    out.push(block.slice(from, Math.min(end ? end.index : block.length, from + RAW_MAX)));
    if (!end) break;
    start.lastIndex = close.lastIndex;
  }
  return out;
}
const field = (block: string, tag: string, open = false) => fields(block, tag, 1, open)[0] ?? "";

function atomLink(block: string): string {
  const links = [...block.matchAll(/<link\b([^<>]*)>/gi)].map((m) => m[1]);
  const pick = links.find((a) => /rel=["']alternate["']/.test(a)) ?? links.find((a) => !/rel=/.test(a));
  return decodeEntities(pick?.match(/href=["']([^"']+)["']/)?.[1] ?? "");
}

// A long item keeps its start and its end: title, link and date can come after
// the whole article body.
const ITEM_HEAD = 16_000;
const ITEM_TAIL = 4_000;

// <item> / <entry> elements, found with indexOf: one pass over the document.
function itemBlocks(xml: string, max = 100): string[] {
  const start = /<(item|entry)(?=[\s>])/g;
  const out: string[] = [];
  for (let m = start.exec(xml); m && out.length < max; m = start.exec(xml)) {
    const close = `</${m[1]}>`;
    const at = xml.indexOf(close, start.lastIndex);
    if (at < 0) break;
    const end = at + close.length;
    out.push(
      end - m.index <= ITEM_HEAD + ITEM_TAIL
        ? xml.slice(m.index, end)
        : `${xml.slice(m.index, m.index + ITEM_HEAD)}\n${xml.slice(end - ITEM_TAIL, end)}`,
    );
    start.lastIndex = end;
  }
  return out;
}

function excerpt(block: string): string {
  const clean = (tag: string) =>
    plainText(field(block, tag, true))
      .replace(/\s*(The post .{0,300} (appeared first on|first appeared on) .*|L’article .{0,300} est apparu en premier sur .*|Der Beitrag .{0,300} erschien zuerst auf .*|La entrada .{0,300} se publicó primero en .*)$/i, "")
      .replace(/\s*\[(…|\.\.\.)\]\s*$/, "…");
  // Some feeds put only a picture in the description: then the start of the
  // text the feed itself carries.
  let best = clean("description") || clean("summary");
  if (best.length < 60) best = clean("content:encoded") || clean("content") || best;
  // "Read more" tails, sometimes followed by the headline again.
  const title = plainText(field(block, "title"));
  if (title) best = best.split(`${title} Lire la suite`)[0];
  best = best.replace(/\s*(Lire la suite|Leer más|Weiterlesen|Read more|Continue reading)\s*[»→…]*\s*$/i, "").trim();
  return truncate(best, 500);
}

export function parseFeed(xml: string, source: FeedSource): FeedItem[] {
  const out: FeedItem[] = [];
  for (const block of itemBlocks(xml)) {
    const title = truncate(plainText(field(block, "title")), 300);
    const link = plainText(field(block, "link")) || atomLink(block);
    const url = cleanUrl(link, source.domains);
    const rawDate = plainText(field(block, "pubDate") || field(block, "published") || field(block, "dc:date") || field(block, "updated"));
    const when = Date.parse(rawDate);
    if (!title || !url || Number.isNaN(when)) continue;
    const description = excerpt(block);
    if (source.keep) {
      const categories = fields(block, "category", 30).map((c) => plainText(c.slice(0, 200))).join(" ");
      if (!source.keep.test(`${title} ${description} ${categories}`)) continue;
    }
    // Pizzicato publishes in English and German in one feed.
    const lang = source.id === "pizzicato" && / (der|die|und|das|mit|wird|für) /i.test(` ${title} ${description} `) ? "de" : source.lang;
    out.push({
      source_id: source.id,
      source_name: source.name,
      source_lang: lang,
      url,
      title,
      description,
      published_at: new Date(Math.min(when, Date.now())).toISOString(),
    });
  }
  return out;
}

// The body, read as a stream and dropped as soon as it passes `max` bytes.
export async function readCapped(res: Response, max: number): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let size = 0;
  const reader = res.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) {
      await reader.cancel();
      throw new Error("too_large");
    }
    parts.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

async function readFeed(source: FeedSource): Promise<FeedItem[]> {
  const res = await fetch(source.url, {
    headers: { "User-Agent": "ArtiumNews/1.0 (feed reader)", Accept: "application/rss+xml, application/atom+xml, application/xml, text/xml" },
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`http_${res.status}`);
  }
  const bytes = await readCapped(res, 4_000_000);
  const head = new TextDecoder().decode(bytes.slice(0, 200));
  let decoder = new TextDecoder();
  try {
    decoder = new TextDecoder(head.match(/encoding=["']([\w-]+)["']/i)?.[1] ?? "utf-8");
  } catch { /* unknown label: utf-8 */ }
  const items = parseFeed(decoder.decode(bytes), source);
  // NYT can legitimately filter down to nothing.
  if (!items.length && !source.keep) throw new Error("no_items");
  return items;
}

export function errorCode(e: unknown): string {
  const err = e as { name?: string; message?: string; status?: number };
  if (err?.name === "TimeoutError" || err?.name === "AbortError" || err?.name === "APIUserAbortError") return "timeout";
  if (typeof err?.status === "number") return `api_${err.status}`;
  const m = err?.message ?? "";
  return /^[a-z0-9_]{2,40}$/.test(m) ? m : "failed";
}

// Every feed in parallel; one failing never stops the others.
export async function fetchFeeds(sources: FeedSource[] = FEEDS) {
  const results = await Promise.allSettled(sources.map(readFeed));
  const items: FeedItem[] = [];
  const report: Record<string, { fetched: number; error?: string }> = {};
  results.forEach((r, i) => {
    if (r.status === "fulfilled") {
      items.push(...r.value);
      report[sources[i].id] = { fetched: r.value.length };
    } else {
      report[sources[i].id] = { fetched: 0, error: errorCode(r.reason) };
    }
  });
  return { items, report };
}

// Last 72 hours, not already known, one per url, at most `perSource` each.
export function freshItems(items: FeedItem[], known: Set<string>, perSource = 8, hours = 72): FeedItem[] {
  const since = Date.now() - hours * 3_600_000;
  const count: Record<string, number> = {};
  const urls = new Set<string>();
  return [...items]
    .sort((a, b) => b.published_at.localeCompare(a.published_at))
    .filter((it) => {
      if (Date.parse(it.published_at) < since || known.has(it.url) || urls.has(it.url)) return false;
      if ((count[it.source_id] ?? 0) >= perSource) return false;
      count[it.source_id] = (count[it.source_id] ?? 0) + 1;
      urls.add(it.url);
      return true;
    });
}
