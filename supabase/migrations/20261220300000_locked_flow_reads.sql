-- Locked flow: let the teacher's and Admin's screens see how a payment was made
-- and where its payout is.
--
-- Two read functions get four columns APPENDED (existing columns, order, filters
-- and access rules unchanged, so today's screens keep working):
--   my_lesson_payouts()  + charge_flow, payout_status, payout_arrival_at
--   admin_payments(...)  + charge_flow, payout_status, payout_arrival_at, payout_failure_code
-- charge_flow 'locked' = the teacher's share sits in the teacher's own Stripe
-- account until release; transfer_status 'transferred' then means "paid out to the
-- teacher's bank" and payout_status follows Stripe's payout (pending, in_transit,
-- paid, failed, canceled).
--
-- A function's result columns can't be changed in place, so each is dropped and
-- re-created in the same transaction, with the same grants as before.
--
-- Run order: after 20261220000000_locked_flow.sql (the columns come from it).
-- No function deploy needed; deploy the app after (it reads the new columns and
-- ignores them when missing).

begin;

drop function if exists public.my_lesson_payouts();

create function public.my_lesson_payouts()
returns table (
  session_id uuid,
  session_date date,
  session_time text,
  gross_amount_cents integer,
  teacher_amount_cents integer,
  transfer_status text,
  transferred_at timestamptz,
  release_at timestamptz,
  transfer_reversed_cents integer,
  payment_status text,
  refunded_cents integer,
  charge_flow text,
  payout_status text,
  payout_arrival_at timestamptz
)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select p.lesson_session_id, s.session_date, s.session_time,
         p.gross_amount_cents, p.teacher_amount_cents, p.transfer_status,
         p.transferred_at, p.release_at, p.transfer_reversed_cents,
         p.status, p.refunded_cents,
         p.charge_flow, p.payout_status, p.payout_arrival_at
    from public.payments p
    left join public.lesson_sessions s on s.id = p.lesson_session_id
   where p.teacher_profile_id = auth.uid()
     and p.kind = 'lesson'
     and p.status in ('paid', 'partially_refunded', 'disputed', 'refunded')
   order by s.session_date desc nulls last, s.session_time desc nulls last, p.created_at desc;
$$;

revoke all on function public.my_lesson_payouts() from public, anon;
grant execute on function public.my_lesson_payouts() to authenticated;

drop function if exists public.admin_payments(text, int, timestamptz, uuid);

create function public.admin_payments(
  p_filter text default 'attention',
  p_limit int default 200,
  p_before timestamptz default null,
  p_before_id uuid default null
)
returns table (
  id uuid,
  kind text,
  created_at timestamptz,
  status text,
  transfer_status text,
  last_transfer_error text,
  gross_amount_cents integer,
  commission_cents integer,
  teacher_amount_cents integer,
  refunded_cents integer,
  transfer_reversed_cents integer,
  release_at timestamptz,
  transferred_at timestamptz,
  session_date date,
  session_time text,
  teacher_id uuid,
  teacher_name text,
  learner_id uuid,
  learner_name text,
  is_new_flow boolean,
  charge_flow text,
  payout_status text,
  payout_arrival_at timestamptz,
  payout_failure_code text
)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select p.id, p.kind, p.created_at, p.status, p.transfer_status, p.last_transfer_error,
         p.gross_amount_cents, p.commission_cents, p.teacher_amount_cents,
         p.refunded_cents, p.transfer_reversed_cents,
         p.release_at, p.transferred_at, s.session_date, s.session_time,
         p.teacher_profile_id, tp.name, p.payer_user_id, lp.name,
         (p.teacher_account_id is not null),
         p.charge_flow, p.payout_status, p.payout_arrival_at, p.payout_failure_code
    from public.payments p
    left join public.lesson_sessions s on s.id = p.lesson_session_id
    left join public.profiles tp on tp.id = p.teacher_profile_id
    left join public.profiles lp on lp.id = p.payer_user_id
   where public.is_admin()
     and p.status in ('paid', 'partially_refunded', 'refunded', 'disputed')
     and (p_before is null
          or case when p_before_id is null then p.created_at < p_before
                  else (p.created_at, p.id) < (p_before, p_before_id) end)
     and case coalesce(p_filter, 'attention')
           when 'attention' then p.transfer_status in ('held', 'failed')
                                 or p.last_transfer_error = 'reversal_failed'
                                 or p.status = 'disputed'
           when 'scheduled' then p.transfer_status in ('scheduled', 'processing')
           when 'transferred' then p.transfer_status in ('transferred', 'partially_reversed', 'reversed')
           when 'refunded' then p.status in ('refunded', 'partially_refunded')
           when 'all' then true
           else false
         end
   order by p.created_at desc, p.id desc
   limit greatest(1, least(coalesce(p_limit, 200), 500));
$$;

revoke all on function public.admin_payments(text, int, timestamptz, uuid) from public, anon;
grant execute on function public.admin_payments(text, int, timestamptz, uuid) to authenticated;

commit;

-- Verification: both functions exist with the new last columns, signed-in users
-- can execute them, anonymous visitors can't (expect true, true, false, false).
select
  (select string_agg(a, ',') from unnest((select proargnames from pg_proc where proname = 'my_lesson_payouts' and pronamespace = 'public'::regnamespace)) a) as my_lesson_payouts_columns,
  has_function_privilege('authenticated', 'public.my_lesson_payouts()', 'execute') as payouts_rpc_authenticated,
  has_function_privilege('authenticated', 'public.admin_payments(text, int, timestamptz, uuid)', 'execute') as admin_payments_authenticated,
  has_function_privilege('anon', 'public.my_lesson_payouts()', 'execute') as payouts_rpc_anon,
  has_function_privilege('anon', 'public.admin_payments(text, int, timestamptz, uuid)', 'execute') as admin_payments_anon;
