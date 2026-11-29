-- Stage 6 of docs/international-teacher-onboarding-plan.md: the admin screens
-- for money and the DAC7 tax export (read side).
--
--   1. admin_permissions + has_admin_permission(): extra admin rights. Today
--      only 'view_tax_ids' (read tax identifiers in clear in the DAC7 export).
--      Nothing in the API can write it: the owner grants it in the SQL editor.
--   2. admin_teacher_payouts(): one row per teacher, and the first reason they
--      can't be paid (mirrors stripe-checkout / teachers_taking_payments).
--      teachers_taking_payments() also gets stripe-checkout's price check.
--   3. admin_payments(): lesson and promotion payments with filters.
--   4. admin_payment_totals(): money totals over a date range.
--
-- Every admin RPC returns nothing unless is_admin(), never returns Stripe ids
-- (charge, account, transfer) or a phone number, and is executable by signed-in
-- users only. The admin ACTIONS (release, refund, close) and the DAC7 export are
-- edge functions (admin-payment-action, admin-tax-export), not SQL.
--
-- Vocabulary: "teacher" is profiles.role 'student', "learner" is role 'learner'.
--
-- GRANTING THE TAX PERMISSION (the owner, in the SQL editor, after this
-- migration). Type YOUR OWN admin e-mail where shown; nothing is granted until
-- you do, and no one can grant it from the app:
--
--   insert into public.admin_permissions (profile_id, permission)
--   select id, 'view_tax_ids' from auth.users
--    where lower(email) = lower('TYPE-THE-ADMIN-EMAIL-HERE')
--   on conflict do nothing;
--   -- exactly one row should be inserted; 0 means the e-mail did not match.
--
-- To take it away again:
--
--   delete from public.admin_permissions
--    where permission = 'view_tax_ids'
--      and profile_id = (select id from auth.users where lower(email) = lower('TYPE-THE-ADMIN-EMAIL-HERE'));
--
-- Run this in the Supabase SQL editor, after 20261201200000. RE-RUNNABLE: the
-- table is created only if absent, policies and functions are replaced.
-- DEPLOY ORDER: this migration, then admin-payment-action and admin-tax-export.

-- ---------------------------------------------------------------------
-- 1. admin_permissions
-- ---------------------------------------------------------------------
create table if not exists public.admin_permissions (
  profile_id uuid not null references auth.users(id) on delete cascade,
  permission text not null check (permission in ('view_tax_ids')),
  granted_at timestamptz not null default now(),
  primary key (profile_id, permission)
);

alter table public.admin_permissions enable row level security;

-- Read only, own rows, admins only. No insert / update / delete grant and no
-- such policy: the service role and the SQL editor are the only writers.
revoke all on public.admin_permissions from anon, authenticated;
grant select on public.admin_permissions to authenticated;

drop policy if exists "admin permissions read own" on public.admin_permissions;
create policy "admin permissions read own" on public.admin_permissions
  for select to authenticated using (public.is_admin() and profile_id = auth.uid());

-- True only for a signed-in admin who holds the permission. The edge functions
-- call it with the caller's own JWT (auth.uid() is the caller).
create or replace function public.has_admin_permission(p text)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select public.is_admin() and exists (
    select 1 from public.admin_permissions ap
     where ap.profile_id = auth.uid() and ap.permission = p
  );
$$;

revoke all on function public.has_admin_permission(text) from public, anon;
grant execute on function public.has_admin_permission(text) to authenticated;

