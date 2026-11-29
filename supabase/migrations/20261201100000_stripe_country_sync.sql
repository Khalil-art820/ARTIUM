-- Owner decision 2026-11-29: which countries' teachers can be paid comes from
-- Stripe's API, not from people or a list in the code.
--
--   1. countries.stripe_connect_supported is now Stripe-managed. The
--      sync-stripe-countries edge function (service role) sets it from
--      GET /v1/country_specs/FR -> supported_transfer_countries (plus FR).
--      A signed-in caller (an admin through the API) can still send the column,
--      but the database silently keeps the old value. The service role and the
--      SQL editor (no JWT claims) can change it. Implemented inside
--      countries_derive, so it always runs before teacher_paid_lessons_enabled
--      is derived from it (trigger order can't get it wrong).
--   2. platform_settings row 'stripe_countries_sync' holds the last sync result:
--        { synced_at, platform_country, count, countries: [...],
--          status: 'ok' | 'suspicious' | 'error', added: [...], removed: [...],
--          reason?, unknown?: [...] }
--      Admins can read it; nobody can write it through the API (the existing
--      update policy is limited to the commission key). The function creates
--      the row on its first run; until then the app should read "never synced".
--   3. pg_cron job 'sync-stripe-countries', every day 03:30 UTC, calling the
--      edge function with the SAME Vault secret as release-transfers
--      ('release_transfers_secret', checked by check_release_secret()).
--      Needs sync-stripe-countries deployed with --no-verify-jwt.
--
-- The rule stays: teacher_paid_lessons_enabled = teacher_status 'ENABLED' AND
-- stripe_connect_supported. Stripe decides the second half, the admin the first.
--
-- Run this in the Supabase SQL editor, AFTER 20261201000000. RE-RUNNABLE: the
-- function and policy are replaced, the job is unscheduled and scheduled again,
-- and the self-test below leaves no trace (it is rolled back).

-- ---------------------------------------------------------------------
-- 1. countries_derive: stripe_connect_supported is Stripe-managed
-- ---------------------------------------------------------------------
create or replace function public.countries_derive()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  claims jsonb := nullif(current_setting('request.jwt.claims', true), '')::jsonb;
begin
  if tg_op = 'UPDATE' then
    new.iso2 := old.iso2;
    new.name := old.name;
    -- Signed-in clients (JWT role 'authenticated', same detection as
    -- guard_session_time) can't change the Stripe-managed flag: the old value
    -- is kept, so a form that sends the whole row back doesn't fail. The
    -- service role and the SQL editor pass through.
    if claims->>'role' is not distinct from 'authenticated' then
      new.stripe_connect_supported := old.stripe_connect_supported;
    end if;
  end if;

  new.learner_registration_enabled := new.learner_status in ('ENABLED', 'PAYMENT_RESTRICTED');
  new.learner_payment_enabled := new.learner_status = 'ENABLED';
  -- Paid lessons need the country open for teachers AND payouts allowed.
  new.teacher_paid_lessons_enabled :=
    new.teacher_status = 'ENABLED' and coalesce(new.stripe_connect_supported, false);
  if new.teacher_status = 'DISABLED' then
    new.teacher_registration_enabled := false;
  elsif tg_op = 'UPDATE' and old.teacher_status = 'DISABLED' then
    -- Leaving DISABLED re-opens registration. Otherwise the forced false
    -- above would stick and a re-enabled country would stay closed until
    -- someone also flipped the toggle by hand.
    new.teacher_registration_enabled := true;
  end if;

  new.updated_at := now();
  new.updated_by := auth.uid();
  return new;
end;
$$;

revoke all on function public.countries_derive() from public, anon, authenticated;

-- ---------------------------------------------------------------------
-- 2. platform_settings: admins read the sync result
-- ---------------------------------------------------------------------
-- A second SELECT policy limited to this key (policies are OR-ed with the
-- commission one). The update policy still only covers the commission key, so
-- the sync row can't be written through the API; anon has no grant at all.
drop policy if exists "stripe countries sync admin read" on public.platform_settings;
create policy "stripe countries sync admin read" on public.platform_settings
  for select to authenticated
  using (public.is_admin() and key = 'stripe_countries_sync');

-- ---------------------------------------------------------------------
-- 3. Daily job
-- ---------------------------------------------------------------------
-- pg_cron, pg_net and the Vault secret come from 20261130000000.
do $sched$
begin
  if exists (select 1 from cron.job where jobname = 'sync-stripe-countries') then
    perform cron.unschedule('sync-stripe-countries');
  end if;
  perform cron.schedule(
    'sync-stripe-countries',
    '30 3 * * *',
    $job$
    select net.http_post(
      url := 'https://scvqmntiquczlvfqtvmg.supabase.co/functions/v1/sync-stripe-countries',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'release_transfers_secret')
      ),
      body := '{}'::jsonb,
      timeout_milliseconds := 30000
    );
    $job$
  );
