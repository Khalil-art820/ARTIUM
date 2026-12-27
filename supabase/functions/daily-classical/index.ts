// The daily "News | Classical Music Events" job: news from trusted feeds, edited
// by Claude, and classical events from official event data.
//
// Called by pg_cron (migration 20261227000000) at 04:30 UTC, again at 09:30 UTC
// with {"retry":true} (does nothing when the morning run was fine), and by the
// admin's "Refresh now" button with {"action":"run"}, at most once an hour.
// Two ways in, deploy with:
//   supabase functions deploy daily-classical --no-verify-jwt
//   1. x-cron-secret, checked through check_release_secret();
//   2. a signed-in admin (getUser(), then profiles.is_admin).
// Secrets: ANTHROPIC_API_KEY; optional TICKETMASTER_API_KEY, NEWS_MODEL.
//
// The answer is immediate ({ ok, started }); the work continues in the
// background and is recorded in classical_runs (status is null while running).
// Re-running is safe: news is unique on url, events on (source, source id).

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import Anthropic from "npm:@anthropic-ai/sdk@1.25.0";
import { errorCode, fetchFeeds, freshItems, type FeedItem } from "../_shared/classicalFeeds.ts";
import { type Candidate, dedupeAndCap, type EventRow, fetchEvents, sameShowKey } from "../_shared/classicalEvents.ts";
import { batches, confirmClassical, type Editor, selectStories, writeStories } from "../_shared/classicalEditor.ts";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

const DEFAULT_MODEL = "claude-opus-5-6";
// An edge function's wall clock is about 150 s (400 s on paid plans).
const BUDGET_MS = 140_000;
const STALE_MS = 10 * 60_000;
const COOLDOWN_MS = 60 * 60_000;
const NEWS_KEEP_DAYS = 120;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret, x-supabase-api-version",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}

async function authorize(req: Request): Promise<"cron" | "admin" | "forbidden" | "error"> {
  const secret = req.headers.get("x-cron-secret");
  if (secret) {
    const { data: ok, error } = await db.rpc("check_release_secret", { p: secret });
    if (error) return "error";
    return ok === true ? "cron" : "forbidden";
  }
  const authHeader = req.headers.get("Authorization");
  if (!authHeader) return "forbidden";
  const anonClient = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
    global: { headers: { Authorization: authHeader } },
  });
  const { data: { user }, error: userError } = await anonClient.auth.getUser();
  if (userError || !user) return "forbidden";
  const { data: caller, error: callerError } = await db.from("profiles").select("is_admin").eq("id", user.id).maybeSingle();
  if (callerError) return "error";
  return caller?.is_admin === true ? "admin" : "forbidden";
}

function check<T>(res: { data: T; error: unknown }): T {
  if (res.error) throw new Error("db_error");
  return res.data;
}

const chunks = <T>(list: T[], n: number) => batches(list, n);

// Keys the editor has already judged, so they are not paid for twice.
async function seenAmong(keys: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  for (const part of chunks(keys, 50)) {
    const data = check(await db.from("classical_seen").select("key").in("key", part));
    for (const r of data ?? []) out.add(r.key);
  }
  return out;
}

async function markSeen(keys: string[]) {
  if (!keys.length) return;
  const { error } = await db.from("classical_seen")
    .upsert(keys.map((key) => ({ key })), { onConflict: "key", ignoreDuplicates: true });
  if (error) console.error("daily-classical: seen write failed");
}

async function runNews(editor: Editor | null, deadline: number) {
  const { items, report } = await fetchFeeds();
  const detail: Record<string, unknown> = { sources: report };
  let added = 0;
  let error: string | undefined;
  try {
    const recent = freshItems(items, new Set(), 100);
    const known = await seenAmong(recent.map((i) => i.url));
    for (const part of chunks(recent.map((i) => i.url), 50)) {
      const data = check(await db.from("classical_news").select("url").in("url", part));
      for (const r of data ?? []) known.add(r.url);
    }
    const candidates = freshItems(items, known);
    detail.candidates = candidates.length;
    if (!candidates.length) return { added, error, detail };
    if (!editor) throw new Error("ai_not_configured");

    const published = check(
      await db.from("classical_news").select("titles")
        .gte("published_at", new Date(Date.now() - 5 * 86_400_000).toISOString())
        .order("published_at", { ascending: false }).limit(60),
    ) ?? [];
    // Selection gets at most 60 s, so the writing keeps the rest.
    const picks = await selectStories(
      editor,
      candidates,
      published.map((r: { titles: { en: string } }) => r.titles.en),
      Math.min(deadline, Date.now() + 60_000),
    );
    detail.selected = picks.length;
    const chosen = new Set(picks.flatMap((p) => [p.item, ...p.duplicates]).map((i: FeedItem) => i.url));
    await markSeen(candidates.filter((c) => !chosen.has(c.url)).map((c) => c.url));

    // Each batch is stored as soon as it is written, so a cut-off keeps them.
    const failures: string[] = [];
    await Promise.all(batches(picks).map(async (batch) => {
      try {
        const written = await writeStories(editor, batch, deadline);
        const rows = written.map((w) => ({
          url: w.item.url,
          source_id: w.item.source_id,
          source_name: w.item.source_name,
          source_lang: w.item.source_lang,
          published_at: w.item.published_at,
          category: w.category,
          importance: w.importance,
          titles: w.titles,
          summaries: w.summaries,
        }));
        const data = check(await db.from("classical_news").upsert(rows, { onConflict: "url", ignoreDuplicates: true }).select("url"));
        added += data?.length ?? 0;
        await markSeen(written.flatMap((w) => w.duplicates.map((d) => d.url)));
      } catch (e) {
        failures.push(errorCode(e));
      }
    }));
    if (failures.length) {
      detail.failed_batches = failures;
      error = "write_failed";
    }
  } catch (e) {
    error = errorCode(e);
    console.error("daily-classical: news failed", error);
  }
  return { added, error, detail };
}

