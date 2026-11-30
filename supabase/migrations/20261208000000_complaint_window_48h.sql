-- Complaint window 48 h, payout after it (owner decision 2026-11-30).
-- No teacher is paid during the complaint period. The window (learner no-show report,
-- teacher "learner absent", "session took place") is now start + 48 h (was 7 days), and
-- the teacher's transfer is released at start + 48 h + 10 min (was start + 3 h). The 10
-- minutes let a report filed in the last seconds open its claim (and hold the payment)
-- before release-transfers runs. Europe/Paris wall time, as before. Safe to run twice.
-- Deploy with it: report-no-show, stripe-webhook (--no-verify-jwt), release-transfers
-- (--no-verify-jwt), delete-account.

-- 1. teacher_mark_learner_absent: body of 20261205000100, only the 'too_late' interval changed.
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
  -- report first. Not after start + 48 hours (the complaint window).
  if start_at + interval '15 minutes' > now() then raise exception 'too_early'; end if;
  if start_at < now() - interval '48 hours' then raise exception 'too_late'; end if;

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

-- 2. confirm_session_took_place: body of 20261206000000, only the 'too_late' interval changed.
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

  select id, teacher_id, learner_id, session_date, session_time, status, paid
    into s from public.lesson_sessions where id = p_session for update;
  if not found or (auth.uid() is distinct from s.teacher_id and auth.uid() is distinct from s.learner_id) then
    raise exception 'not_allowed';
  end if;

  if s.status <> 'confirmed' or s.paid is not true then raise exception 'wrong_state'; end if;
  if exists (select 1 from public.session_reviews r where r.lesson_session_id = s.id) then
    raise exception 'wrong_state';
  end if;
  if s.session_time !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' then raise exception 'wrong_state'; end if;

  start_at := (s.session_date + s.session_time::time) at time zone 'Europe/Paris';
  if start_at > now() then raise exception 'too_early'; end if;
  if start_at < now() - interval '48 hours' then raise exception 'too_late'; end if;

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

-- 3. sync_release_at: body of 20261130000000, offset now 48 h 10 min. A reschedule can
--    still only push release_at later (greatest).
create or replace function public.sync_release_at()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if new.session_date is distinct from old.session_date
     or new.session_time is distinct from old.session_time then
    begin
      update public.payments
         set release_at = greatest(release_at,
               ((new.session_date + new.session_time::time) at time zone 'Europe/Paris') + interval '48 hours 10 minutes'),
             updated_at = now()
       where lesson_session_id = new.id
         and transfer_status in ('scheduled', 'held');
    exception when others then
      null;
    end;
  end if;
  return new;
end;
$$;

revoke all on function public.sync_release_at() from public, anon, authenticated;

-- 4. Backfill: payouts not yet sent move to start + 48 h 10 min (never earlier than now set).
update public.payments
   set release_at = greatest(release_at, lesson_start_at + interval '48 hours 10 minutes'),
       updated_at = now()
 where transfer_status = 'scheduled'
   and lesson_start_at is not null
   and (release_at is null or release_at < lesson_start_at + interval '48 hours 10 minutes');

-- Verification: one row, expect true, true, true, 0.
select
  (select prosrc ilike '%48 hours%' from pg_proc where oid = 'public.teacher_mark_learner_absent(uuid,text)'::regprocedure) as absent_48h,
  (select prosrc ilike '%48 hours%' from pg_proc where oid = 'public.confirm_session_took_place(uuid)'::regprocedure) as confirm_48h,
  (select prosrc ilike '%48 hours 10 minutes%' from pg_proc where oid = 'public.sync_release_at()'::regprocedure) as sync_release_at_new_offset,
  (select count(*) from public.payments
    where transfer_status = 'scheduled' and lesson_start_at is not null
      and (release_at is null or release_at < lesson_start_at + interval '48 hours 10 minutes')) as scheduled_below_new_release;
