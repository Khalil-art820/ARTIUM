-- Security batch 3 (audit 2026-12-21: M3, M5 residual, M11 residual, M12, M13, L6).
-- Idempotent: safe to run twice. Run order: after 20261221300000_security_batch2.sql.
--
-- Edge functions to deploy with this (see the report): release-transfers
-- (--no-verify-jwt), report-no-show, send-conservatory-code (--no-verify-jwt),
-- verify-conservatory-code (--no-verify-jwt). Deploy the functions AFTER running this file:
-- they call the SQL functions below.
--
-- 1. M3  A learner's suggested new time on a PAID lesson lapses at the ORIGINAL start.
-- 2. M11 At most 20 NEW people per rolling 24 h for a non-admin sender (direct messages).
-- 3. M12 Atomic attempt counting + per-address hourly cap for school-email codes.
-- 4. M13 Send log: per-connection and global hourly caps for school-email codes.
-- 5. L6  Visitors (anon) can no longer run security definer functions the app does not
--        need before login.

-- =====================================================================
-- 1. lapse_stale_counter_proposals()
--
-- Called by release-transfers at the start of every run (cron: every minute). For each
-- lesson that is PAID, 'student_proposed' (a learner's suggestion nobody agreed to), whose
-- details.changed_from is a readable ORIGINAL date + time that is now in the past, and
-- whose time before the suggestion was a confirmed one (changed_from_status 'confirmed',
-- or absent on legacy rows): put the booking back at its original time, the same end state
-- as withdraw_counter_proposal: status 'confirmed', date / time restored, proposed_by from
-- changed_from_proposed_by (default 'teacher'), changed_from* and changed_at removed.
-- Skipped (left to the existing 'proposal_stale' admin hold in release-transfers): rows
-- with no valid original, and rows whose "before" was a teacher's own pending move
-- (changed_from_status 'teacher_proposed': that original was never agreed either).
--
-- Service role only (the guards act only for the JWT role 'authenticated', so none of them
-- fires for this update; execute is revoked from everybody else). The row is locked
-- (skip locked: a concurrent teacher answer wins and the run simply moves on) and the
-- status is re-checked in the UPDATE. Payout date: sync_release_at only raises
-- payments.release_at and, since 20261221100000, only when a lesson ends up confirmed;
-- restoring the original gives greatest(release_at, original start + 48 h 10 min), and
-- release_at was never raised by the pending suggestion, so the payout is due at original
-- start + 48 h 10 as before. Returns the restored lessons so the caller can message both
-- people. At most 50 per call: the scan itself only picks rows whose original is readable
-- and already past, so nothing else is locked.
-- =====================================================================
-- Safe parse of an "original" (date text + time text) to its start instant; null when
-- unreadable (including impossible dates like 2026-02-30). Used by the lapse scan and
-- the owner's read-only query so a bad row can never raise.
create or replace function public.safe_paris_start(p_date text, p_time text)
returns timestamptz
language plpgsql
stable
set search_path = public, pg_temp
as $$
begin
  if coalesce(p_date, '') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
     or coalesce(p_time, '') !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' then
    return null;
  end if;
  return (p_date::date + p_time::time) at time zone 'Europe/Paris';
exception when others then
  return null;
end;
$$;

revoke all on function public.safe_paris_start(text, text) from public, anon, authenticated;
grant execute on function public.safe_paris_start(text, text) to service_role;

create or replace function public.lapse_stale_counter_proposals()
returns table (session_id uuid, teacher_id uuid, learner_id uuid, session_date date, session_time text)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
#variable_conflict use_column
declare
  r record;
  v_from jsonb;
  v_date date;
  v_time text;
  v_start timestamptz;
  v_by text;
  v_details jsonb;
  v_done int := 0;
begin
  for r in
    select s.*
      from public.lesson_sessions s
     where s.status = 'student_proposed'
       and s.paid
       and jsonb_typeof(s.details->'changed_from') = 'object'
       and coalesce(s.details->>'changed_from_status', 'confirmed') = 'confirmed'
       and public.safe_paris_start(s.details->'changed_from'->>'date', s.details->'changed_from'->>'time') <= now()
     order by s.session_date
     limit 50
     for update skip locked
  loop
    exit when v_done >= 50;
    v_from := r.details->'changed_from';
    if coalesce(v_from->>'date', '') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
       or coalesce(v_from->>'time', '') !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' then
      continue;
    end if;
    begin
      v_date := (v_from->>'date')::date;
      v_time := v_from->>'time';
      v_start := (v_date + v_time::time) at time zone 'Europe/Paris';
    exception when others then
      continue;
    end;
    if v_start > now() then
      continue;
    end if;

    v_by := r.details->>'changed_from_proposed_by';
    if v_by is null or v_by not in ('teacher', 'learner') then
      v_by := 'teacher';
    end if;
    v_details := coalesce(r.details, '{}'::jsonb)
      - 'changed_from' - 'changed_from_status' - 'changed_from_proposed_by'
      - 'changed_from_payment_due_at' - 'changed_at';

    update public.lesson_sessions u
       set session_date = v_date,
           session_time = v_time,
           status = 'confirmed',
           proposed_by = v_by,
           details = v_details,
           updated_at = now()
     where u.id = r.id and u.status = 'student_proposed' and u.paid;
    if found then
      v_done := v_done + 1;
      session_id := r.id;
      teacher_id := r.teacher_id;
      learner_id := r.learner_id;
      session_date := v_date;
      session_time := v_time;
      return next;
    end if;
  end loop;
end;
$$;

revoke all on function public.lapse_stale_counter_proposals() from public, anon, authenticated;
grant execute on function public.lapse_stale_counter_proposals() to service_role;

-- =====================================================================
-- 2. At most 20 NEW people per rolling 24 h (direct messages).
--
-- A message to someone the sender has never exchanged a message with (either direction,
-- ever) starts a conversation with a NEW person. A non-admin signed-in sender may start
-- at most 20 such conversations in any 24 hours; replies and existing conversations are
-- unlimited, admins and the service role (edge functions, system messages) are exempt.
-- The 21st raises 'dm_new_people_limit'. Cost: one indexed lookup per message in an
-- existing conversation (direct_messages_thread_idx), and for a new person one grouped
-- scan of the sender's last-24-hours rows (the index below). The per-sender advisory lock
-- stops parallel inserts from slipping past the count.
-- =====================================================================
create index if not exists direct_messages_sender_created_idx
  on public.direct_messages (sender_id, created_at);

create or replace function public.guard_dm_new_people()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  claims jsonb := nullif(current_setting('request.jwt.claims', true), '')::jsonb;
  v_new int;
begin
  if claims->>'role' is distinct from 'authenticated' or public.is_admin() then
    return new;
  end if;

  -- An existing conversation, in either direction: not a new person.
  if exists (select 1 from public.direct_messages m
              where m.sender_id = new.sender_id and m.recipient_id = new.recipient_id)
     or exists (select 1 from public.direct_messages m
                 where m.sender_id = new.recipient_id and m.recipient_id = new.sender_id) then
    return new;
  end if;

  perform pg_advisory_xact_lock(hashtextextended('dm_new_people:' || new.sender_id::text, 0));

  -- People this sender started a conversation with in the last 24 h: the first message to
  -- them is inside the window and nobody wrote to the other before it.
  select count(*) into v_new
    from (select m.recipient_id, min(m.created_at) as first_at
            from public.direct_messages m
           where m.sender_id = new.sender_id and m.created_at > now() - interval '24 hours'
           group by m.recipient_id) f
   where not exists (select 1 from public.direct_messages x
                      where x.sender_id = new.sender_id and x.recipient_id = f.recipient_id
                        and x.created_at < f.first_at)
     and not exists (select 1 from public.direct_messages y
                      where y.sender_id = f.recipient_id and y.recipient_id = new.sender_id
                        and y.created_at < f.first_at);
  if v_new >= 20 then
    raise exception 'dm_new_people_limit';
  end if;
  return new;
end;
$$;

revoke all on function public.guard_dm_new_people() from public, anon, authenticated;

drop trigger if exists trg_guard_dm_new_people on public.direct_messages;
create trigger trg_guard_dm_new_people
  before insert on public.direct_messages
  for each row execute function public.guard_dm_new_people();

-- =====================================================================
-- 3. School-email codes: atomic attempts (M12) and send limits (M13).
--
-- register_conservatory_code_attempt: ONE statement counts the attempt, so parallel
-- guesses cannot all see "0 attempts". Also caps attempts per address per rolling hour
-- across ALL codes (an attacker asking for new codes does not reset it). Returns
-- 'ok' (attempt counted, judge the code), 'code_limit' (that code has no attempts left,
-- is spent or gone) or 'email_limit' (too many attempts on this address this hour).
-- The attempt log keeps only the address and a time; pruned after a day.
--
-- register_conservatory_code_send: per-address, per-connection and global hourly caps, and
-- the insert of the code row itself, in one locked call. The caller
-- passes a SHA-256 of the salted client IP (never the IP). Returns 'ok', 'email_limit',
-- 'ip_limit' or 'global_limit'. A null hash (no IP header) skips only the per-connection cap.
--
-- Both tables: RLS on, no policy, no client privileges; only the service role (edge
-- functions) reaches them, through the two functions or directly.
-- =====================================================================
create table if not exists public.conservatory_code_attempts (
  id bigint generated always as identity primary key,
  email text not null,
  created_at timestamptz not null default now()
);
create index if not exists conservatory_code_attempts_email_idx
  on public.conservatory_code_attempts (email, created_at desc);
alter table public.conservatory_code_attempts enable row level security;
revoke all on table public.conservatory_code_attempts from anon, authenticated;

create table if not exists public.conservatory_code_sends (
  id bigint generated always as identity primary key,
  ip_hash text,
  created_at timestamptz not null default now()
);
create index if not exists conservatory_code_sends_ip_idx
  on public.conservatory_code_sends (ip_hash, created_at desc);
create index if not exists conservatory_code_sends_created_idx
  on public.conservatory_code_sends (created_at desc);
alter table public.conservatory_code_sends enable row level security;
revoke all on table public.conservatory_code_sends from anon, authenticated;

create or replace function public.register_conservatory_code_attempt(
  p_id uuid, p_email text, p_max_per_code int, p_max_per_hour int)
returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_hour int;
  v_hit int;
begin
  perform pg_advisory_xact_lock(hashtextextended('code_attempt:' || p_email, 0));

  select count(*) into v_hour from public.conservatory_code_attempts a
   where a.email = p_email and a.created_at > now() - interval '1 hour';
  if v_hour >= p_max_per_hour then
    return 'email_limit';
  end if;

  update public.conservatory_email_codes c
     set attempts = attempts + 1
   where c.id = p_id and c.verified_at is null and c.attempts < p_max_per_code;
  get diagnostics v_hit = row_count;
  if v_hit = 0 then
    return 'code_limit';
  end if;

  insert into public.conservatory_code_attempts (email) values (p_email);
  return 'ok';
end;
$$;

revoke all on function public.register_conservatory_code_attempt(uuid, text, int, int) from public, anon, authenticated;
grant execute on function public.register_conservatory_code_attempt(uuid, text, int, int) to service_role;

drop function if exists public.register_conservatory_code_send(text, int, int);
drop function if exists public.register_conservatory_code_send(text, int, text, int, int);

create or replace function public.register_conservatory_code_send(
  p_email text, p_max_per_email int, p_ip_hash text, p_max_per_ip int, p_max_global int,
  p_code_hash text, p_expires_at timestamptz, p_conservatory_id text)
returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_n int;
begin
  perform pg_advisory_xact_lock(hashtextextended('code_send', 0));

  -- Per address, rolling hour: codes already issued.
  select count(*) into v_n from public.conservatory_email_codes c
   where c.email = p_email and c.created_at > now() - interval '1 hour';
  if v_n >= p_max_per_email then
    return 'email_limit';
  end if;

  if p_ip_hash is not null then
    select count(*) into v_n from public.conservatory_code_sends s
     where s.ip_hash = p_ip_hash and s.created_at > now() - interval '1 hour';
    if v_n >= p_max_per_ip then
      return 'ip_limit';
    end if;
  end if;

  select count(*) into v_n from public.conservatory_code_sends s
   where s.created_at > now() - interval '1 hour';
  if v_n >= p_max_global then
    return 'global_limit';
  end if;

  -- The code row is written here, under the same lock, so the caps cannot be raced by
  -- parallel requests.
  insert into public.conservatory_email_codes (email, code_hash, expires_at, conservatory_id)
  values (p_email, p_code_hash, p_expires_at, p_conservatory_id);
  insert into public.conservatory_code_sends (ip_hash) values (p_ip_hash);
  return 'ok';
end;
$$;

revoke all on function public.register_conservatory_code_send(text, int, text, int, int, text, timestamptz, text) from public, anon, authenticated;
grant execute on function public.register_conservatory_code_send(text, int, text, int, int, text, timestamptz, text) to service_role;

-- Pruning: the existing function (called by send-conservatory-code on every send) also
-- clears both logs after a day. Same behaviour for the codes; now service role only.
create or replace function public.prune_conservatory_email_codes()
returns void
language sql
security definer
set search_path = public
as $$
  delete from conservatory_email_codes where created_at < now() - interval '1 day';
  delete from conservatory_code_attempts where created_at < now() - interval '1 day';
  delete from conservatory_code_sends where created_at < now() - interval '1 day';
$$;

revoke all on function public.prune_conservatory_email_codes() from public, anon, authenticated;
grant execute on function public.prune_conservatory_email_codes() to service_role;

-- =====================================================================
-- 4. L6: visitors (anon) lose every security definer function the app does not need
-- before login.
--
-- Kept for anon: list_countries (the signup form's country list) and is_admin (used inside
-- row-level-security policies, which are evaluated for visitors too; it returns false
-- without a session). Also kept automatically: any function a policy, column default or
-- check constraint depends on (revoking those would break the policy for visitors with
-- "permission denied"), trigger functions (their execute right is not checked when a trigger
-- fires) and extension functions. Everything else loses its PUBLIC and anon grant; roles
-- that could run it before (authenticated, service_role, the Supabase internal roles) are
-- granted it back, so only visitors are affected. connection_count, which was revoked from
-- PUBLIC only, stays callable by signed-in users.
-- Runs once per function: after it, anon no longer has the right, so a second run picks
-- nothing up.
-- =====================================================================
do $$
declare
  f record;
  r text;
  keep text[] := array['list_countries', 'is_admin'];
  roles text[] := array['authenticated', 'service_role', 'supabase_auth_admin',
                        'supabase_storage_admin', 'supabase_admin', 'postgres'];
  had text[];
begin
  for f in
    select p.oid, p.oid::regprocedure as sig
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public'
       and p.prosecdef
       and p.prorettype <> 'trigger'::regtype
       and p.proname <> all (keep)
       and has_function_privilege('anon', p.oid, 'execute')
       and not exists (select 1 from pg_depend d
                        where d.refclassid = 'pg_proc'::regclass and d.refobjid = p.oid
                          and (d.classid in ('pg_policy'::regclass, 'pg_attrdef'::regclass, 'pg_constraint'::regclass)
                               or d.deptype = 'e'))
       and not exists (select 1 from pg_depend d
                        where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')
  loop
    had := array[]::text[];
    foreach r in array roles loop
      if exists (select 1 from pg_roles where rolname = r) and has_function_privilege(r, f.oid, 'execute') then
        had := had || r;
      end if;
    end loop;
    execute format('revoke execute on function %s from public, anon', f.sig);
    foreach r in array had loop
      execute format('grant execute on function %s to %I', f.sig, r);
    end loop;
  end loop;
end;
$$;

-- =====================================================================
-- 5. Future functions: new functions in public are no longer runnable by visitors by
-- default (Supabase grants EXECUTE to anon on every new function). Each later migration
-- that needs a visitor-callable function must grant it explicitly. Wrapped so a
-- permission problem cannot fail the migration; the SQL-editor role (postgres) can alter
-- its own defaults. Defaults of supabase_admin (functions created by the platform itself)
-- are deliberately NOT touched: that role is not alterable from the SQL editor.
-- =====================================================================
do $$
begin
  alter default privileges for role postgres in schema public revoke execute on functions from anon;
exception when others then
  raise notice 'default privileges not changed: %', sqlerrm;
end;
$$;

-- =====================================================================
-- Verification: ONE row. Expected: every column true.
-- =====================================================================
select
  -- true: the safe date helper exists and returns null for an impossible date
  (public.safe_paris_start('2026-02-30', '10:00') is null and public.safe_paris_start('2026-02-20', '10:00') is not null) as safe_start_helper,
  -- true: the lapse function exists and only the service role can run it
  (to_regprocedure('public.lapse_stale_counter_proposals()') is not null
     and has_function_privilege('service_role', 'public.lapse_stale_counter_proposals()', 'execute')
     and not has_function_privilege('authenticated', 'public.lapse_stale_counter_proposals()', 'execute')
     and not has_function_privilege('anon', 'public.lapse_stale_counter_proposals()', 'execute')) as lapse_service_only,
  -- true: lapse restores the status and clears the markers
  (pg_get_functiondef('public.lapse_stale_counter_proposals()'::regprocedure) like '%status = ''confirmed''%'
     and pg_get_functiondef('public.lapse_stale_counter_proposals()'::regprocedure) like '%- ''changed_from''%') as lapse_restores,
  -- true: the new-people trigger and its index exist
  (exists (select 1 from pg_trigger where tgname = 'trg_guard_dm_new_people'
            and tgrelid = 'public.direct_messages'::regclass and tgenabled <> 'D')
     and exists (select 1 from pg_indexes where schemaname = 'public' and indexname = 'direct_messages_sender_created_idx')) as dm_limit_in_place,
  -- true: the limit is 20 and the error is the one the app maps
  (pg_get_functiondef('public.guard_dm_new_people()'::regprocedure) like '%v_new >= 20%'
     and pg_get_functiondef('public.guard_dm_new_people()'::regprocedure) like '%dm_new_people_limit%') as dm_limit_20,
  -- true: attempts are counted by one atomic UPDATE with the cap in its WHERE
  (pg_get_functiondef('public.register_conservatory_code_attempt(uuid, text, int, int)'::regprocedure) like '%attempts = attempts + 1%'
     and pg_get_functiondef('public.register_conservatory_code_attempt(uuid, text, int, int)'::regprocedure) like '%c.attempts < p_max_per_code%') as attempts_atomic,
  -- true: the three code functions are service role only
  (has_function_privilege('service_role', 'public.register_conservatory_code_attempt(uuid, text, int, int)', 'execute')
     and has_function_privilege('service_role', 'public.register_conservatory_code_send(text, int, text, int, int, text, timestamptz, text)', 'execute')
     and has_function_privilege('service_role', 'public.prune_conservatory_email_codes()', 'execute')
     and not has_function_privilege('anon', 'public.register_conservatory_code_attempt(uuid, text, int, int)', 'execute')
     and not has_function_privilege('anon', 'public.register_conservatory_code_send(text, int, text, int, int, text, timestamptz, text)', 'execute')
     and not has_function_privilege('anon', 'public.prune_conservatory_email_codes()', 'execute')
     and not has_function_privilege('authenticated', 'public.register_conservatory_code_send(text, int, text, int, int, text, timestamptz, text)', 'execute')) as code_functions_service_only,
  -- true: both new log tables have RLS on, no policy and no client privilege
  (select count(*) = 2 and bool_and(c.relrowsecurity)
     from pg_class c where c.oid in ('public.conservatory_code_attempts'::regclass, 'public.conservatory_code_sends'::regclass))
     and not exists (select 1 from pg_policies where schemaname = 'public'
                       and tablename in ('conservatory_code_attempts', 'conservatory_code_sends'))
     and not has_table_privilege('anon', 'public.conservatory_code_sends', 'select')
     and not has_table_privilege('authenticated', 'public.conservatory_code_attempts', 'select') as code_logs_locked,
  -- true: no security definer function outside the keep list (and not used by a policy /
  -- default / constraint) is still runnable by visitors
  not exists (
    select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public' and p.prosecdef and p.prorettype <> 'trigger'::regtype
       and p.proname <> all (array['list_countries', 'is_admin'])
       and has_function_privilege('anon', p.oid, 'execute')
       and not exists (select 1 from pg_depend d where d.refclassid = 'pg_proc'::regclass and d.refobjid = p.oid
                        and (d.classid in ('pg_policy'::regclass, 'pg_attrdef'::regclass, 'pg_constraint'::regclass) or d.deptype = 'e'))
       and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')
  ) as visitor_functions_closed,
  -- true: functions created later by postgres in public are not granted to anon by default
  not exists (select 1 from pg_default_acl d
               where d.defaclrole = 'postgres'::regrole and d.defaclnamespace = 'public'::regnamespace
                 and d.defaclobjtype = 'f'
                 and exists (select 1 from aclexplode(d.defaclacl) a where a.grantee = (select oid from pg_roles where rolname = 'anon')))
     and exists (select 1 from pg_default_acl d
                  where d.defaclrole = 'postgres'::regrole and d.defaclnamespace = 'public'::regnamespace and d.defaclobjtype = 'f') as future_functions_closed,
  -- true: visitors still get the country list; signed-in users keep connection_count
  (has_function_privilege('anon', 'public.list_countries()', 'execute')
     and has_function_privilege('authenticated', 'public.connection_count(uuid)', 'execute')
     and not has_function_privilege('anon', 'public.connection_count(uuid)', 'execute')) as visitor_and_member_access_ok,
  -- true: nobody anonymous can run approve_conservatory_domain or email_matches_conservatory any more
  not exists (select 1 from pg_proc p where p.proname in ('approve_conservatory_domain', 'email_matches_conservatory', 'conservatory_domains')
                and p.pronamespace = 'public'::regnamespace and has_function_privilege('anon', p.oid, 'execute')) as visitor_domain_functions_closed;

-- =====================================================================
-- READ-ONLY queries for the owner (run separately; not part of the migration).
-- =====================================================================
-- (a) Paid lessons with a learner's pending suggestion whose ORIGINAL time has already
--     passed. The first release-transfers run after deploy puts each of these back at
--     its original time (status 'confirmed') and sends both people one chat message.
--     Rows with original_ok = false or before_status = 'teacher_proposed' are NOT
--     restored (they keep the existing 'proposal_stale' admin hold).
--   select s.id, s.teacher_id, s.learner_id, s.session_date as suggested_date, s.session_time as suggested_time,
--          s.details->'changed_from' as original, s.details->>'changed_from_status' as before_status,
--          public.safe_paris_start(s.details->'changed_from'->>'date', s.details->'changed_from'->>'time') as original_start,
--          p.transfer_status, p.last_transfer_error, p.release_at
--     from public.lesson_sessions s
--     left join public.payments p on p.lesson_session_id = s.id and p.kind = 'lesson'
--    where s.status = 'student_proposed' and s.paid
--      and public.safe_paris_start(s.details->'changed_from'->>'date', s.details->'changed_from'->>'time') <= now();
--     (needs this migration applied: safe_paris_start never raises on a bad date. Rows with
--      before_status = 'teacher_proposed' are listed here but are NOT restored.)
--     (a row whose payment is 'held' / 'proposal_stale' is restored to 'confirmed' but the
--      payment stays held until you re-queue it from Admin > Payments.)
--
-- (b) The same, but any paid student_proposed row not covered by (a) (unreadable original):
--   select id, session_date, session_time, details from public.lesson_sessions
--    where status = 'student_proposed' and paid
--      and public.safe_paris_start(details->'changed_from'->>'date', details->'changed_from'->>'time') is null;
--
-- (c) What visitors can still run after this file (expect: list_countries, is_admin, plus
--     anything a policy / default / constraint needs):
--   select p.oid::regprocedure from pg_proc p where p.pronamespace = 'public'::regnamespace
--      and p.prosecdef and has_function_privilege('anon', p.oid, 'execute') order by 1;