end
$sched$;

-- ---------------------------------------------------------------------
-- Self-test (rolled back, leaves nothing behind; aborts the migration if the
-- guard does not behave). Flips Afghanistan's flag twice inside a block that
-- always raises at the end: once as a signed-in client (must be ignored), once
-- as the editor (must stick).
-- ---------------------------------------------------------------------
do $selftest$
declare
  before_val boolean;
  as_client boolean;
  as_editor boolean;
begin
  select stripe_connect_supported into before_val from public.countries where iso2 = 'AF';
  begin
    perform set_config('request.jwt.claims', '{"role":"authenticated"}', true);
    update public.countries set stripe_connect_supported = not before_val where iso2 = 'AF';
    select stripe_connect_supported into as_client from public.countries where iso2 = 'AF';

    perform set_config('request.jwt.claims', '', true);
    update public.countries set stripe_connect_supported = not before_val where iso2 = 'AF';
    select stripe_connect_supported into as_editor from public.countries where iso2 = 'AF';

    raise exception 'selftest_rollback';
  exception when raise_exception then
    null; -- rolls back the two updates, their audit rows and the claims setting
  end;
  if as_client is distinct from before_val or as_editor is distinct from (not before_val) then
    raise exception 'stripe_connect_supported guard self-test failed (client kept: %, editor changed: %)',
      as_client is not distinct from before_val, as_editor is not distinct from (not before_val);
  end if;
end
$selftest$;

-- ---------------------------------------------------------------------
-- Verification. Should return one row, every column as listed:
--   guard_in_function = true, paid_rule_kept = true,
--   derive_trigger = true, job_exists = true, job_schedule = '30 3 * * *',
--   secret_exists = true, read_policy = true, write_policy_commission_only = true,
--   anon_has_select = false, anon_can_read_sync_row = false,
--   sync_row_exists = false until the first sync (then true),
--   inconsistent_rows = 0
-- ---------------------------------------------------------------------
select
  pg_get_functiondef('public.countries_derive()'::regprocedure) like '%new.stripe_connect_supported := old.stripe_connect_supported%' as guard_in_function,
  pg_get_functiondef('public.countries_derive()'::regprocedure) like '%new.teacher_status = ''ENABLED'' and coalesce(new.stripe_connect_supported, false)%' as paid_rule_kept,
  exists (select 1 from pg_trigger
           where tgname = 'countries_derive' and tgrelid = 'public.countries'::regclass and not tgisinternal) as derive_trigger,
  exists (select 1 from cron.job where jobname = 'sync-stripe-countries') as job_exists,
  (select schedule from cron.job where jobname = 'sync-stripe-countries') as job_schedule,
  exists (select 1 from vault.secrets where name = 'release_transfers_secret') as secret_exists,
  exists (select 1 from pg_policies
           where schemaname = 'public' and tablename = 'platform_settings'
             and policyname = 'stripe countries sync admin read'
             and cmd = 'SELECT' and qual like '%is_admin()%' and qual like '%stripe_countries_sync%') as read_policy,
  not exists (select 1 from pg_policies
               where schemaname = 'public' and tablename = 'platform_settings'
                 and cmd in ('UPDATE', 'INSERT', 'DELETE', 'ALL')
                 and qual not like '%artium_commission_rate%') as write_policy_commission_only,
  has_table_privilege('anon', 'public.platform_settings', 'select') as anon_has_select,
  (has_table_privilege('anon', 'public.platform_settings', 'select')
     or exists (select 1 from pg_policies
                 where schemaname = 'public' and tablename = 'platform_settings'
                   and 'anon' = any(roles))) as anon_can_read_sync_row,
  exists (select 1 from public.platform_settings where key = 'stripe_countries_sync') as sync_row_exists,
  (select count(*) from public.countries
    where teacher_paid_lessons_enabled is distinct from
          (teacher_status = 'ENABLED' and coalesce(stripe_connect_supported, false))) as inconsistent_rows;
