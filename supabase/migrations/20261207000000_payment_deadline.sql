-- A lesson is booked only once it is paid.
--
-- A confirmed lesson that isn't paid now gets a payment deadline
-- (lesson_sessions.payment_due_at). Past it, a job cancels the session with
-- cancel_reason = 'unpaid'. stripe-checkout refuses payments after the
-- deadline, and stripe-webhook refunds a payment that lands on a cancelled
-- session.
--
-- payment_due_at, for a session that is 'confirmed', not paid, and whose
-- teacher has a lesson price:
--   start more than 24 h away  -> start - 24 h
--   start 24 h away or less    -> least(confirmed time + 30 min, start - 15 min)
-- It is null for every other status, once paid, and for free lessons. Start is
-- the Paris wall clock (session_date + session_time).
--
-- Run order: this file only. Deploy stripe-checkout and stripe-webhook after.

-- ---------------------------------------------------------------------
-- 1. Columns. Neither is added to the authenticated UPDATE grant
--    (20260902400000_payments_link_session.sql), so clients can read them
--    (lesson_sessions has table-level SELECT + RLS) but never write them.
--    INSERT is table-level, so the trigger below nulls them for client inserts.
-- ---------------------------------------------------------------------
alter table public.lesson_sessions
  add column if not exists payment_due_at timestamptz,
  add column if not exists cancel_reason text;

alter table public.lesson_sessions drop constraint if exists lesson_sessions_cancel_reason_check;
alter table public.lesson_sessions add constraint lesson_sessions_cancel_reason_check
  check (cancel_reason is null or cancel_reason = 'unpaid');

-- ---------------------------------------------------------------------
-- 2. Does this teacher charge for lessons? Same reading as stripe-checkout:
--    parseFloat of teaching_price with everything but digits and '.' removed.
-- ---------------------------------------------------------------------
create or replace function public.teacher_has_lesson_price(p_teacher uuid)
returns boolean
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  raw text;
  num text;
begin
  select regexp_replace(coalesce(teaching_price::text, ''), '[^0-9.]', '', 'g')
    into raw from public.profiles where id = p_teacher;
  num := substring(coalesce(raw, '') from '^[0-9]+\.?[0-9]*|^\.[0-9]+');
  if num is null then
    return false;
  end if;
  return num::numeric > 0;
end;
$$;

revoke all on function public.teacher_has_lesson_price(uuid) from public, anon, authenticated;

-- ---------------------------------------------------------------------
-- 3. The deadline trigger. Named trg_lesson_payment_deadline so it fires after
--    trg_guard_paid_session_reschedule, trg_guard_session_terminal and
--    trg_guard_session_time (alphabetical): it sees the final status (the
--    time guard can force 'teacher_proposed'). trg_sync_release_at is AFTER.
--
-- The deadline is (re)computed only when a session becomes confirmed (insert,
-- or status changed to 'confirmed') or its date/time changes. Any other update
-- keeps the stored value, so a confirmed unpaid session that predates this
-- migration (no deadline, e.g. in the past) is not suddenly given one.
-- ---------------------------------------------------------------------
create or replace function public.set_lesson_payment_deadline()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  claims jsonb := nullif(current_setting('request.jwt.claims', true), '')::jsonb;
  start_at timestamptz;
  recompute boolean;
begin
  if tg_op = 'INSERT' and claims->>'role' = 'authenticated' then
    new.cancel_reason := null;
  end if;

  if new.status is distinct from 'confirmed' or new.paid then
    new.payment_due_at := null;
    return new;
  end if;

  recompute := tg_op = 'INSERT'
    or old.status is distinct from 'confirmed'
    or old.paid
    or new.session_date is distinct from old.session_date
    or new.session_time is distinct from old.session_time;

  if not recompute then
    new.payment_due_at := old.payment_due_at;
    return new;
  end if;

  if not public.teacher_has_lesson_price(new.teacher_id) then
    new.payment_due_at := null;
    return new;
  end if;

  start_at := case
    when new.session_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
      then (new.session_date + new.session_time::time) at time zone 'Europe/Paris'
    else null
  end;
  if start_at is null then
    new.payment_due_at := null;
  elsif start_at - now() > interval '24 hours' then
    new.payment_due_at := start_at - interval '24 hours';
  else
    new.payment_due_at := least(now() + interval '30 minutes', start_at - interval '15 minutes');
  end if;
  return new;
end;
$$;

revoke all on function public.set_lesson_payment_deadline() from public, anon, authenticated;