-- ---------------------------------------------------------------------
-- 2. admin_teacher_payouts()
-- ---------------------------------------------------------------------
-- One row per teacher who is approved, has teaching open, or has any lesson
-- payment (they may have money waiting). blocking_reason is the FIRST gate
-- that fails, in this order (same gates as stripe-checkout):
--   not_approved, teaching_closed, price_missing (teaching_price doesn't parse
--   to more than 0), where_you_work_missing (establishment or tax residence
--   country unset: what the payout profile needs), country_not_enabled
--   (establishment country not open for paid lessons), payout_profile_missing
--   (not submitted), stripe_not_started, stripe_action_needed (disabled,
--   requirements due, or onboarding begun but not finished), stripe_pending
--   (details submitted, Stripe still reviewing: payout_status 'pending' with
--   nothing due), ready.
-- waiting_* = payments scheduled / processing / held, never a disputed one
-- (share net of refunds). paid_out_cents = transferred teacher shares minus
-- what was taken back. Booleans only for the phone, SIRET and TIN: never the
-- value. where_you_work_complete still means all 3 countries are set.
create or replace function public.admin_teacher_payouts()
returns table (
  profile_id uuid,
  name text,
  approved boolean,
  teaching_open boolean,
  establishment_country text,
  country_name text,
  country_paid_enabled boolean,
  where_you_work_complete boolean,
  has_phone boolean,
  payout_profile_submitted boolean,
  legal_status text,
  additional_activity boolean,
  has_tin boolean,
  has_siret boolean,
  stripe_onboarding_status text,
  payout_status text,
  requirements_due_count integer,
  waiting_payouts integer,
  waiting_cents bigint,
  paid_out_cents bigint,
  blocking_reason text
)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  with money as (
    select p.teacher_profile_id as tid,
           count(*) filter (where p.transfer_status in ('scheduled', 'processing', 'held') and p.status <> 'disputed') as waiting_payouts,
           coalesce(sum(p.teacher_amount_cents
                        - round(p.teacher_amount_cents::numeric * p.refunded_cents / nullif(p.gross_amount_cents, 0)))
                    filter (where p.transfer_status in ('scheduled', 'processing', 'held') and p.status <> 'disputed'), 0)::bigint as waiting_cents,
           coalesce(sum(p.teacher_amount_cents) filter (where p.transfer_status in ('transferred', 'partially_reversed', 'reversed')), 0)
             - coalesce(sum(p.transfer_reversed_cents) filter (where p.transfer_status in ('transferred', 'partially_reversed', 'reversed')), 0) as paid_out_cents
      from public.payments p
     where p.kind = 'lesson'
       and p.teacher_profile_id is not null
       and p.status in ('paid', 'partially_refunded', 'disputed', 'refunded')
     group by p.teacher_profile_id
  ),
  t as (
    select pr.id, pr.name, coalesce(pr.approved, false) as approved, coalesce(pr.teaching_open, false) as teaching_open,
           c.establishment_country, k.name as country_name,
           coalesce(k.teacher_paid_lessons_enabled, false) as country_paid_enabled,
           (c.residence_country is not null and c.establishment_country is not null and c.tax_residence_country is not null) as where_you_work_complete,
           (c.establishment_country is not null and c.tax_residence_country is not null) as where_you_work_set,
           coalesce(substring(regexp_replace(pr.teaching_price::text, '[^0-9.]', '', 'g') from '^[0-9]*\.?[0-9]+')::numeric, 0) > 0 as price_ok,
           coalesce(nullif(priv.phone, '') is not null, false) as has_phone,
           (pp.submitted_at is not null) as payout_profile_submitted,
           pp.legal_status, coalesce(pp.additional_activity, false) as additional_activity,
           (tx.tin_cipher is not null) as has_tin,
           (tx.siret_cipher is not null) as has_siret,
           coalesce(a.stripe_onboarding_status, 'not_started') as stripe_onboarding_status,
           coalesce(a.payout_status, 'none') as payout_status,
           case when jsonb_typeof(a.requirements_due) = 'array' then jsonb_array_length(a.requirements_due) else 0 end as requirements_due_count,
           coalesce(m.waiting_payouts, 0)::integer as waiting_payouts,
           coalesce(m.waiting_cents, 0) as waiting_cents,
           coalesce(m.paid_out_cents, 0)::bigint as paid_out_cents
      from public.profiles pr
      left join public.teacher_compliance c on c.profile_id = pr.id
      left join public.countries k on k.iso2 = c.establishment_country
      left join public.profile_private priv on priv.id = pr.id
      left join public.teacher_payout_profile pp on pp.profile_id = pr.id
      left join public.teacher_tax_ids tx on tx.profile_id = pr.id
      left join public.teacher_payout_accounts a on a.profile_id = pr.id
      left join money m on m.tid = pr.id
     where public.is_admin()
       and pr.role = 'student'
       and (pr.approved is true or pr.teaching_open is true
            or exists (select 1 from public.payments lp where lp.teacher_profile_id = pr.id and lp.kind = 'lesson'))
  )
  select t.id, t.name, t.approved, t.teaching_open,
         t.establishment_country, t.country_name, t.country_paid_enabled,
         t.where_you_work_complete, t.has_phone,
         t.payout_profile_submitted, t.legal_status, t.additional_activity,
         t.has_tin, t.has_siret,
         t.stripe_onboarding_status, t.payout_status, t.requirements_due_count,
         t.waiting_payouts, t.waiting_cents, t.paid_out_cents,
         case
           when not t.approved then 'not_approved'
           when not t.teaching_open then 'teaching_closed'
           when not t.price_ok then 'price_missing'
           when not t.where_you_work_set then 'where_you_work_missing'
           when not t.country_paid_enabled then 'country_not_enabled'
           when not t.payout_profile_submitted then 'payout_profile_missing'
           when t.stripe_onboarding_status = 'not_started' and t.payout_status = 'none' then 'stripe_not_started'
           when t.payout_status = 'ready' then 'ready'
           when t.payout_status = 'disabled' or t.requirements_due_count > 0
                or (t.stripe_onboarding_status = 'in_progress' and t.payout_status = 'none') then 'stripe_action_needed'
           else 'stripe_pending'
         end
    from t
   order by t.name nulls last, t.id;
