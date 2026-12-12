-- A paid lesson can only be confirmed while its teacher can receive the money.
--
-- Owner, 2026-12-12. Until now a teacher could approve a learner's proposed
-- time (student_proposed -> confirmed) without a payment account: the lesson
-- then waited for a payment the learner could not make, until the pay-by job
-- (cancel_unpaid_sessions) cancelled it. The app already locks the teacher's
-- Accept, and the learner's Accept & pay, in that case; this makes the
-- database refuse it too, whatever client sends it.
--
-- For signed-in clients only (JWT role 'authenticated', same detection as
-- guard_session_time and set_lesson_payment_deadline): the service role, the
-- Stripe webhook, the cron jobs and the SQL editor pass through.
--
-- Refused with 'teacher_not_taking_payments' when a row BECOMES 'confirmed'
-- (an insert, or a status changed to it), is not paid, and its teacher charges
-- for lessons (teacher_has_lesson_price) but is not returned by
-- teachers_taking_payments() — the same gate the Pay button and stripe-checkout
-- use (payout account ready, payout profile submitted, country open for paid
-- lessons, teaching open with a price). Either party is refused: a learner's
-- Accept & pay would confirm a lesson they could not pay either.
--
-- Untouched: rows already 'confirmed' (including the ones confirmed before
-- this file), paid rows (a rescheduled paid lesson being re-confirmed), and
-- free lessons.
--
-- Named trg_lesson_payout_guard so it fires last among the BEFORE triggers on
-- lesson_sessions (after trg_lesson_payment_deadline, alphabetical order): it
-- judges the final status, after trg_guard_session_time may have changed it.
--
-- Run order: this file only. No column changes, no edge function to deploy.

create or replace function public.guard_confirm_needs_payout()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  claims jsonb := nullif(current_setting('request.jwt.claims', true), '')::jsonb;
begin
  if claims->>'role' is distinct from 'authenticated' then
    return new;
  end if;

  if new.status is distinct from 'confirmed' or new.paid then
    return new;
  end if;

  -- Only the moment it becomes confirmed (OLD is only read on an update).
  if tg_op = 'UPDATE' then
    if old.status = 'confirmed' then
      return new;
    end if;
  end if;

  if not public.teacher_has_lesson_price(new.teacher_id) then
    return new;
  end if;

  if exists (select 1 from public.teachers_taking_payments(array[new.teacher_id])) then
    return new;
  end if;

  raise exception 'teacher_not_taking_payments';
end;
$$;

revoke all on function public.guard_confirm_needs_payout() from public, anon, authenticated;

drop trigger if exists trg_lesson_payout_guard on public.lesson_sessions;
create trigger trg_lesson_payout_guard
  before insert or update on public.lesson_sessions
  for each row execute function public.guard_confirm_needs_payout();

-- Should return one row: function_exists = true, trigger_exists = true.
select
  exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'public' and p.proname = 'guard_confirm_needs_payout') as function_exists,
  exists (select 1 from pg_trigger
          where tgname = 'trg_lesson_payout_guard'
            and tgrelid = 'public.lesson_sessions'::regclass and not tgisinternal) as trigger_exists;