-- ---------------------------------------------------------------------
-- 4. Backfill (before the trigger exists, so it isn't overwritten).
--    Confirmed, unpaid, priced, still more than 15 min away:
--      least(start - 15 min, greatest(start - 24 h, now() + 2 h))
--    so nothing is cancelled the moment this runs. Past (or starting within
--    15 min) confirmed unpaid sessions are left alone: no deadline, not
--    cancelled. They can't be paid anymore (session_too_soon) and cancelling
--    them is a product call (they may be lessons that happened off-platform).
--    Paid sessions are not touched.
-- ---------------------------------------------------------------------
drop trigger if exists trg_lesson_payment_deadline on public.lesson_sessions;

update public.lesson_sessions s
   set payment_due_at = least(
         x.start_at - interval '15 minutes',
         greatest(x.start_at - interval '24 hours', now() + interval '2 hours'))
  from (
    select id,
           case when session_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
                then (session_date + session_time::time) at time zone 'Europe/Paris' end as start_at
      from public.lesson_sessions
  ) x
 where x.id = s.id
   and s.status = 'confirmed'
   and not s.paid
   and s.payment_due_at is null
   and x.start_at is not null
   and x.start_at - interval '15 minutes' > now()
   and public.teacher_has_lesson_price(s.teacher_id);

create trigger trg_lesson_payment_deadline
  before insert or update on public.lesson_sessions
  for each row execute function public.set_lesson_payment_deadline();

-- ---------------------------------------------------------------------
-- 5. The auto-cancel job. Runs as the function owner with no JWT claims, which
--    guard_session_terminal / guard_session_time treat as "server" (they only
--    restrict role 'authenticated'). Sessions with a payment still in flight
--    are skipped:
--      pending                          open Checkout, or async payment processing
--                                       (the checkout.session.expired webhook
--                                       turns a dead one into 'expired')
--      failed, updated < 35 min ago     one card attempt failed, the Checkout
--                                       page (max ~31 min) may still be open
--      paid / partially_refunded / disputed   money landed, session.paid about
--                                       to flip
--    A later payment that still succeeds on a cancelled session is refunded
--    by stripe-webhook. Audit rows go through write_audit_log (actor null =
--    system).
-- ---------------------------------------------------------------------
create or replace function public.cancel_unpaid_sessions()
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  r record;
  n integer := 0;
begin
  for r in
    select s.id, s.teacher_id, s.learner_id, s.payment_due_at
      from public.lesson_sessions s
     where s.status = 'confirmed'
       and not s.paid
       and s.payment_due_at is not null
       and s.payment_due_at < now()
       and not exists (
         select 1 from public.payments p
          where p.lesson_session_id = s.id
            and (p.status in ('pending', 'paid', 'partially_refunded', 'disputed')
                 or (p.status = 'failed' and p.updated_at > now() - interval '35 minutes')))
       for update of s skip locked
  loop
    update public.lesson_sessions
       set status = 'cancelled', cancel_reason = 'unpaid', updated_at = now()
     where id = r.id and status = 'confirmed' and not paid;
    if found then
      n := n + 1;
      perform public.write_audit_log(
        'session.auto_cancelled_unpaid', 'lesson_sessions', r.id::text,
        jsonb_build_object('payment_due_at', r.payment_due_at,
                           'teacher_id', r.teacher_id, 'learner_id', r.learner_id));
    end if;
  end loop;
  return n;
end;
$$;

revoke all on function public.cancel_unpaid_sessions() from public, anon, authenticated;

create extension if not exists pg_cron;

do $$
begin
  if exists (select 1 from cron.job where jobname = 'cancel-unpaid-sessions') then
    perform cron.unschedule('cancel-unpaid-sessions');
  end if;
  perform cron.schedule('cancel-unpaid-sessions', '*/5 * * * *', 'select public.cancel_unpaid_sessions()');
end $$;

-- ---------------------------------------------------------------------
-- Verification: one row. Expected:
--   columns_exist = true, trigger_exists = true, cron_job_exists = true,
--   cron_schedule = '*/5 * * * *', job_fn_client_executable = false,
--   price_fn_client_executable = false, client_can_update_due_at = false,
--   client_can_update_cancel_reason = false, client_can_read_new_columns = true,
--   confirmed_unpaid_future_without_deadline = 0
-- ---------------------------------------------------------------------
select
  (select count(*) from information_schema.columns
    where table_schema = 'public' and table_name = 'lesson_sessions'
      and column_name in ('payment_due_at', 'cancel_reason')) = 2 as columns_exist,
  exists (select 1 from pg_trigger
           where tgname = 'trg_lesson_payment_deadline'
             and tgrelid = 'public.lesson_sessions'::regclass and not tgisinternal) as trigger_exists,
  exists (select 1 from cron.job where jobname = 'cancel-unpaid-sessions') as cron_job_exists,
  (select schedule from cron.job where jobname = 'cancel-unpaid-sessions') as cron_schedule,
  (has_function_privilege('anon', 'public.cancel_unpaid_sessions()', 'execute')
    or has_function_privilege('authenticated', 'public.cancel_unpaid_sessions()', 'execute')) as job_fn_client_executable,
  (has_function_privilege('anon', 'public.teacher_has_lesson_price(uuid)', 'execute')
    or has_function_privilege('authenticated', 'public.teacher_has_lesson_price(uuid)', 'execute')) as price_fn_client_executable,
  has_column_privilege('authenticated', 'public.lesson_sessions', 'payment_due_at', 'update') as client_can_update_due_at,
  has_column_privilege('authenticated', 'public.lesson_sessions', 'cancel_reason', 'update') as client_can_update_cancel_reason,
  (has_column_privilege('authenticated', 'public.lesson_sessions', 'payment_due_at', 'select')
    and has_column_privilege('authenticated', 'public.lesson_sessions', 'cancel_reason', 'select')) as client_can_read_new_columns,
  (select count(*) from public.lesson_sessions s
    where s.status = 'confirmed' and not s.paid and s.payment_due_at is null
      and s.session_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
      and ((s.session_date + s.session_time::time) at time zone 'Europe/Paris') - interval '15 minutes' > now()
      and public.teacher_has_lesson_price(s.teacher_id)) as confirmed_unpaid_future_without_deadline;