$$;

revoke all on function public.admin_teacher_payouts() from public, anon;
grant execute on function public.admin_teacher_payouts() to authenticated;

-- ---------------------------------------------------------------------
-- 2b. teachers_taking_payments(): add stripe-checkout's price check
-- ---------------------------------------------------------------------
-- Same signature, grants and gate as 20261130000000, plus: teaching open and a
-- teaching_price that parses to more than 0 (checkout refuses otherwise), so
-- "Pay" is never offered for a teacher checkout will turn away. The price
-- parse can't throw, whatever the column holds.
create or replace function public.teachers_taking_payments(p_ids uuid[])
returns setof uuid
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select t.profile_id
    from teacher_payout_accounts t
    join profiles pr on pr.id = t.profile_id and pr.teaching_open is true
         and coalesce(substring(regexp_replace(pr.teaching_price::text, '[^0-9.]', '', 'g') from '^[0-9]*\.?[0-9]+')::numeric, 0) > 0
    join teacher_payout_profile pp on pp.profile_id = t.profile_id and pp.submitted_at is not null
    join teacher_compliance c on c.profile_id = t.profile_id
    join countries k on k.iso2 = c.establishment_country and k.teacher_paid_lessons_enabled
   where t.payout_status = 'ready'
     and t.profile_id = any(p_ids)
     and cardinality(p_ids) <= 500;
$$;

revoke all on function public.teachers_taking_payments(uuid[]) from public, anon;
grant execute on function public.teachers_taking_payments(uuid[]) to authenticated;

