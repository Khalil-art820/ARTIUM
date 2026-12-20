-- The "locked" payment flow (destination charges + manual payouts), behind a switch.
--
-- Today a lesson is a plain charge on Artium's account and release-transfers
-- sends the teacher's share 48 h 10 min after the lesson starts. The locked flow
-- charges the learner with a destination charge: the teacher's share lands at
-- once on the teacher's own Stripe balance, where manual payouts keep it locked
-- until Artium releases it. A student can pay only from window_days (30) before
-- the lesson, because Stripe requires manual-payout funds to be paid out within
-- 90 days.
--
-- This file only adds what the functions need. NOTHING changes in behaviour
-- until the platform_settings row 'charge_flow' is set to {"mode":"locked"}.
--
-- Run order (important):
--   1. Run this file in the SQL editor FIRST. stripe-checkout, stripe-webhook and
--      release-transfers (the new versions) read payments.charge_flow and
--      lesson_sessions.payment_window_notified_at; deployed before this file they
--      would fail on the missing columns (release-transfers would stop paying).
--   2. Then deploy: stripe-webhook, release-transfers, stripe-checkout,
--      stripe-connect-onboard, admin-payment-action (the last two are independent).
--   3. To go live with the locked flow (later, on purpose): admin-payment-action
--      set_payout_schedule 'manual' for the existing teacher accounts, then
--        update public.platform_settings
--           set value = '{"mode":"locked","window_days":30}'::jsonb
--         where key = 'charge_flow';
--      Back to today's flow: set "mode":"separate". Payments already made keep the
--      flow they were paid in (payments.charge_flow).
--
-- Idempotent: safe to run twice.

-- ---------------------------------------------------------------------
-- 1. payments.charge_flow: the flow a payment was PAID in, fixed at checkout.
--    Every existing row is 'separate' (the old destination-charge rows from
--    before Stage 5 are 'separate' too: they are told apart, as before, by
--    teacher_account_id being null). A 'locked' row always has teacher_account_id.
-- ---------------------------------------------------------------------
alter table public.payments
  add column if not exists charge_flow text not null default 'separate';

alter table public.payments drop constraint if exists payments_charge_flow_check;
alter table public.payments add constraint payments_charge_flow_check
  check (charge_flow in ('separate', 'locked'));

-- ---------------------------------------------------------------------
-- 2. Payout tracking for the release step (a later piece of work): the Stripe
--    payout that moves a locked payment's share from the teacher's Stripe
--    balance to their bank. Written by the service role only.
--      payout_id           Stripe payout id (po_...), created on the CONNECTED account
--      payout_status       null (none yet) | pending | in_transit | paid | failed | canceled
--                          (Stripe's own payout statuses)
--      payout_arrival_at   Stripe's arrival_date for it
--      payout_failure_code Stripe's failure_code when it failed (an internal code,
--                          never shown to users)
--    transfer_status is NOT extended: for a locked row the destination transfer
--    already exists from the charge (transfer_id), so 'scheduled' keeps meaning
--    "waiting for release_at", 'held' keeps meaning "an admin must look", and
--    'transferred' can mean "released and payout created" (payout_status then says
--    how far the bank transfer is). The existing check list already covers it.
-- ---------------------------------------------------------------------
alter table public.payments add column if not exists payout_id text;
alter table public.payments add column if not exists payout_status text;
alter table public.payments add column if not exists payout_arrival_at timestamptz;
alter table public.payments add column if not exists payout_failure_code text;

alter table public.payments drop constraint if exists payments_payout_status_check;
alter table public.payments add constraint payments_payout_status_check
  check (payout_status is null
         or payout_status in ('pending', 'in_transit', 'paid', 'failed', 'canceled'));

-- Grants: payments is on column-level SELECT grants for clients
-- (20261130000000_stage5_transfers.sql) and clients have no INSERT / UPDATE at
-- all, so the five new columns are unreadable and unwritable for clients without
-- any statement here, exactly like charge_id and teacher_account_id. Do NOT add
-- them to a client grant; the verification below checks it.

-- ---------------------------------------------------------------------
-- 3. The switch. platform_settings is service-role only except the commission
--    row (admins), so clients can neither read nor change 'charge_flow'.
--    on conflict do nothing: re-running never resets a switch that was flipped.
-- ---------------------------------------------------------------------
insert into public.platform_settings (key, value)
values ('charge_flow', '{"mode":"separate","window_days":30}'::jsonb)
on conflict (key) do nothing;

