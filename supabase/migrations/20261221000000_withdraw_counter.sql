-- Learner: "Withdraw my new time" on their own pending counter-proposal.
--
-- A learner who suggests another time (status 'student_proposed', original time kept in
-- details.changed_from) could not take the suggestion back: the guards refuse a learner
-- going student_proposed -> confirmed/teacher_proposed and refuse a date/time change
-- unless the new status is 'student_proposed'. Those guards STAY for every direct client
-- write. This file adds one narrow door, a SECURITY DEFINER function, and a trigger that
-- makes the "original time" it restores from impossible to forge.
--
-- Run order: after 20261220500000_locked_flow_fixes2.sql. No edge function to deploy.
-- Until it is run, the app's Withdraw button shows a polite error (Cancel is unaffected).
--
-- ---------------------------------------------------------------------
-- 1. trg_guard_counter_details: the "was" of a counter-proposal is server-made.
--
-- details is client-writable (column grant 20260902400000), for the teacher too. The app
-- writes details.changed_from itself when it counters, cancel-session prices a pending
-- counter on it, and the function below restores from it. Someone who wrote a far-away
-- changed_from straight to the API could (a) cancel a late paid lesson at full refund,
-- (b) get a lesson cancelled at 0% by planting a near time, or (c) withdraw into an
-- arbitrary time. So whenever ANY signed-in write (JWT role 'authenticated': learner or
-- teacher) leaves a row 'student_proposed', the "was" keys are recomputed here from the
-- OLD row, whatever the client sent:
--   - first counter (old status teacher_proposed / confirmed): the old date, time, status,
--     proposed_by and payment_due_at;
--   - already student_proposed (re-counter or any other write): the OLD row's own keys
--     are kept exactly (the first "was" stays; nobody but the server can change it);
--     a legacy row without them gets none.
-- Other details keys (changed_at, ...) are the client's.
-- A TEACHER may not move a row INTO 'student_proposed' at all (it is the learner's
-- state; the app never does it: only submitCounter in LessonRoom writes it): refused
-- with 'teacher_cannot_counter'. Service role / SQL editor (no JWT) are untouched.
-- The name sorts before the other guards; it does not decide who may do what
-- (guard_session_terminal still does for the learner).
-- ---------------------------------------------------------------------
create or replace function public.guard_counter_details()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
declare
  claims jsonb := nullif(current_setting('request.jwt.claims', true), '')::jsonb;
  uid uuid := nullif(claims->>'sub', '')::uuid;
  d jsonb := coalesce(new.details, '{}'::jsonb);
  k text;
begin
  if claims->>'role' is distinct from 'authenticated'
     or new.status is distinct from 'student_proposed' then
    return new;
  end if;

  if old.status is distinct from 'student_proposed' and uid is not null and uid = old.teacher_id then
    raise exception 'teacher_cannot_counter';
  end if;

  d := d - 'changed_from' - 'changed_from_status' - 'changed_from_proposed_by' - 'changed_from_payment_due_at';
  if old.status = 'student_proposed' then
    foreach k in array array['changed_from', 'changed_from_status', 'changed_from_proposed_by', 'changed_from_payment_due_at'] loop
      if coalesce(old.details, '{}'::jsonb) ? k then
        d := d || jsonb_build_object(k, old.details->k);
      end if;
    end loop;
  else
    d := d || jsonb_build_object(
      'changed_from', jsonb_build_object('date', old.session_date, 'time', old.session_time),
      'changed_from_status', old.status,
      'changed_from_proposed_by', old.proposed_by,
      'changed_from_payment_due_at', old.payment_due_at);
  end if;
  new.details := d;
  return new;
end;
$$;

revoke all on function public.guard_counter_details() from public, anon, authenticated;

drop trigger if exists trg_guard_counter_details on public.lesson_sessions;
create trigger trg_guard_counter_details
  before update on public.lesson_sessions
  for each row execute function public.guard_counter_details();

-- ---------------------------------------------------------------------
-- 1b. guard_paid_session_reschedule: same body as 20260912000000, one change: the claims
-- are read with nullif(..., '') like every later guard. Before, an empty claims setting
-- made ''::jsonb throw "invalid input syntax for type json".
-- ---------------------------------------------------------------------
create or replace function public.guard_paid_session_reschedule()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare uid uuid;
begin
  if old.paid
     and (new.session_date is distinct from old.session_date
          or new.session_time is distinct from old.session_time)
     and new.status = 'confirmed' then
    uid := nullif(nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'sub', '')::uuid;
    if uid is not null and uid = old.learner_id then
      raise exception 'A paid session''s time can only be moved as a proposal for the teacher to approve.';
    end if;
  end if;
  return new;
end $$;

