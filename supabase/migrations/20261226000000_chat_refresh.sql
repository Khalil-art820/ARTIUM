-- Chat refresh: windowed history and instant delivery.
--
-- 1. dm_recent: one call that lists every conversation of the signed-in member
--    with only the last N messages of each (older ones are fetched by the app
--    when someone taps "Load earlier messages"). Unread messages are kept in
--    the window (up to 500), so unread dots stay right.
-- 2. direct_messages joins the supabase_realtime publication, so new and
--    changed messages are pushed to the two people concerned. Row level
--    security still decides who receives what.
-- 3. dm_realtime_enabled: lets the app check that (2) is really in place; if
--    not, it keeps asking every 4 seconds as before.
--
-- Safe to run more than once. Run by hand in the Supabase SQL editor, after
-- 20261104000000_dm_instagram.sql. Until it has run, the app works as before.

create index if not exists direct_messages_recipient_thread_idx
  on public.direct_messages (recipient_id, sender_id, created_at);

-- security invoker: the caller's own read policy applies. jsonb, so the
-- answer is not cut off by the API's row limit.
create or replace function public.dm_recent(p_limit integer default 50)
returns jsonb
language sql
stable
security invoker
set search_path = public
as $$
  with mine as (
    select m as msg,
           case when m.sender_id = auth.uid() then m.recipient_id else m.sender_id end as peer
      from public.direct_messages m
     where m.sender_id = auth.uid() or m.recipient_id = auth.uid()
  ),
  ranked as (
    select msg, peer,
           row_number() over (partition by peer order by (msg).created_at desc, (msg).id desc) as rn
      from mine
     where (msg).deleted_at is null
  ),
  stats as (
    select peer,
           count(*) as total,
           bool_or((msg).sender_id = auth.uid()) as replied,
           max(rn) filter (where (msg).recipient_id = auth.uid() and (msg).read_at is null) as unread_rn
      from ranked
     group by peer
  ),
  kept as (
    select r.msg, r.peer
      from ranked r
      join stats s on s.peer = r.peer
     where r.rn <= least(500, greatest(least(greatest(coalesce(p_limit, 50), 1), 200), coalesce(s.unread_rn, 0)))
  ),
  windows as (
    select peer, count(*) as shown, min((msg).created_at) as oldest
      from kept
     group by peer
  ),
  peers as (
    -- Every person there is a row with, unsent messages included.
    select p.peer,
           coalesce(s.total, 0) > coalesce(w.shown, 0) as has_more,
           w.oldest,
           coalesce(s.replied, false) as replied
      from (select distinct peer from mine) p
      left join stats s on s.peer = p.peer
      left join windows w on w.peer = p.peer
  )
  select jsonb_build_object(
    'cursor', (select max((msg).updated_at) from mine),
    'peers', coalesce((select jsonb_agg(to_jsonb(peers)) from peers), '[]'::jsonb),
    'messages', coalesce((select jsonb_agg(to_jsonb(msg) order by (msg).created_at, (msg).id) from kept), '[]'::jsonb)
  );
$$;

revoke all on function public.dm_recent(integer) from public, anon;
grant execute on function public.dm_recent(integer) to authenticated;

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (select 1 from pg_publication_tables
                      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'direct_messages') then
    alter publication supabase_realtime add table public.direct_messages;
  end if;
end;
$$;

create or replace function public.dm_realtime_enabled()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (select 1 from pg_publication_tables
                  where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'direct_messages');
$$;

revoke all on function public.dm_realtime_enabled() from public, anon;
grant execute on function public.dm_realtime_enabled() to authenticated;

notify pgrst, 'reload schema';

-- Verification (run after the above; every row should say true):
-- select 'messages_are_pushed' as check_name, public.dm_realtime_enabled() as ok
-- union all select 'recent_history_function', to_regprocedure('public.dm_recent(integer)') is not null
-- union all select 'signed_out_cannot_call',
--   not has_function_privilege('anon', 'public.dm_recent(integer)', 'execute')
--   and not has_function_privilege('anon', 'public.dm_realtime_enabled()', 'execute')
-- union all select 'row_security_on', (select relrowsecurity from pg_class where oid = 'public.direct_messages'::regclass)
-- union all select 'thread_index', to_regclass('public.direct_messages_recipient_thread_idx') is not null;