-- ---------------------------------------------------------------------
-- 3. admin_payments()
-- ---------------------------------------------------------------------
-- Settled payments only (paid, partially_refunded, refunded, disputed), newest
-- first (created_at, id). Keyset paging: pass the last row's created_at as
-- p_before and its id as p_before_id (p_before_id may be omitted: then rows
-- strictly older than p_before, as before).
-- Filters:
--   attention   transfer_status held or failed, last_transfer_error
--               'reversal_failed', or status disputed
--   scheduled   transfer_status scheduled or processing
--   transferred transfer_status transferred, partially_reversed or reversed
--   refunded    status refunded or partially_refunded
--   all         everything settled
-- No charge, account or transfer ids: admins act through admin-payment-action.
-- A promotion has no teacher (teacher_* null); learner_* is the payer.
-- (The 3-argument version of an earlier draft is dropped so the name stays unambiguous.)
drop function if exists public.admin_payments(text, int, timestamptz);
create or replace function public.admin_payments(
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
  is_new_flow boolean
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
         (p.teacher_account_id is not null)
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

-- ---------------------------------------------------------------------
-- 4. admin_payment_totals(p_from, p_to)  [from, to] inclusive
-- ---------------------------------------------------------------------
-- Settled lesson and promotion payments created from p_from to p_to INCLUSIVE
-- (both are Paris calendar days). One row. Amounts in cents.
--   gross_cents / refunded_cents   lessons and promotions together
--   commission_cents               lessons only, after refunds: what learners
--                                  paid minus refunds, minus the teacher's
--                                  share after the same proportional refund
--   teacher_transferred_cents      teacher shares of payments transferred
--   teacher_reversed_cents         taken back (refunds / disputes after payout)
--   disputed_count                 payments currently disputed
--   lessons_count                  lesson payments
--   promotions_cents               promotion revenue net of refunds
create or replace function public.admin_payment_totals(p_from date, p_to date)
returns table (
  gross_cents bigint,
  refunded_cents bigint,
  commission_cents bigint,
  teacher_transferred_cents bigint,
  teacher_reversed_cents bigint,
  disputed_count bigint,
  lessons_count bigint,
  promotions_cents bigint
)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select * from (
    select coalesce(sum(p.gross_amount_cents), 0)::bigint,
           coalesce(sum(p.refunded_cents), 0)::bigint,
           coalesce(sum(p.gross_amount_cents - p.refunded_cents
                        - (p.teacher_amount_cents
                           - round(p.teacher_amount_cents::numeric * p.refunded_cents / nullif(p.gross_amount_cents, 0))))
                    filter (where p.kind = 'lesson'), 0)::bigint,
           coalesce(sum(p.teacher_amount_cents) filter (where p.kind = 'lesson'
                     and p.transfer_status in ('transferred', 'partially_reversed', 'reversed')), 0)::bigint,
           coalesce(sum(p.transfer_reversed_cents) filter (where p.kind = 'lesson'), 0)::bigint,
           count(*) filter (where p.status = 'disputed'),
           count(*) filter (where p.kind = 'lesson'),
           coalesce(sum(p.gross_amount_cents - p.refunded_cents) filter (where p.kind = 'promotion'), 0)::bigint
      from public.payments p
     where p.status in ('paid', 'partially_refunded', 'refunded', 'disputed')
       and p.created_at >= (p_from::timestamp at time zone 'Europe/Paris')
       and p.created_at < ((p_to + 1)::timestamp at time zone 'Europe/Paris')
  ) totals
  where public.is_admin();
$$;

revoke all on function public.admin_payment_totals(date, date) from public, anon;
grant execute on function public.admin_payment_totals(date, date) to authenticated;

-- ---------------------------------------------------------------------
-- Verification. Should return one row:
--   permissions_exists = true, permissions_rls = true, permissions_policies = 1,
--   permissions_anon_any_privilege = false, permissions_authenticated_can_write = false,
--   has_permission_authenticated = true, has_permission_anon = false,
--   rpc_authenticated_can_execute = 3, rpc_anon_can_execute = 0 (anon can run none),
--   rpc_empty_for_non_admin = true when run in the SQL editor (no JWT, so
--   is_admin() is false and all three RPCs return nothing),
--   permissions_fk_count = 1, taking_payments_checks_price = true,
--   grants_on_view_tax_ids = number of rows you have granted (0 until you do)
-- ---------------------------------------------------------------------
select
  to_regclass('public.admin_permissions') is not null as permissions_exists,
  coalesce((select c.relrowsecurity from pg_class c where c.oid = to_regclass('public.admin_permissions')), false) as permissions_rls,
  (select count(*) from pg_policies where schemaname = 'public' and tablename = 'admin_permissions') as permissions_policies,
  (has_any_column_privilege('anon', 'public.admin_permissions', 'select,insert,update,references')) as permissions_anon_any_privilege,
  (has_any_column_privilege('authenticated', 'public.admin_permissions', 'insert,update,references')) as permissions_authenticated_can_write,
  has_function_privilege('authenticated', 'public.has_admin_permission(text)', 'execute') as has_permission_authenticated,
  has_function_privilege('anon', 'public.has_admin_permission(text)', 'execute') as has_permission_anon,
  (has_function_privilege('authenticated', 'public.admin_teacher_payouts()', 'execute')::int
   + has_function_privilege('authenticated', 'public.admin_payments(text,int,timestamptz,uuid)', 'execute')::int
   + has_function_privilege('authenticated', 'public.admin_payment_totals(date,date)', 'execute')::int) as rpc_authenticated_can_execute,
  (has_function_privilege('anon', 'public.admin_teacher_payouts()', 'execute')::int
   + has_function_privilege('anon', 'public.admin_payments(text,int,timestamptz,uuid)', 'execute')::int
   + has_function_privilege('anon', 'public.admin_payment_totals(date,date)', 'execute')::int) as rpc_anon_can_execute,
  ((select count(*) from public.admin_teacher_payouts())
   + (select count(*) from public.admin_payments('all', 5, null))
   + (select count(*) from public.admin_payment_totals(date '2024-01-01', date '2100-01-01')) = 0) as rpc_empty_for_non_admin,
  (select count(*) from pg_constraint where conrelid = to_regclass('public.admin_permissions') and contype = 'f') as permissions_fk_count,
  pg_get_functiondef('public.teachers_taking_payments(uuid[])'::regprocedure) like '%teaching_price%' as taking_payments_checks_price,
  (select count(*) from public.admin_permissions where permission = 'view_tax_ids') as grants_on_view_tax_ids;
