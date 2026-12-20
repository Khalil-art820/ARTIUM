-- Locked flow, second round of review fixes: make the new "money needs a look"
-- reasons visible in Admin > Payments.
--
-- When Stripe refuses to take a teacher's share back (the teacher's balance can't
-- cover a reversal) or to give it back, the function parks the payment with a reason
-- in payments.last_transfer_error:
--   share_reversal_failed   a dispute opened and the share could not be reversed
--   refund_reversal_failed  a refund left more on the teacher's account than they are
--                           owed and the excess could not be reversed
--   giveback_failed         a won dispute's give-back transfer was refused
-- A payment already paid out keeps transfer_status 'transferred' (so it can never be
-- paid again) and only carries the reason, which the old 'attention' filter did not
-- list. This file re-creates admin_payments (same columns, same signature, as in
-- 20261220300000_locked_flow_reads.sql) with the 'attention' filter extended to those
-- reasons and 'payout_failed'. Nothing else changes.
--
-- Run order: after 20261220300000_locked_flow_reads.sql; no function redeploy needed
-- for it. Idempotent (drop + create).

begin;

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
                                 or p.last_transfer_error in ('reversal_failed', 'share_reversal_failed',
                                                              'refund_reversal_failed', 'giveback_failed', 'payout_failed')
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

-- Verification: expect true, true, false.
select
  pg_get_functiondef('public.admin_payments(text, int, timestamptz, uuid)'::regprocedure) like '%share_reversal_failed%' as attention_lists_new_reasons,
  has_function_privilege('authenticated', 'public.admin_payments(text, int, timestamptz, uuid)', 'execute') as authenticated_can_run,
  has_function_privilege('anon', 'public.admin_payments(text, int, timestamptz, uuid)', 'execute') as anon_can_run;