-- ---------------------------------------------------------------------
-- 1c. set_lesson_payment_deadline: same body as 20261207000000, plus one early branch.
-- Going student_proposed -> confirmed on an unpaid lesson normally recomputes
-- payment_due_at (a fresh window). That would let a learner reset a running deadline by
-- countering then withdrawing. The function below puts the deadline the lesson had
-- before the counter (details.changed_from_payment_due_at, server-made by the trigger in
-- 1) into the transaction-local setting artium.withdraw_restore_due; this trigger then
-- keeps that exact value instead of recomputing. It only honours the setting for a
-- student_proposed -> confirmed update with no JWT role 'authenticated' (the function
-- blanks the claims), and the setting is blank everywhere else (PostgREST only sets
-- request.* settings; clients cannot call set_config). A BEFORE trigger's value is the
-- final one, so a follow-up UPDATE would not work (it would recompute from OLD): the
-- value must be handed over inside the same UPDATE, which is what is done.
-- ---------------------------------------------------------------------
create or replace function public.set_lesson_payment_deadline()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  claims jsonb := nullif(current_setting('request.jwt.claims', true), '')::jsonb;
  restore text := nullif(current_setting('artium.withdraw_restore_due', true), '');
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

  if restore is not null and tg_op = 'UPDATE'
     and claims->>'role' is distinct from 'authenticated'
     and old.status = 'student_proposed' then
    new.payment_due_at := case when restore = 'null' then null else restore::timestamptz end;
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
-- 2. withdraw_counter_proposal(p_session_id): put the lesson back as it was.
--
-- Caller must be the session's learner; the session must be 'student_proposed' with a
-- readable details.changed_from. The caller chooses nothing but the session: date and
-- time come from changed_from, status from details.changed_from_status (written by the
-- trigger above; legacy rows without it: 'confirmed' if paid, else 'teacher_proposed'),
-- proposed_by from details.changed_from_proposed_by (default 'teacher'). The change
-- markers (changed_from*, changed_at) are removed; other details keys stay.
--
-- Errors (the app maps these; the message IS the code):
--   not_authenticated, withdraw_not_found, withdraw_not_pending (also: the teacher
--   answered a moment ago), withdraw_no_original, withdraw_original_passed (the original
--   time has started / passed, or, for an unpaid priced lesson going back to 'confirmed',
--   starts in under 15 minutes: too late to pay), teacher_not_taking_payments (same rule
--   as guard_confirm_needs_payout, which this function would otherwise skip).
--
-- How it gets past the guards. Every guard trigger on lesson_sessions
-- (guard_session_terminal, guard_session_time, guard_paid_session_reschedule,
-- guard_confirm_needs_payout, the payment-deadline trigger's INSERT branch,
-- guard_counter_details) decides from request.jwt.claims, which PostgREST sets from the
-- verified JWT for the request's transaction. Inside the function the claims are
-- set to '{}' (not '') with set_config(..., is_local => true) for the single UPDATE, then restored. Every guard then sees role null and returns; '{}' also parses where a bare '' would not.
-- Nothing changes for any other statement: the setting is transaction-local, only code
-- running as this function can run in that window, a client can neither call
-- set_config (not exposed by PostgREST) nor skip the checks above it, and the function
-- performs every check the guards would have made (auth, ownership, status, time not
-- past, payout-account rule) plus the row lock. If the UPDATE or any trigger raises, the
-- whole transaction rolls back, claims included.
-- The triggers that are not guards still run and do the right thing:
--   set_lesson_payment_deadline: going back to unpaid 'confirmed' restores the EXACT
--     payment_due_at the lesson had before the counter (snapshotted by the trigger in 1,
--     handed over through artium.withdraw_restore_due, see 1c), so countering then
--     withdrawing can't reset a running deadline. A deadline that has meanwhile passed is
--     handled as usual by the unpaid-lesson auto-cancel job. A legacy row without the
--     snapshot gets a recomputed one (start - 24 h, or 30 min / 15 min before start when
--     under 24 h away). Going back to 'teacher_proposed' it is null (as since the counter).
--   reset_payment_window_notice: the date changed, so the "payment is open" notice is
--     re-armed for the restored date.
--   sync_release_at (after update): for a PAID lesson, payments.release_at =
--     greatest(release_at, restored start + 48 h 10 min): it can only move later, so a
--     payout is never brought forward by a withdraw. If the counter had pushed the
--     lesson later, release_at stays at that later value (the lesson is not
--     re-scheduled earlier for the teacher's payout; release-transfers uses the latest of
--     release_at, the start frozen at payment, and the live start). payments.lesson_start_at
--     is never touched. While the counter was pending release-transfers waited (status
--     not 'confirmed'); after the withdraw the lesson is 'confirmed' again and it
--     resumes normally.
-- ---------------------------------------------------------------------
create or replace function public.withdraw_counter_proposal(p_session_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_claims text := current_setting('request.jwt.claims', true);
  s public.lesson_sessions%rowtype;
  v_from jsonb;
  v_date date;
  v_time text;
  v_start timestamptz;
  v_status text;
  v_by text;
  v_priced boolean;
  v_details jsonb;
  v_due text;
begin
  if v_uid is null then
    raise exception 'not_authenticated';
  end if;

  select * into s from public.lesson_sessions where id = p_session_id for update;
  if not found or s.learner_id is distinct from v_uid then
    raise exception 'withdraw_not_found';
  end if;
  if s.status is distinct from 'student_proposed' then
    raise exception 'withdraw_not_pending';
  end if;

  v_from := s.details->'changed_from';
  if jsonb_typeof(v_from) is distinct from 'object'
     or coalesce(v_from->>'date', '') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
     or coalesce(v_from->>'time', '') !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' then
    raise exception 'withdraw_no_original';
  end if;
  begin
    v_date := (v_from->>'date')::date;
    v_time := v_from->>'time';
    v_start := (v_date + v_time::time) at time zone 'Europe/Paris';
  exception when others then
    raise exception 'withdraw_no_original';
  end;

  v_status := s.details->>'changed_from_status';
  if v_status not in ('teacher_proposed', 'confirmed') or v_status is null then
    v_status := case when s.paid then 'confirmed' else 'teacher_proposed' end;
  end if;
  v_by := s.details->>'changed_from_proposed_by';
  if v_by not in ('teacher', 'learner') or v_by is null then
    v_by := 'teacher';
  end if;

  if v_start <= now() then
    raise exception 'withdraw_original_passed';
  end if;

  if v_status = 'confirmed' and not s.paid then
    v_priced := public.teacher_has_lesson_price(s.teacher_id);
    if v_priced then
      if v_start <= now() + interval '15 minutes' then
        raise exception 'withdraw_original_passed';
      end if;
      if not exists (select 1 from public.teachers_taking_payments(array[s.teacher_id])) then
        raise exception 'teacher_not_taking_payments';
      end if;
    end if;
  end if;

  v_details := (coalesce(s.details, '{}'::jsonb) - 'changed_from' - 'changed_from_status' - 'changed_from_proposed_by' - 'changed_from_payment_due_at' - 'changed_at');

  -- Let only this one UPDATE past the client guards (see the header), then put the claims back.
  -- An unpaid lesson going back to 'confirmed' gets back the payment deadline it had (see 1c).
  if v_status = 'confirmed' and not s.paid and s.details ? 'changed_from_payment_due_at' then
    v_due := coalesce(s.details->>'changed_from_payment_due_at', 'null');
    perform set_config('artium.withdraw_restore_due', v_due, true);
  end if;
  perform set_config('request.jwt.claims', '{}', true);
  update public.lesson_sessions
     set session_date = v_date,
         session_time = v_time,
         status = v_status,
         proposed_by = v_by,
         details = v_details,
         updated_at = now()
   where id = s.id;
  perform set_config('request.jwt.claims', coalesce(nullif(v_claims, ''), '{}'), true);
  perform set_config('artium.withdraw_restore_due', '', true);

  select * into s from public.lesson_sessions where id = p_session_id;
  return jsonb_build_object(
    'session_date', s.session_date,
    'session_time', s.session_time,
    'status', s.status,
    'proposed_by', s.proposed_by,
    'payment_due_at', s.payment_due_at);
end;
$$;

revoke all on function public.withdraw_counter_proposal(uuid) from public, anon;
grant execute on function public.withdraw_counter_proposal(uuid) to authenticated;

-- ---------------------------------------------------------------------
-- Verification: one row. Expected: function_exists, authenticated_can_run,
-- counter_details_trigger, guard_fn_not_client_callable, paid_guard_uses_nullif and
-- deadline_fn_restores = true; anon_can_run = false.
-- ---------------------------------------------------------------------
select
  exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'public' and p.proname = 'withdraw_counter_proposal') as function_exists,
  has_function_privilege('authenticated', 'public.withdraw_counter_proposal(uuid)', 'execute') as authenticated_can_run,
  has_function_privilege('anon', 'public.withdraw_counter_proposal(uuid)', 'execute') as anon_can_run,
  exists (select 1 from pg_trigger where tgname = 'trg_guard_counter_details'
          and tgrelid = 'public.lesson_sessions'::regclass and not tgisinternal) as counter_details_trigger,
  not has_function_privilege('authenticated', 'public.guard_counter_details()', 'execute') as guard_fn_not_client_callable,
  pg_get_functiondef('public.guard_paid_session_reschedule()'::regprocedure) ilike '%nullif%' as paid_guard_uses_nullif,
  pg_get_functiondef('public.set_lesson_payment_deadline()'::regprocedure) ilike '%withdraw_restore_due%' as deadline_fn_restores;

-- Read-only, run separately: pending counters on PAID lessons that exist before this
-- migration. Their details were client-written and could be forged; each row's
-- changed_from should be a time the lesson really had. Fix or cancel any odd one by hand.
-- select id, teacher_id, learner_id, session_date, session_time, details
--   from public.lesson_sessions where status = 'student_proposed' and paid;
