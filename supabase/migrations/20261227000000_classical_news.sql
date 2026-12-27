-- "News | Classical Music Events": what the daily-classical edge function writes
-- and the page reads.
--
--   1. classical_news: edited stories (headline and summary in 8 languages,
--      link to the source). Kept 120 days.
--   2. classical_events: upcoming concerts and operas. Past ones are deleted.
--   3. classical_runs: one row per run, for the admin screen. status and
--      finished_at are null while a run is in progress.
--   4. classical_seen: feed links and event ids the editor already judged
--      (service role only).
--   5. classical_set_hidden(): an admin hides or shows one story or event.
--   6. pg_cron: 04:30 UTC every day, and 09:30 UTC again if that run failed.
--
-- Signed-in members read what isn't hidden; admins read everything; nobody
-- writes through the API; anon gets nothing.
--
-- Run this in the Supabase SQL editor (pg_cron, pg_net and the Vault secret come
-- from 20261130000000), then deploy:
--   supabase functions deploy daily-classical --no-verify-jwt
-- RE-RUNNABLE.

create table if not exists public.classical_news (
  id uuid primary key default gen_random_uuid(),
  url text not null unique check (url like 'https://%' and length(url) <= 1000),
  source_id text not null check (length(source_id) <= 40),
  source_name text not null check (length(source_name) <= 80),
  source_lang text not null check (length(source_lang) <= 10),
  published_at timestamptz not null,
  category text not null check (category in ('stage', 'competitions', 'people', 'recordings', 'education', 'industry')),
  importance int not null default 1 check (importance between 1 and 5),
  titles jsonb not null check (titles ?& array['en','de','fr','es','it','nl','pl','pt-BR'] and length(titles::text) <= 4000),
  summaries jsonb not null check (summaries ?& array['en','de','fr','es','it','nl','pl','pt-BR'] and length(summaries::text) <= 8000),
  hidden boolean not null default false,
  created_at timestamptz not null default now()
);
create index if not exists classical_news_published_idx on public.classical_news (published_at desc);

create table if not exists public.classical_events (
  id uuid primary key default gen_random_uuid(),
  source text not null check (length(source) <= 40),
  source_event_id text not null check (length(source_event_id) <= 100),
  title text not null check (length(title) <= 300),
  kind text not null check (kind in ('concert', 'opera', 'festival', 'other')),
  starts_at timestamptz,
  local_date date not null,
  local_time time,
  venue text check (length(venue) <= 300),
  city text check (length(city) <= 150),
  country_code text not null check (country_code ~ '^[A-Z]{2}$'),
  url text not null check (url like 'https://%' and length(url) <= 1000),
  hidden boolean not null default false,
  last_seen_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  unique (source, source_event_id)
);
create index if not exists classical_events_date_idx on public.classical_events (local_date, local_time);
create index if not exists classical_events_country_idx on public.classical_events (country_code, local_date);

create table if not exists public.classical_runs (
  id uuid primary key default gen_random_uuid(),
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  status text check (status in ('ok', 'partial', 'failed')),
  news_added int not null default 0,
  events_upserted int not null default 0,
  detail jsonb not null default '{}'::jsonb
);
create index if not exists classical_runs_started_idx on public.classical_runs (started_at desc);
-- Only one unfinished run at a time.
create unique index if not exists classical_runs_one_running
  on public.classical_runs ((finished_at is null)) where finished_at is null;

create table if not exists public.classical_seen (
  key text primary key check (length(key) <= 1000),
  seen_at timestamptz not null default now()
);

alter table public.classical_news enable row level security;
alter table public.classical_events enable row level security;
alter table public.classical_runs enable row level security;
alter table public.classical_seen enable row level security;

revoke all on public.classical_news from anon, authenticated;
revoke all on public.classical_events from anon, authenticated;
revoke all on public.classical_runs from anon, authenticated;
revoke all on public.classical_seen from anon, authenticated;
grant select on public.classical_news, public.classical_events, public.classical_runs to authenticated;
grant all on public.classical_news, public.classical_events, public.classical_runs, public.classical_seen to service_role;

drop policy if exists "classical news read" on public.classical_news;
create policy "classical news read" on public.classical_news
  for select to authenticated using (not hidden or (select public.is_admin()));

