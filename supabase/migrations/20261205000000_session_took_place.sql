-- "The session took place" confirmations and saved Zoom / Meet links.
-- (Teachers keep choosing online / in person / both: owner decision
-- 2026-11-29, so no profile data is changed here.)
--
-- Run this in the Supabase SQL editor (no migration runner picks it up).
-- Needs 20261203000000 (session_reviews, teacher_mark_learner_absent) first.
-- Also deploy report-no-show: npx supabase functions deploy report-no-show --yes
--
-- Errors of confirm_session_took_place (exception message, SQLSTATE P0001):
--   not_allowed  caller is not the session's teacher or learner (or not signed in / no such session)
--   wrong_state  session not 'confirmed' + paid, unreadable time, or a session_reviews row exists
--   too_early    before the session's start
--   too_late     more than 7 days after the start
-- New error of teacher_mark_learner_absent: session_confirmed (the teacher confirmed it took place).

-- ---------------------------------------------------------------------
-- 0. teach_requests: a teacher may change only the status (accept / decline).
--    The update policy only checked teacher_id = auth.uid(), so a teacher could
--    rewrite learner_id on one of their requests to any learner and mark it
--    accepted (security review 2026-11-29). The app only ever sends { status }.
-- ---------------------------------------------------------------------
revoke update on public.teach_requests from anon, authenticated;
grant update (status) on public.teach_requests to authenticated;

-- ---------------------------------------------------------------------
-- 1. session_confirmations
-- ---------------------------------------------------------------------
create table if not exists public.session_confirmations (
  session_id uuid primary key references public.lesson_sessions(id) on delete cascade,
  teacher_confirmed_at timestamptz,
  learner_confirmed_at timestamptz,
  updated_at timestamptz not null default now()
);

alter table public.session_confirmations enable row level security;

-- Read only, by the two parties and admins. Rows are written by the RPC below.
-- FUTURE COLUMNS need an explicit grant to be visible.
revoke all on public.session_confirmations from anon, authenticated;
grant select (session_id, teacher_confirmed_at, learner_confirmed_at, updated_at)
  on public.session_confirmations to authenticated;

drop policy if exists "session confirmations read" on public.session_confirmations;
create policy "session confirmations read" on public.session_confirmations
  for select to authenticated
  using (
    public.is_admin()
    or exists (
      select 1 from public.lesson_sessions s
       where s.id = session_confirmations.session_id
         and (s.teacher_id = auth.uid() or s.learner_id = auth.uid())
    )
  );

-- ---------------------------------------------------------------------
-- 2. confirm_session_took_place
-- ---------------------------------------------------------------------
create or replace function public.confirm_session_took_place(p_session uuid)
returns table (teacher_confirmed_at timestamptz, learner_confirmed_at timestamptz)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
#variable_conflict use_column
declare
  s record;
  start_at timestamptz;
  v_t timestamptz;
  v_l timestamptz;
begin
  if auth.uid() is null then raise exception 'not_allowed'; end if;

  -- Locked so a no-show path can't slip in between the checks and the write.
  select id, teacher_id, learner_id, session_date, session_time, status, paid
    into s from public.lesson_sessions where id = p_session for update;
  if not found or auth.uid() not in (s.teacher_id, s.learner_id) then raise exception 'not_allowed'; end if;

  if s.status <> 'confirmed' or s.paid is not true then raise exception 'wrong_state'; end if;
  if exists (select 1 from public.session_reviews r where r.lesson_session_id = s.id) then
    raise exception 'wrong_state';
  end if;
  if s.session_time !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' then raise exception 'wrong_state'; end if;

  start_at := (s.session_date + s.session_time::time) at time zone 'Europe/Paris';
  if start_at > now() then raise exception 'too_early'; end if;
  if start_at < now() - interval '7 days' then raise exception 'too_late'; end if;

  -- Sets the caller's own timestamp; one already set is kept.
  insert into public.session_confirmations as c (session_id, teacher_confirmed_at, learner_confirmed_at)
  values (
    s.id,
    case when auth.uid() = s.teacher_id then now() end,
    case when auth.uid() = s.learner_id then now() end
  )
  on conflict (session_id) do update set
    teacher_confirmed_at = coalesce(c.teacher_confirmed_at, excluded.teacher_confirmed_at),
    learner_confirmed_at = coalesce(c.learner_confirmed_at, excluded.learner_confirmed_at),
    updated_at = now()
  returning c.teacher_confirmed_at, c.learner_confirmed_at into v_t, v_l;

  return query select v_t, v_l;