async function runEvents(editor: Editor | null, deadline: number, startedAt: string) {
  const detail: Record<string, unknown> = {};
  let upserted = 0;
  let error: string | undefined;
  // A few failing Ticketmaster countries: reported, but no second run for them.
  let minor = false;
  try {
    const { events, report } = await fetchEvents(Deno.env.get("TICKETMASTER_API_KEY") || undefined);
    detail.sources = report;
    const broken = Object.values(report).filter((r) => r.error && r.error !== "not_configured");
    if (broken.length) {
      error = "source_failed";
      minor = broken.every((r) => r.minor);
    }

    type Stored = { source: string; source_event_id: string; title: string; venue: string | null; city: string | null; hidden: boolean };
    const stored: Stored[] = [];
    for (let from = 0; from < 5000; from += 1000) {
      const data = check(
        await db.from("classical_events").select("source, source_event_id, title, venue, city, hidden")
          .order("id").range(from, from + 999),
      ) as Stored[] | null;
      stored.push(...(data ?? []));
      if ((data?.length ?? 0) < 1000) break;
    }
    const idOf = (e: { source: string; source_event_id: string }) => `${e.source}:${e.source_event_id}`;
    const have = new Set(stored.map(idOf));
    const hiddenShows = new Set(stored.filter((e) => e.hidden).map(sameShowKey));

    // Open-data text search returns non-classical events: the editor confirms
    // new ones. Ticketmaster's own classification is trusted.
    const open = events.filter((e) => e.source !== "ticketmaster");
    const rejected = await seenAmong(open.filter((e) => !have.has(idOf(e))).map((e) => `event:${idOf(e)}`));
    const wanted = dedupeAndCap(events.filter((e) => !rejected.has(`event:${idOf(e)}`)), 450);
    const unchecked = wanted.filter((e) => e.source !== "ticketmaster" && !have.has(idOf(e)));
    let accepted: Candidate[] = wanted.filter((e) => e.source === "ticketmaster" || have.has(idOf(e)));
    if (unchecked.length) {
      try {
        if (!editor) throw new Error("ai_not_configured");
        const yes = await confirmClassical(editor, unchecked, deadline);
        accepted = accepted.concat(yes);
        const ok = new Set(yes.map(idOf));
        await markSeen(unchecked.filter((e) => !ok.has(idOf(e))).map((e) => `event:${idOf(e)}`));
        detail.confirmed = `${yes.length}/${unchecked.length}`;
      } catch (e) {
        error = errorCode(e);
        minor = false;
        detail.confirm_error = error;
      }
    }

    const rows = dedupeAndCap(accepted, 400).map(({ hint: _hint, ...e }: Candidate) => ({
      ...(e as EventRow),
      last_seen_at: new Date().toISOString(),
    }));
    // `hidden` is left out so an admin's choice survives the upsert; a new date
    // of a hidden show starts hidden.
    const fresh = rows.filter((r) => !have.has(idOf(r)) && hiddenShows.has(sameShowKey(r)));
    const normal = rows.filter((r) => !fresh.includes(r));
    for (const group of [normal, fresh.map((r) => ({ ...r, hidden: true }))]) {
      for (const part of chunks(group, 100)) {
        check(await db.from("classical_events").upsert(part, { onConflict: "source,source_event_id" }));
        upserted += part.length;
      }
    }

    // What a source no longer lists (cancelled, moved) goes, but only when that
    // source answered in full. Hidden rows stay until their date passes.
    for (const [source, r] of Object.entries(report)) {
      if (r.error || !rows.some((x) => x.source === source)) continue;
      check(await db.from("classical_events").delete().eq("source", source).eq("hidden", false).lt("last_seen_at", startedAt));
    }
    check(await db.from("classical_events").delete().lt("local_date", startedAt.slice(0, 10)));
  } catch (e) {
    error = errorCode(e);
    minor = false;
    console.error("daily-classical: events failed", error);
  }
  return { upserted, error, retry: !!error && !minor, detail };
}

