-- A1 security follow-up (review 2026-11-29). Run after 20261205000000.
-- (20261205000000 in the repo already includes these; this file is for a
-- database that ran its first version. Safe to run more than once.)

-- 1. teach_requests: a teacher may change only the status (accept / decline),
--    never who the request is with.
revoke update on public.teach_requests from anon, authenticated;
grant update (status) on public.teach_requests to authenticated;

-- 2. teacher_mark_learner_absent: lock the session row, like
--    confirm_session_took_place, so the two can't race.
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

-- 3. Zoom / Meet links: only real meeting-room addresses.
alter table public.lesson_room_links drop constraint if exists lesson_room_links_zoom_check;
alter table public.lesson_room_links drop constraint if exists lesson_room_links_meet_check;
alter table public.lesson_room_links add constraint lesson_room_links_zoom_check
  check (zoom_url is null or (char_length(zoom_url) <= 500 and zoom_url ~* '^https://([a-z0-9-]+\.)?zoom\.us/(j|my|s|wc)/[^\s]*$'));
alter table public.lesson_room_links add constraint lesson_room_links_meet_check
  check (meet_url is null or (char_length(meet_url) <= 500 and meet_url ~* '^https://meet\.google\.com/[a-z]{3}-[a-z]{4}-[a-z]{3}([?#][^\s]*)?$'));

-- Verification: one row, all true.
select
  not (has_column_privilege('authenticated', 'public.teach_requests', 'learner_id', 'update')
       or has_column_privilege('authenticated', 'public.teach_requests', 'teacher_id', 'update')) as teach_requests_ids_locked,
  has_column_privilege('authenticated', 'public.teach_requests', 'status', 'update') as teach_requests_status_updatable,
  (select prosrc ilike '%for update%' from pg_proc where oid = 'public.teacher_mark_learner_absent(uuid,text)'::regprocedure) as absent_fn_locks,
  (select pg_get_constraintdef(oid) ilike '%(j|my|s|wc)%' from pg_constraint where conname = 'lesson_room_links_zoom_check') as zoom_rooms_only,
  (select pg_get_constraintdef(oid) ilike '%{3}-%' from pg_constraint where conname = 'lesson_room_links_meet_check') as meet_rooms_only;