end;
$$;

revoke all on function public.confirm_session_took_place(uuid) from public, anon;
grant execute on function public.confirm_session_took_place(uuid) to authenticated;

-- ---------------------------------------------------------------------
-- 3. teacher_mark_learner_absent: refused once the teacher confirmed the session
--    (body of 20261203000000 unchanged except the session_confirmed check)
-- ---------------------------------------------------------------------
create or replace function public.teacher_mark_learner_absent(p_session uuid, p_message text)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  s record;
  start_at timestamptz;
  msg text := nullif(btrim(coalesce(p_message, '')), '');
  new_id uuid;
begin
  if auth.uid() is null then raise exception 'not_allowed'; end if;
  select id, teacher_id, session_date, session_time, status, paid
    into s from public.lesson_sessions where id = p_session for update;
  if not found or s.teacher_id is distinct from auth.uid() then raise exception 'not_allowed'; end if;
  if s.status <> 'confirmed' or s.paid is not true then raise exception 'wrong_state'; end if;
  if msg is not null and char_length(msg) > 1000 then raise exception 'invalid_message'; end if;

  -- The teacher said the session took place: they can't also say the learner was absent.
  if exists (select 1 from public.session_confirmations c
              where c.session_id = s.id and c.teacher_confirmed_at is not null) then
    raise exception 'session_confirmed';
  end if;

  if s.session_time !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' then raise exception 'wrong_state'; end if;
  start_at := (s.session_date + s.session_time::time) at time zone 'Europe/Paris';
  -- Not before start + 15 minutes: the learner gets time to arrive and to
  -- report first.
  if start_at + interval '15 minutes' > now() then raise exception 'too_early'; end if;
  if start_at < now() - interval '7 days' then raise exception 'too_late'; end if;

  begin
    insert into public.session_reviews (lesson_session_id, kind, opened_by, message)
    values (s.id, 'learner_absent', auth.uid(), msg)
    returning id into new_id;
  exception when unique_violation then
    raise exception 'already_reported';
  end;
  return new_id;
end;
$$;

revoke all on function public.teacher_mark_learner_absent(uuid, text) from public, anon;
grant execute on function public.teacher_mark_learner_absent(uuid, text) to authenticated;

-- ---------------------------------------------------------------------
-- 4. lesson_room_links: the Zoom / Meet link a teacher gives one learner
--    Writes need an accepted teach_requests row between the two (the teacher
--    can read their own incoming requests, so the check works under RLS).
-- ---------------------------------------------------------------------
create table if not exists public.lesson_room_links (
  teacher_id uuid not null references public.profiles(id) on delete cascade,
  learner_id uuid not null references public.profiles(id) on delete cascade,
  zoom_url text,
  meet_url text,
  updated_at timestamptz not null default now(),
  primary key (teacher_id, learner_id)
);

-- Only real meeting-room addresses (no redirect pages on those hosts):
-- Zoom /j/ /my/ /s/ /wc/ on zoom.us or one subdomain (us02web.zoom.us),
-- Meet abc-defg-hij. Re-runnable: replaces older versions of the checks.
alter table public.lesson_room_links drop constraint if exists lesson_room_links_zoom_check;
alter table public.lesson_room_links drop constraint if exists lesson_room_links_meet_check;
alter table public.lesson_room_links add constraint lesson_room_links_zoom_check
  check (zoom_url is null or (char_length(zoom_url) <= 500 and zoom_url ~* '^https://([a-z0-9-]+\.)?zoom\.us/(j|my|s|wc)/[^\s]*$'));
alter table public.lesson_room_links add constraint lesson_room_links_meet_check
  check (meet_url is null or (char_length(meet_url) <= 500 and meet_url ~* '^https://meet\.google\.com/[a-z]{3}-[a-z]{4}-[a-z]{3}([?#][^\s]*)?$'));

create or replace function public.touch_lesson_room_links()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists lesson_room_links_touch on public.lesson_room_links;
create trigger lesson_room_links_touch
  before update on public.lesson_room_links
  for each row execute function public.touch_lesson_room_links();

alter table public.lesson_room_links enable row level security;

revoke all on public.lesson_room_links from anon, authenticated;
grant select (teacher_id, learner_id, zoom_url, meet_url, updated_at) on public.lesson_room_links to authenticated;
grant insert (teacher_id, learner_id, zoom_url, meet_url) on public.lesson_room_links to authenticated;
grant update (zoom_url, meet_url) on public.lesson_room_links to authenticated;
grant delete on public.lesson_room_links to authenticated;