drop policy if exists "classical events read" on public.classical_events;
create policy "classical events read" on public.classical_events
  for select to authenticated using (not hidden or (select public.is_admin()));

drop policy if exists "classical runs admin read" on public.classical_runs;
create policy "classical runs admin read" on public.classical_runs
  for select to authenticated using ((select public.is_admin()));

-- Returns false when there is no such row.
create or replace function public.classical_set_hidden(p_kind text, p_id uuid, p_hidden boolean)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if not public.is_admin() then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if p_kind = 'news' then
    update public.classical_news set hidden = p_hidden where id = p_id;
  elsif p_kind = 'event' then
    update public.classical_events set hidden = p_hidden where id = p_id;
  else
    raise exception 'invalid_kind' using errcode = '22023';
  end if;
  return found;
end;
$$;

revoke all on function public.classical_set_hidden(text, uuid, boolean) from public, anon;
grant execute on function public.classical_set_hidden(text, uuid, boolean) to authenticated;

do $sched$
declare
  j record;
begin
  for j in
    select * from (values
      ('daily-classical', '30 4 * * *', '{}'),
      ('daily-classical-retry', '30 9 * * *', '{"retry":true}')
    ) as t(name, schedule, body)
  loop
    if exists (select 1 from cron.job where jobname = j.name) then
      perform cron.unschedule(j.name);
    end if;
    perform cron.schedule(j.name, j.schedule, format($job$
    select net.http_post(
      url := 'https://scvqmntiquczlvfqtvmg.supabase.co/functions/v1/daily-classical',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'release_transfers_secret')
      ),
      body := %L::jsonb,
      timeout_milliseconds := 30000
    );
    $job$, j.body));
  end loop;
end
$sched$;

-- ---------------------------------------------------------------------
-- Verification. Should return one row:
--   tables = 4, tables_with_rls = 4, read_policies = 3, write_policies = 0,
--   anon_any_privilege = false, authenticated_can_write = false,
--   seen_closed = true, one_running_index = true,
--   rpc_anon = false, rpc_authenticated = true, rpc_pinned = true,
--   jobs = '30 4 * * *, 30 9 * * *', secret_exists = true
-- ---------------------------------------------------------------------
with t(name) as (
  values ('public.classical_news'), ('public.classical_events'), ('public.classical_runs'), ('public.classical_seen')
)
select
  (select count(*) from t where to_regclass(name) is not null) as tables,
  (select count(*) from t join pg_class c on c.oid = to_regclass(t.name) where c.relrowsecurity) as tables_with_rls,
  (select count(*) from pg_policies
    where schemaname = 'public' and tablename like 'classical\_%' and cmd = 'SELECT') as read_policies,
  (select count(*) from pg_policies
    where schemaname = 'public' and tablename like 'classical\_%' and cmd <> 'SELECT') as write_policies,
  exists (select 1 from t where has_table_privilege('anon', name, 'select,insert,update,delete,truncate')
                             or has_any_column_privilege('anon', name, 'select,insert,update')) as anon_any_privilege,
  exists (select 1 from t where has_table_privilege('authenticated', name, 'insert,update,delete,truncate')
                             or has_any_column_privilege('authenticated', name, 'insert,update')) as authenticated_can_write,
  not has_table_privilege('authenticated', 'public.classical_seen', 'select') as seen_closed,
  to_regclass('public.classical_runs_one_running') is not null as one_running_index,
  has_function_privilege('anon', 'public.classical_set_hidden(text, uuid, boolean)', 'execute') as rpc_anon,
  has_function_privilege('authenticated', 'public.classical_set_hidden(text, uuid, boolean)', 'execute') as rpc_authenticated,
  exists (select 1 from pg_proc where oid = 'public.classical_set_hidden(text, uuid, boolean)'::regprocedure
            and prosecdef and proconfig @> array['search_path=public, pg_temp']) as rpc_pinned,
  (select string_agg(schedule, ', ' order by schedule) from cron.job
    where jobname in ('daily-classical', 'daily-classical-retry')) as jobs,
  exists (select 1 from vault.secrets where name = 'release_transfers_secret') as secret_exists;