async function runJob(runId: string, startedAt: string, trigger: string) {
  const deadline = Date.now() + BUDGET_MS;
  const apiKey = Deno.env.get("ANTHROPIC_API_KEY");
  const editor: Editor | null = apiKey
    ? {
      client: new Anthropic({ apiKey }),
      model: Deno.env.get("NEWS_MODEL") || DEFAULT_MODEL,
      usage: { calls: 0, input_tokens: 0, output_tokens: 0 },
    }
    : null;

  const [news, events] = await Promise.all([runNews(editor, deadline), runEvents(editor, deadline, startedAt)]);

  const feedDown = Object.values(news.detail.sources as Record<string, { error?: string }>).some((s) => s.error);
  const failed = !!news.error && news.added === 0 && events.upserted === 0;
  const status = failed ? "failed" : news.error || events.error || feedDown ? "partial" : "ok";
  const { error } = await db.from("classical_runs").update({
    finished_at: new Date().toISOString(),
    status,
    news_added: news.added,
    events_upserted: events.upserted,
    detail: {
      trigger,
      // A feed being down is not worth a second run; an AI or event failure is.
      retry_needed: !!news.error || events.retry,
      news: { ...news.detail, ...(news.error ? { error: news.error } : {}) },
      events: { ...events.detail, ...(events.error ? { error: events.error } : {}) },
      ...(editor ? { model: editor.model, usage: editor.usage } : {}),
    },
  }).eq("id", runId);
  if (error) console.error("daily-classical: run not recorded");

  const before = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
  await db.from("classical_news").delete().lt("published_at", before(NEWS_KEEP_DAYS));
  await db.from("classical_seen").delete().lt("seen_at", before(90));
  await db.from("classical_runs").delete().lt("started_at", before(NEWS_KEEP_DAYS));
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  try {
    const who = await authorize(req);
    if (who === "error") return json({ error: "server_error" }, 500);
    if (who === "forbidden") return json({ error: "forbidden" }, 403);

    let body: { action?: string; retry?: boolean } = {};
    try {
      body = (await req.json()) ?? {};
    } catch { /* empty body: cron */ }
    if (who === "admin" && body.action !== "run") return json({ error: "forbidden" }, 403);
    const trigger = who === "admin" ? "manual" : body.retry ? "retry" : "cron";

    // A run that was cut off never closed itself. Its trigger is kept, so a
    // cut-off manual run still counts for the cooldown.
    const stale = check(
      await db.from("classical_runs").select("id, detail")
        .is("finished_at", null).lt("started_at", new Date(Date.now() - STALE_MS).toISOString()),
    ) ?? [];
    for (const r of stale as { id: string; detail: Record<string, unknown> | null }[]) {
      check(
        await db.from("classical_runs")
          .update({ finished_at: new Date().toISOString(), status: "failed", detail: { ...r.detail, error: "interrupted", retry_needed: true } })
          .eq("id", r.id).is("finished_at", null),
      );
    }

    if (trigger === "retry") {
      const today = check(
        await db.from("classical_runs").select("status, detail").gte("started_at", new Date().toISOString().slice(0, 10)),
      ) ?? [];
      if (today.some((r: { status: string; detail: { retry_needed?: boolean } }) => r.status === "ok" || (r.status === "partial" && r.detail?.retry_needed === false))) {
        return json({ ok: true, started: false });
      }
    }
    if (trigger === "manual") {
      const recent = check(
        await db.from("classical_runs").select("id").eq("detail->>trigger", "manual")
          .gte("started_at", new Date(Date.now() - COOLDOWN_MS).toISOString()).limit(1),
      );
      // 200 so that functions.invoke hands the code to the page in `data`.
      if (recent?.length) return json({ error: "cooldown" });
    }

    // One run at a time: a unique index allows a single unfinished row.
    const startedAt = new Date().toISOString();
    const { data: run, error: runError } = await db.from("classical_runs")
      .insert({ started_at: startedAt, detail: { trigger } }).select("id").single();
    if (runError) {
      if (runError.code === "23505") return json({ error: "already_running" });
      return json({ error: "server_error" }, 500);
    }

    const work = runJob(run.id, startedAt, trigger).catch(async (e) => {
      console.error("daily-classical: run crashed", errorCode(e));
      await db.from("classical_runs")
        .update({ finished_at: new Date().toISOString(), status: "failed", detail: { trigger, error: errorCode(e), retry_needed: true } })
        .eq("id", run.id).is("finished_at", null);
    });
    // deno-lint-ignore no-explicit-any
    const runtime = (globalThis as any).EdgeRuntime;
    if (runtime?.waitUntil) runtime.waitUntil(work);
    else await work;
    return json({ ok: true, started: true });
  } catch (e) {
    console.error("daily-classical failed", errorCode(e));
    return json({ error: "server_error" }, 500);
  }
});