drop policy if exists "room links read" on public.lesson_room_links;
create policy "room links read" on public.lesson_room_links
  for select to authenticated
  using (auth.uid() in (teacher_id, learner_id));

drop policy if exists "room links teacher insert" on public.lesson_room_links;
create policy "room links teacher insert" on public.lesson_room_links
  for insert to authenticated
  with check (
    teacher_id = auth.uid()
    and exists (select 1 from public.teach_requests t
                 where t.teacher_id = lesson_room_links.teacher_id
                   and t.learner_id = lesson_room_links.learner_id
                   and t.status = 'accepted')
  );

drop policy if exists "room links teacher update" on public.lesson_room_links;
create policy "room links teacher update" on public.lesson_room_links
  for update to authenticated
  using (teacher_id = auth.uid())
  with check (
    teacher_id = auth.uid()
    and exists (select 1 from public.teach_requests t
                 where t.teacher_id = lesson_room_links.teacher_id
                   and t.learner_id = lesson_room_links.learner_id
                   and t.status = 'accepted')
  );

drop policy if exists "room links teacher delete" on public.lesson_room_links;
create policy "room links teacher delete" on public.lesson_room_links
  for delete to authenticated
  using (teacher_id = auth.uid());

-- ---------------------------------------------------------------------
-- Verification. Should return one row:
--   confirmations_table = true, confirmations_rls = true,
--   confirmations_client_can_write = false, confirmations_anon_can_read = false,
--   confirm_fn_auth = true, confirm_fn_anon = false, confirm_fn_security_definer = true,
--   absent_fn_has_guard = true, absent_fn_auth = true, absent_fn_anon = false,
--   links_table = true, links_rls = true, links_anon_can_read = false,
--   links_anon_can_write = false, links_policies = 4, links_checks = 2,
--   links_touch_trigger = true,
--   teach_requests_ids_locked = true, teach_requests_status_updatable = true
-- ---------------------------------------------------------------------
select
  to_regclass('public.session_confirmations') is not null as confirmations_table,
  coalesce((select relrowsecurity from pg_class where oid = to_regclass('public.session_confirmations')), false) as confirmations_rls,
  (has_any_column_privilege('authenticated', 'public.session_confirmations', 'insert,update')
    or has_table_privilege('authenticated', 'public.session_confirmations', 'insert,update,delete')) as confirmations_client_can_write,
  has_any_column_privilege('anon', 'public.session_confirmations', 'select,insert,update') as confirmations_anon_can_read,
  has_function_privilege('authenticated', 'public.confirm_session_took_place(uuid)', 'execute') as confirm_fn_auth,
  has_function_privilege('anon', 'public.confirm_session_took_place(uuid)', 'execute') as confirm_fn_anon,
  (select prosecdef from pg_proc where oid = 'public.confirm_session_took_place(uuid)'::regprocedure) as confirm_fn_security_definer,
  (select prosrc ilike '%session_confirmed%' from pg_proc where oid = 'public.teacher_mark_learner_absent(uuid,text)'::regprocedure) as absent_fn_has_guard,
  has_function_privilege('authenticated', 'public.teacher_mark_learner_absent(uuid,text)', 'execute') as absent_fn_auth,
  has_function_privilege('anon', 'public.teacher_mark_learner_absent(uuid,text)', 'execute') as absent_fn_anon,
  to_regclass('public.lesson_room_links') is not null as links_table,
  coalesce((select relrowsecurity from pg_class where oid = to_regclass('public.lesson_room_links')), false) as links_rls,
  has_any_column_privilege('anon', 'public.lesson_room_links', 'select') as links_anon_can_read,
  (has_any_column_privilege('anon', 'public.lesson_room_links', 'insert,update')
    or has_table_privilege('anon', 'public.lesson_room_links', 'delete')) as links_anon_can_write,
  (select count(*) from pg_policies where schemaname = 'public' and tablename = 'lesson_room_links') as links_policies,
  (select count(*) from pg_constraint where conrelid = 'public.lesson_room_links'::regclass and contype = 'c') as links_checks,
  exists (select 1 from pg_trigger where tgname = 'lesson_room_links_touch' and not tgisinternal) as links_touch_trigger,
  not (has_column_privilege('authenticated', 'public.teach_requests', 'learner_id', 'update')
       or has_column_privilege('authenticated', 'public.teach_requests', 'teacher_id', 'update')) as teach_requests_ids_locked,
  has_column_privilege('authenticated', 'public.teach_requests', 'status', 'update') as teach_requests_status_updatable;