-- ---------------------------------------------------------------------
-- 4. lesson_sessions.payment_window_notified_at: set when the learner has been
--    told that payment is open for a lesson accepted further ahead than the
--    window (release-transfers sends the message, locked mode only).
--    Not in the authenticated UPDATE grant (20260902400000), so clients can read
--    it (table-level SELECT + RLS) but never update it. INSERT is table-level, so
--    the trigger below nulls it for client inserts; and a change of date or time
--    clears it, so the new date gets its own notice.
-- ---------------------------------------------------------------------
alter table public.lesson_sessions
  add column if not exists payment_window_notified_at timestamptz;

create or replace function public.reset_payment_window_notice()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
declare
  claims jsonb := nullif(current_setting('request.jwt.claims', true), '')::jsonb;
begin
  if tg_op = 'INSERT' then
    if claims->>'role' = 'authenticated' then
      new.payment_window_notified_at := null;
    end if;
  elsif new.session_date is distinct from old.session_date
     or new.session_time is distinct from old.session_time then
    new.payment_window_notified_at := null;
  end if;
  return new;
end;
$$;

revoke all on function public.reset_payment_window_notice() from public, anon, authenticated;

drop trigger if exists trg_payment_window_notice on public.lesson_sessions;
create trigger trg_payment_window_notice
  before insert or update on public.lesson_sessions
  for each row execute function public.reset_payment_window_notice();

-- ---------------------------------------------------------------------
-- Verification: one row. Expected:
--   charge_flow_column = true, charge_flow_default = 'separate',
--   locked_rows = 0 (nothing is locked until the switch is flipped),
--   payout_columns = 4, switch_row = {"mode": "separate", "window_days": 30}
--     (or whatever you set it to since),
--   notice_column = true, notice_trigger = true,
--   client_can_read_charge_flow = false, client_can_update_charge_flow = false,
--   client_can_read_payout_columns = false, client_can_update_notice = false,
--   client_can_read_notice = true, notice_fn_client_executable = false
-- ---------------------------------------------------------------------
select
  exists (select 1 from information_schema.columns
           where table_schema = 'public' and table_name = 'payments' and column_name = 'charge_flow') as charge_flow_column,
  (select column_default from information_schema.columns
    where table_schema = 'public' and table_name = 'payments' and column_name = 'charge_flow') as charge_flow_default,
  (select count(*) from public.payments where charge_flow = 'locked') as locked_rows,
  (select count(*) from information_schema.columns
    where table_schema = 'public' and table_name = 'payments'
      and column_name in ('payout_id', 'payout_status', 'payout_arrival_at', 'payout_failure_code')) as payout_columns,
  (select value from public.platform_settings where key = 'charge_flow') as switch_row,
  exists (select 1 from information_schema.columns
           where table_schema = 'public' and table_name = 'lesson_sessions' and column_name = 'payment_window_notified_at') as notice_column,
  exists (select 1 from pg_trigger
           where tgname = 'trg_payment_window_notice'
             and tgrelid = 'public.lesson_sessions'::regclass and not tgisinternal) as notice_trigger,
  has_column_privilege('authenticated', 'public.payments', 'charge_flow', 'select') as client_can_read_charge_flow,
  has_column_privilege('authenticated', 'public.payments', 'charge_flow', 'update') as client_can_update_charge_flow,
  (has_column_privilege('authenticated', 'public.payments', 'payout_id', 'select')
    or has_column_privilege('authenticated', 'public.payments', 'payout_status', 'select')
    or has_column_privilege('authenticated', 'public.payments', 'payout_arrival_at', 'select')
    or has_column_privilege('authenticated', 'public.payments', 'payout_failure_code', 'select')) as client_can_read_payout_columns,
  has_column_privilege('authenticated', 'public.lesson_sessions', 'payment_window_notified_at', 'update') as client_can_update_notice,
  has_column_privilege('authenticated', 'public.lesson_sessions', 'payment_window_notified_at', 'select') as client_can_read_notice,
  (has_function_privilege('anon', 'public.reset_payment_window_notice()', 'execute')
    or has_function_privilege('authenticated', 'public.reset_payment_window_notice()', 'execute')) as notice_fn_client_executable;
