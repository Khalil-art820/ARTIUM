-- A suggestion nobody agreed to must not move a teacher's payout date.
--
-- Before: sync_release_at (20261208000000) raised payments.release_at to
-- greatest(release_at, new start + 48 h 10 min) the moment session_date / session_time
-- changed, even when the change was only a learner's pending suggestion (status
-- 'student_proposed') or a teacher's pending move ('teacher_proposed'). Nothing ever
-- lowers release_at, so a suggestion that was withdrawn or cancelled still left the payout
-- date pushed (seen: lesson f2cd142a, 27 Dec suggested as 30 Dec, payout stuck at 1 Jan).
--
-- Now: the payout date is raised only when the lesson ends up 'confirmed':
--   * the date/time changed and the new status is 'confirmed' (teacher approves the
--     learner's new time: date and status change in the same update), or
--   * the status changes to 'confirmed' from another status (learner accepts a teacher's
--     move: the date changed earlier, while pending, and was ignored then).
-- While the row is student_proposed / teacher_proposed / cancelled nothing happens.
-- It still can only move later (greatest), never earlier; same 48 h 10 min, same
-- scheduled/held filter, same swallow-errors rule as before.
--
-- Why a pending later suggestion still can't pay early: release-transfers waits while the
-- lesson is not 'confirmed' (re-checks hourly, stops at 7 days after the ORIGINAL start,
-- 'proposal_stale'), and when it does pay, due = max(release_at, start frozen at payment +
-- 48 h 10, live start + 48 h 10) on every path.
-- A learner's late-fee cancel of a pending suggestion: cancel-session now writes the
-- original time back onto the row (see that function), so "live start" is the original too.
--
-- Run order: after 20261221000000_withdraw_counter.sql. Edge function to deploy:
-- cancel-session (restores the original time on cancel; new chat wording).

create or replace function public.sync_release_at()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if new.status = 'confirmed'
     and (new.session_date is distinct from old.session_date
          or new.session_time is distinct from old.session_time
          or old.status is distinct from 'confirmed') then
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

drop trigger if exists trg_sync_release_at on public.lesson_sessions;
create trigger trg_sync_release_at
  after update of session_date, session_time, status on public.lesson_sessions
  for each row execute function public.sync_release_at();

-- ---------------------------------------------------------------------
-- Repair of existing rows (the trigger above does not touch old data).
--
-- 1. READ-ONLY: payments not yet paid out whose release_at is later than the lesson's
--    real due date = greatest(start frozen at payment, effective lesson start) + 48 h 10,
--    where the effective start is the ORIGINAL time (details.changed_from) for a pending
--    or cancelled suggestion, else the current time. REVIEW each row before touching it:
--    release_at can legitimately be later than that for other reasons, which must NOT be
--    lowered: a retry/back-off set by release-transfers (now + 5 min / 1 h), a payout held
--    until the teacher's account is ready (release_at = the moment it was resumed), an
--    admin postponement or a dispute / no-show hold (transfer_status 'held' with a
--    last_transfer_error), and a teacher's agreed move to a later date.
-- ---------------------------------------------------------------------
-- select p.id, p.lesson_session_id, p.transfer_status, p.last_transfer_error, p.release_at,
--        s.status as lesson_status, s.session_date, s.session_time, s.details->'changed_from' as changed_from,
--        greatest(
--          coalesce(p.lesson_start_at, '-infinity'),
--          ((case when s.status in ('student_proposed', 'cancelled')
--                      and s.details->'changed_from'->>'date' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
--                      and s.details->'changed_from'->>'time' ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
--                 then (s.details->'changed_from'->>'date')::date else s.session_date end)
--           + (case when s.status in ('student_proposed', 'cancelled')
--                      and s.details->'changed_from'->>'date' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
--                      and s.details->'changed_from'->>'time' ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
--                 then (s.details->'changed_from'->>'time')::time else s.session_time::time end))
--           at time zone 'Europe/Paris') + interval '48 hours 10 minutes' as expected_release_at
--   from public.payments p
--   join public.lesson_sessions s on s.id = p.lesson_session_id
--  where p.transfer_status in ('scheduled', 'held')
--    and p.release_at > greatest(
--          coalesce(p.lesson_start_at, '-infinity'),
--          ((case when s.status in ('student_proposed', 'cancelled')
--                      and s.details->'changed_from'->>'date' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
--                      and s.details->'changed_from'->>'time' ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
--                 then (s.details->'changed_from'->>'date')::date else s.session_date end)
--           + (case when s.status in ('student_proposed', 'cancelled')
--                      and s.details->'changed_from'->>'date' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
--                      and s.details->'changed_from'->>'time' ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
--                 then (s.details->'changed_from'->>'time')::time else s.session_time::time end))
--           at time zone 'Europe/Paris') + interval '48 hours 10 minutes' + interval '1 minute'
--  order by p.release_at;
--
-- 2. Targeted fix for the test lesson only (27 Dec 10:00 Paris + 48 h 10 min =
--    29 Dec 10:10 Paris), only while the payout is still scheduled. Uncomment to run.
-- update public.payments
--    set release_at = timestamp '2026-12-29 10:10' at time zone 'Europe/Paris', updated_at = now()
--  where lesson_session_id = 'f2cd142a-9e98-4aea-9fa9-8dc7a3e22def'
--    and transfer_status = 'scheduled'
--    and release_at > timestamp '2026-12-29 10:10' at time zone 'Europe/Paris';
--
-- 3. A paid lesson already cancelled while its suggestion was pending (before cancel-session
--    restored the time) still carries the SUGGESTED date, which release-transfers reads as
--    the live start. Read-only list; fix by hand if the payout is still waiting:
-- select id, session_date, session_time, details->'changed_from' as changed_from
--   from public.lesson_sessions
--  where status = 'cancelled' and paid and details ? 'changed_from'
--    and (details->'changed_from'->>'date', details->'changed_from'->>'time')
--        is distinct from (session_date::text, session_time);

-- ---------------------------------------------------------------------
-- Verification: one row. Expected: all four true.
--   function_only_when_confirmed  sync_release_at checks new.status = 'confirmed'
--   function_catches_status_change  ... and old.status changes
--   trigger_watches_status        trg_sync_release_at fires on UPDATE OF ... status
--   trigger_after_update          it is an AFTER trigger and only one exists
-- ---------------------------------------------------------------------
select
  pg_get_functiondef('public.sync_release_at()'::regprocedure) ilike '%new.status = ''confirmed''%' as function_only_when_confirmed,
  pg_get_functiondef('public.sync_release_at()'::regprocedure) ilike '%old.status is distinct from ''confirmed''%' as function_catches_status_change,
  (select count(*) = 1 and bool_and(pg_get_triggerdef(oid) ilike '%AFTER UPDATE OF session_date, session_time, status%')
     from pg_trigger where tgname = 'trg_sync_release_at' and tgrelid = 'public.lesson_sessions'::regclass and not tgisinternal) as trigger_watches_status,
  (select count(*) = 1 from pg_trigger
    where tgrelid = 'public.lesson_sessions'::regclass and not tgisinternal and tgfoid = 'public.sync_release_at()'::regprocedure) as trigger_after_update;
