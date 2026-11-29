-- Stage 5 of docs/international-teacher-onboarding-plan.md: separate charges
-- and transfers. The learner pays Artium's own Stripe balance; the teacher's
-- share is transferred automatically 3 hours after the lesson's START time
-- (lessons have no length), by the release-transfers edge function, which a
-- pg_cron job calls every minute.
--
--   1. payments: transfer tracking columns (transfer_status, release_at, ...)
--      and a backfill: lesson payments made under the old destination-charge
--      flow are 'not_applicable' (the teacher was paid at booking).
--      Column-level read grants so a learner can never read charge / account /
--      transfer ids or internal error codes.
--   2. teacher_payout_profile.additional_activity, stored by
--      save_payout_profile_tx and returned by my_payout_profile.
--   3. Commission admin: RLS for platform_settings (artium_commission_rate)
--      and commission_overrides, rate range 0..0.5, one override per scope,
--      every change written to admin_audit_log.
--   4. Scheduler: pg_cron + pg_net, a random secret generated in SQL and kept
--      in Vault, check_release_secret(), and the 'release-transfers' job.
--   5. my_lesson_payouts(): the teacher's own payout rows.
--   6. Teachers can't control the payout clock: guard_session_time (no start in
--      the past; a teacher moving a paid session sends it back to the learner
--      to confirm), release_at can only move later, and 'HH:MM' times enforced.
--
-- Vocabulary: "teacher" is profiles.role 'student', "learner" is role 'learner'.
--
-- Run this in the Supabase SQL editor, after 20261129000000. RE-RUNNABLE: every
-- statement is idempotent; the secret is created only if absent, the job is
-- unscheduled and scheduled again, the backfill only touches rows still 'none'.
--
-- DEPLOY ORDER: this migration, then stripe-webhook, cancel-session,
-- report-no-show, release-transfers (--no-verify-jwt) and save-payout-profile,
-- and stripe-checkout LAST. Checkout is what starts new-flow payments, so
-- everything that settles, refunds and pays them must be live before the first
-- one can exist.
--
-- Before running, if the commission tables were edited by hand, check:
--   select * from public.platform_settings where key = 'artium_commission_rate';  -- rate within 0..0.5
--   select * from public.commission_overrides;                                    -- rate within 0..0.5, no duplicate scope

-- ---------------------------------------------------------------------
-- 1. payments
-- ---------------------------------------------------------------------
-- commission_cents and teacher_amount_cents already exist (20260901000000)
-- and are filled at checkout, as before.
--
-- transfer_status:
--   none               no transfer expected yet (pending payment, promotion)
--   not_applicable     no transfer will ever happen: old destination-charge
--                      payment, or fully refunded BEFORE the transfer
--   scheduled          paid; release-transfers will pay it once release_at passes
--   processing         claimed by release-transfers right now
--   transferred        teacher's share sent
--   partially_reversed part of the transfer was taken back (refund after payout)
--   reversed           the whole transfer was taken back (full refund or dispute
--                      after payout)
--   held               a dispute is open, or an admin must look at it
--   failed             5 transfer attempts failed; an admin retries by setting
--                      transfer_status = 'scheduled' and transfer_attempts = 0
alter table public.payments add column if not exists transfer_status text not null default 'none';
alter table public.payments add column if not exists teacher_account_id text;
alter table public.payments add column if not exists charge_id text;
alter table public.payments add column if not exists release_at timestamptz;
alter table public.payments add column if not exists transfer_id text;
alter table public.payments add column if not exists transferred_at timestamptz;
alter table public.payments add column if not exists transfer_reversed_cents integer not null default 0;
alter table public.payments add column if not exists transfer_attempts integer not null default 0;
-- Internal codes only ('stripe_balance_insufficient', 'transfer_error', ...).
-- Never Stripe's own text, never shown to users.
alter table public.payments add column if not exists last_transfer_error text;
-- The lesson's start instant when payment was scheduled, never moved later by a
-- reschedule: the earliest the teacher can ever be paid is this + 3 hours.
alter table public.payments add column if not exists lesson_start_at timestamptz;
-- Retries of a failed transfer REVERSAL (release-transfers sweeps these).
alter table public.payments add column if not exists reversal_attempts integer not null default 0;

alter table public.payments drop constraint if exists payments_transfer_status_check;
alter table public.payments add constraint payments_transfer_status_check
  check (transfer_status in ('none', 'not_applicable', 'scheduled', 'processing', 'transferred',
                             'partially_reversed', 'reversed', 'held', 'failed'));

-- Old flow = no teacher_account_id (it is only ever set by the new checkout).
update public.payments
   set transfer_status = 'not_applicable'
 where transfer_status = 'none'
   and kind = 'lesson'
   and teacher_account_id is null
   and status in ('paid', 'partially_refunded', 'disputed');

create index if not exists payments_transfer_status_release_idx
  on public.payments (transfer_status, release_at);

-- A learner (payer) can read their own rows, and so can the teacher; those
-- policies are row-level only, so every column was readable, including the
-- new charge_id / teacher_account_id / transfer_id. Move to column grants:
-- the columns the app already reads, plus the four transfer fields a teacher
-- needs. FUTURE COLUMNS need an explicit grant to be visible to members.
-- The service role is unaffected. Nothing in src/ selects '*' from payments.
revoke all on public.payments from anon, authenticated;
grant select (id, checkout_session_id, payment_intent_id, payer_user_id, teacher_profile_id,
              kind, currency, gross_amount_cents, commission_cents, teacher_amount_cents,
              stripe_fee_cents, status, created_at, updated_at, lesson_session_id,
              refunded_cents, transfer_status, release_at, transferred_at,
              transfer_reversed_cents)
  on public.payments to authenticated;

-- When a paid session is moved, the release time may only move LATER, never
-- earlier: a reschedule can delay a payout, not bring it forward. Paris wall
-- clock, same rule as the edge functions. Never blocks the session update: a
-- malformed time just leaves release_at alone (release-transfers also
-- re-reads the live start before every transfer).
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
               ((new.session_date + new.session_time::time) at time zone 'Europe/Paris') + interval '3 hours'),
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
  after update of session_date, session_time on public.lesson_sessions
  for each row execute function public.sync_release_at();

-- The teacher must not control the payout clock. Teachers can update
-- session_date / session_time / status on their sessions, so without this a
-- teacher could move a paid session into the past (paid on the next cron
-- run), into the learner's late-cancel window, or confirm a session on the
-- learner's behalf. For signed-in clients only (JWT role 'authenticated', same
-- detection as guard_session_terminal; the service role and the SQL editor
-- pass through):
--   * a TEACHER never confirms a session by themselves: a new row must be
--     'teacher_proposed', and 'confirmed' is only allowed from 'student_proposed'
--     (approving the learner's counter) or when it already is 'confirmed'
--     ('teacher_cannot_confirm');
--   * a TEACHER moving a PAID session to a start less than 24 hours away is
--     refused ('reschedule_too_close'): they could otherwise push the learner into
--     the late-cancel refund tiers (cancelling is always a full refund for them);
--   * any caller: a new or changed start in the past is refused
--     ('session_in_past'), and so is a malformed time ('invalid_session_time');
--   * on a PAID session a TEACHER changing the date or time always lands on
--     'teacher_proposed': the learner has to confirm the new time again;
--   * a LEARNER can't move a paid session that has already started
--     ('session_already_started').
-- The other learner rules stay in guard_session_terminal /
-- guard_paid_session_reschedule. Name sorts after trg_guard_session_terminal.
create or replace function public.guard_session_time()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
declare
  claims jsonb := nullif(current_setting('request.jwt.claims', true), '')::jsonb;
  uid uuid := nullif(claims->>'sub', '')::uuid;
  start_at timestamptz;
  moved boolean;
  is_paid boolean := false;
  is_teacher boolean;
begin
  if claims->>'role' is distinct from 'authenticated' then
    return new;
  end if;

  is_teacher := uid is not null and uid = new.teacher_id;

  -- A teacher can't confirm on their own.
  if is_teacher then
    if tg_op = 'INSERT' then
      if new.status is distinct from 'teacher_proposed' then
        raise exception 'teacher_cannot_confirm';
      end if;
    elsif new.status = 'confirmed' and old.status not in ('student_proposed', 'confirmed') then
      raise exception 'teacher_cannot_confirm';
    end if;
  end if;

  moved := tg_op = 'INSERT'
    or new.session_date is distinct from old.session_date
    or new.session_time is distinct from old.session_time;
  if not moved then
    return new;
  end if;

  if tg_op = 'UPDATE' then
    is_paid := old.paid or exists (
      select 1 from public.payments p
       where p.lesson_session_id = old.id
         and p.status in ('paid', 'partially_refunded', 'disputed'));
  end if;

  -- A learner can't move a paid session that has already started (the lesson
  -- happened, or was missed: a no-show report is the way to dispute it). Also
  -- stops a late counter-proposal from freezing the teacher's payout.
  if is_paid and uid is not null and uid = old.learner_id then
    begin
      if ((old.session_date + old.session_time::time) at time zone 'Europe/Paris') < now() then
        raise exception 'session_already_started';
      end if;
    exception when invalid_text_representation or datetime_field_overflow or invalid_datetime_format then
      null; -- unreadable old time: fall through, the new-time checks below decide
    end;
  end if;

  begin
    start_at := (new.session_date + new.session_time::time) at time zone 'Europe/Paris';
  exception when others then
    raise exception 'invalid_session_time';
  end;
  if start_at is null then
    raise exception 'invalid_session_time';
  end if;
  if start_at < now() then
    raise exception 'session_in_past';
  end if;

  if is_paid and is_teacher then
    if start_at < now() + interval '24 hours' then
      raise exception 'reschedule_too_close';
    end if;
    new.status := 'teacher_proposed';
  end if;
  return new;
end;
$$;

revoke all on function public.guard_session_time() from public, anon, authenticated;

drop trigger if exists trg_guard_session_time on public.lesson_sessions;
create trigger trg_guard_session_time
  before insert or update on public.lesson_sessions
  for each row execute function public.guard_session_time();

-- Times are stored as 'HH:MM' text; the edge functions and triggers parse
-- them. NOT VALID: new and changed rows must match, existing rows are not
-- scanned (a stray malformed row would otherwise fail the whole migration; it
-- also means such a row cannot be updated until its time is fixed). The
-- verification query counts the existing violations; at 0, run
--   alter table public.lesson_sessions validate constraint lesson_sessions_session_time_format;
alter table public.lesson_sessions drop constraint if exists lesson_sessions_session_time_format;
alter table public.lesson_sessions add constraint lesson_sessions_session_time_format
  check (session_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$') not valid;

-- ---------------------------------------------------------------------
-- 5. my_lesson_payouts()  (placed here because it reads payments)
-- ---------------------------------------------------------------------
-- The caller's own payouts as a teacher. Never returns charge, account or
-- transfer ids, nor the internal error code, and nothing about the learner.
-- Settled payments only (pending / failed / expired checkouts are not shown).
create or replace function public.my_lesson_payouts()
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
  refunded_cents integer
)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select p.lesson_session_id, s.session_date, s.session_time,
         p.gross_amount_cents, p.teacher_amount_cents, p.transfer_status,
         p.transferred_at, p.release_at, p.transfer_reversed_cents,
         p.status, p.refunded_cents
    from public.payments p
    left join public.lesson_sessions s on s.id = p.lesson_session_id
   where p.teacher_profile_id = auth.uid()
     and p.kind = 'lesson'
     and p.status in ('paid', 'partially_refunded', 'disputed', 'refunded')
   order by s.session_date desc nulls last, s.session_time desc nulls last, p.created_at desc;
$$;

revoke all on function public.my_lesson_payouts() from public, anon;
grant execute on function public.my_lesson_payouts() to authenticated;

-- ---------------------------------------------------------------------
-- 2. teacher_payout_profile.additional_activity
-- ---------------------------------------------------------------------
-- The teacher declares Artium teaching as an additional activity of their
-- existing registration. Only meaningful for legal_status 'sole_trader' in
-- France; save-payout-profile stores false otherwise.
alter table public.teacher_payout_profile
  add column if not exists additional_activity boolean not null default false;
-- Column grants (see 20261129000000): a new column is invisible without one.
grant select (additional_activity) on public.teacher_payout_profile to authenticated;

-- Same signature as before (callers unchanged); p_profile gains the key
-- additional_activity, absent = false.
create or replace function public.save_payout_profile_tx(
  p_profile_id uuid, p_phone text, p_profile jsonb, p_tax jsonb
) returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if p_profile_id is null then
    raise exception 'profile_id required';
  end if;

  insert into public.profile_private (id, phone, updated_at)
  values (p_profile_id, p_phone, now())
  on conflict (id) do update set phone = excluded.phone, updated_at = now();

  insert into public.teacher_tax_ids (
    profile_id, tin_cipher, tin_last2, tin_country, no_tin_issued,
    siret_cipher, siret_last2, vat_cipher, vat_last2,
    business_reg_cipher, business_reg_last2, updated_at
  ) values (
    p_profile_id, p_tax->>'tin_cipher', p_tax->>'tin_last2', p_tax->>'tin_country',
    coalesce((p_tax->>'no_tin_issued')::boolean, false),
    p_tax->>'siret_cipher', p_tax->>'siret_last2', p_tax->>'vat_cipher', p_tax->>'vat_last2',
    p_tax->>'business_reg_cipher', p_tax->>'business_reg_last2', now()
  )
  on conflict (profile_id) do update set
    tin_cipher = excluded.tin_cipher, tin_last2 = excluded.tin_last2,
    tin_country = excluded.tin_country, no_tin_issued = excluded.no_tin_issued,
    siret_cipher = excluded.siret_cipher, siret_last2 = excluded.siret_last2,
    vat_cipher = excluded.vat_cipher, vat_last2 = excluded.vat_last2,
    business_reg_cipher = excluded.business_reg_cipher,
    business_reg_last2 = excluded.business_reg_last2,
    updated_at = now();

  insert into public.teacher_payout_profile (
    profile_id, legal_first_name, legal_last_name, birth_date, legal_status,
    company_name, address_line1, address_line2, postal_code, city, address_country,
    payout_email, paperless_dac7, additional_activity,
    certified_at, certification_version, submitted_at, updated_at
  ) values (
    p_profile_id, p_profile->>'legal_first_name', p_profile->>'legal_last_name',
    (p_profile->>'birth_date')::date, p_profile->>'legal_status', p_profile->>'company_name',
    p_profile->>'address_line1', p_profile->>'address_line2', p_profile->>'postal_code',
    p_profile->>'city', p_profile->>'address_country', p_profile->>'payout_email',
    (p_profile->>'paperless_dac7')::boolean,
    coalesce((p_profile->>'additional_activity')::boolean, false),
    now(), p_profile->>'certification_version', now(), now()
  )
  on conflict (profile_id) do update set
    legal_first_name = excluded.legal_first_name, legal_last_name = excluded.legal_last_name,
    birth_date = excluded.birth_date, legal_status = excluded.legal_status,
    company_name = excluded.company_name, address_line1 = excluded.address_line1,
    address_line2 = excluded.address_line2, postal_code = excluded.postal_code,
    city = excluded.city, address_country = excluded.address_country,
    payout_email = excluded.payout_email, paperless_dac7 = excluded.paperless_dac7,
    additional_activity = excluded.additional_activity,
    certified_at = now(), certification_version = excluded.certification_version,
    submitted_at = now(), updated_at = now();
end;
$$;

revoke all on function public.save_payout_profile_tx(uuid, text, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.save_payout_profile_tx(uuid, text, jsonb, jsonb) to service_role;

create or replace function public.my_payout_profile()
returns json
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select json_build_object(
    'profile_id', p.profile_id,
    'legal_first_name', p.legal_first_name,
    'legal_last_name', p.legal_last_name,
    'birth_date', p.birth_date,
    'legal_status', p.legal_status,
    'company_name', p.company_name,
    'address_line1', p.address_line1,
    'address_line2', p.address_line2,
    'postal_code', p.postal_code,
    'city', p.city,
    'address_country', p.address_country,
    'payout_email', p.payout_email,
    'paperless_dac7', p.paperless_dac7,
    'additional_activity', p.additional_activity,
    'certified_at', p.certified_at,
    'certification_version', p.certification_version,
    'submitted_at', p.submitted_at,
    'created_at', p.created_at,
    'updated_at', p.updated_at,
    'tin_last2', t.tin_last2,
    'tin_country', t.tin_country,
    'no_tin_issued', coalesce(t.no_tin_issued, false),
    'siret_last2', t.siret_last2,
    'vat_last2', t.vat_last2,
    'business_reg_last2', t.business_reg_last2,
    'has_tin', t.tin_cipher is not null,
    'has_siret', t.siret_cipher is not null,
    'has_vat', t.vat_cipher is not null,
    'has_business_reg', t.business_reg_cipher is not null
  )
  from public.teacher_payout_profile p
  left join public.teacher_tax_ids t on t.profile_id = p.profile_id
  where p.profile_id = auth.uid();
$$;

revoke all on function public.my_payout_profile() from public, anon;
grant execute on function public.my_payout_profile() to authenticated;

-- ---------------------------------------------------------------------
-- 2b. teachers_taking_payments(): same gate as stripe-checkout
-- ---------------------------------------------------------------------
-- A learner must not be offered "Pay" for a teacher checkout will refuse:
-- ready Stripe account AND a submitted payout profile AND an establishment
-- country opened for paid lessons. Same signature and grants as Stage 0.
create or replace function public.teachers_taking_payments(p_ids uuid[])
returns setof uuid
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select t.profile_id
    from teacher_payout_accounts t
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
-- 3. Commission admin
-- ---------------------------------------------------------------------
-- platform_settings: RLS was on with NO policy (service role only). Admins
-- now read and update ONLY the commission row; the other keys (promo price)
-- stay service-role only. Update is granted on the value column alone, so the
-- key can't be renamed and updated_at is set by the trigger below.
alter table public.platform_settings drop constraint if exists platform_settings_commission_rate_range;
alter table public.platform_settings add constraint platform_settings_commission_rate_range
  check (key <> 'artium_commission_rate'
         or (jsonb_typeof(value->'rate') = 'number' and (value->>'rate')::numeric between 0 and 0.5));

revoke all on public.platform_settings from anon, authenticated;
grant select (key, value, updated_at) on public.platform_settings to authenticated;
grant update (value) on public.platform_settings to authenticated;

drop policy if exists "commission rate admin read" on public.platform_settings;
create policy "commission rate admin read" on public.platform_settings
  for select to authenticated
  using (public.is_admin() and key = 'artium_commission_rate');

drop policy if exists "commission rate admin update" on public.platform_settings;
create policy "commission rate admin update" on public.platform_settings
  for update to authenticated
  using (public.is_admin() and key = 'artium_commission_rate')
  with check (public.is_admin() and key = 'artium_commission_rate');

create or replace function public.platform_settings_touch()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

revoke all on function public.platform_settings_touch() from public, anon, authenticated;

drop trigger if exists platform_settings_touch on public.platform_settings;
create trigger platform_settings_touch
  before update on public.platform_settings
  for each row execute function public.platform_settings_touch();

create or replace function public.platform_settings_audit()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.key = 'artium_commission_rate' and new.value is distinct from old.value then
    perform public.write_audit_log(
      'commission.update', 'platform_settings', new.key,
      jsonb_build_object('rate', jsonb_build_object('from', old.value->'rate', 'to', new.value->'rate'))
    );
  end if;
  return new;
end;
$$;

revoke all on function public.platform_settings_audit() from public, anon, authenticated;

drop trigger if exists platform_settings_audit on public.platform_settings;
create trigger platform_settings_audit
  after update on public.platform_settings
  for each row execute function public.platform_settings_audit();

-- commission_overrides: admins do everything; a teacher can read their own
-- row (so the app can show "your rate"). Rate 0..0.5. One override per scope:
-- stripe-checkout reads them with maybeSingle(), which fails (and silently
-- falls back to the platform rate) if two rows share a scope.
alter table public.commission_overrides drop constraint if exists commission_overrides_rate_range;
alter table public.commission_overrides add constraint commission_overrides_rate_range
  check (rate >= 0 and rate <= 0.5);

create unique index if not exists commission_overrides_teacher_category_uniq
  on public.commission_overrides (teacher_id, category)
  where teacher_id is not null and category is not null;
create unique index if not exists commission_overrides_teacher_only_uniq
  on public.commission_overrides (teacher_id)
  where teacher_id is not null and category is null;
create unique index if not exists commission_overrides_category_only_uniq
  on public.commission_overrides (category)
  where teacher_id is null and category is not null;

revoke all on public.commission_overrides from anon, authenticated;
grant select, insert, update, delete on public.commission_overrides to authenticated;

drop policy if exists "commission overrides admin read" on public.commission_overrides;
create policy "commission overrides admin read" on public.commission_overrides
  for select to authenticated using (public.is_admin());

drop policy if exists "commission overrides admin insert" on public.commission_overrides;
create policy "commission overrides admin insert" on public.commission_overrides
  for insert to authenticated with check (public.is_admin());

drop policy if exists "commission overrides admin update" on public.commission_overrides;
create policy "commission overrides admin update" on public.commission_overrides
  for update to authenticated using (public.is_admin()) with check (public.is_admin());

drop policy if exists "commission overrides admin delete" on public.commission_overrides;
create policy "commission overrides admin delete" on public.commission_overrides
  for delete to authenticated using (public.is_admin());

drop policy if exists "commission overrides teacher read own" on public.commission_overrides;
create policy "commission overrides teacher read own" on public.commission_overrides
  for select to authenticated using (auth.uid() = teacher_id);

-- Audit: update -> 'commission_override.update', plus .create / .delete.
-- changes = {field: {"from": x, "to": y}}; create has from null, delete to null.
create or replace function public.commission_overrides_audit()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  changes jsonb;
begin
  if tg_op = 'INSERT' then
    select jsonb_object_agg(e.key, jsonb_build_object('from', 'null'::jsonb, 'to', e.value))
      into changes
      from jsonb_each(to_jsonb(new)) e
     where e.key not in ('id', 'created_at');
    perform public.write_audit_log('commission_override.create', 'commission_overrides', new.id::text, changes);
    return new;
  elsif tg_op = 'DELETE' then
    select jsonb_object_agg(e.key, jsonb_build_object('from', e.value, 'to', 'null'::jsonb))
      into changes
      from jsonb_each(to_jsonb(old)) e
     where e.key not in ('id', 'created_at');
    perform public.write_audit_log('commission_override.delete', 'commission_overrides', old.id::text, changes);
    return old;
  end if;

  select jsonb_object_agg(n.key, jsonb_build_object('from', o.value, 'to', n.value))
    into changes
    from jsonb_each(to_jsonb(new)) n
    join jsonb_each(to_jsonb(old)) o using (key)
   where n.value is distinct from o.value
     and n.key not in ('created_at');
  if changes is not null then
    perform public.write_audit_log('commission_override.update', 'commission_overrides', new.id::text, changes);
  end if;
  return new;
end;
$$;

revoke all on function public.commission_overrides_audit() from public, anon, authenticated;

drop trigger if exists commission_overrides_audit on public.commission_overrides;
create trigger commission_overrides_audit
  after insert or update or delete on public.commission_overrides
  for each row execute function public.commission_overrides_audit();

-- ---------------------------------------------------------------------
-- 4. Scheduler: pg_cron + pg_net + Vault secret
-- ---------------------------------------------------------------------
-- If either line errors with a schema message, enable the extension from
-- Dashboard > Database > Extensions instead and re-run this file.
create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;

-- A random secret, generated here and never printed. Only created if absent,
-- so a re-run keeps the one the job already uses.
do $secret$
begin
  if not exists (select 1 from vault.secrets where name = 'release_transfers_secret') then
    perform vault.create_secret(
      replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''),
      'release_transfers_secret',
      'Shared secret the release-transfers cron call sends in x-cron-secret'
    );
  end if;
end
$secret$;

-- The edge function can't (and shouldn't) read Vault itself; it asks this.
-- service_role only: Supabase's defaults grant anon and authenticated by name.
create or replace function public.check_release_secret(p text)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select p is not null
     and length(p) > 0
     and exists (
       select 1 from vault.decrypted_secrets
        where name = 'release_transfers_secret'
          and decrypted_secret = p
     );
$$;

revoke all on function public.check_release_secret(text) from public, anon, authenticated;
grant execute on function public.check_release_secret(text) to service_role;

-- Every minute. The secret is read inside the job at run time, so it is never
-- stored in cron.job. 30 s timeout: a run can make dozens of Stripe calls.
-- Needs release-transfers deployed with --no-verify-jwt.
do $sched$
begin
  if exists (select 1 from cron.job where jobname = 'release-transfers') then
    perform cron.unschedule('release-transfers');
  end if;
  perform cron.schedule(
    'release-transfers',
    '* * * * *',
    $job$
    select net.http_post(
      url := 'https://scvqmntiquczlvfqtvmg.supabase.co/functions/v1/release-transfers',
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
-- Verification. Should return one row, every column as listed:
--   payments_new_columns = 11, payments_status_check_ok = true,
--   payments_old_flow_left_none = 0, payments_index = true,
--   learner_can_read_charge_id = false, learner_can_read_teacher_account_id = false,
--   learner_can_read_transfer_id = false, learner_can_read_transfer_status = true,
--   additional_activity_column = true, additional_activity_readable = true,
--   settings_policies = 2, overrides_policies = 5, audit_triggers = 2,
--   release_at_trigger = true, taking_payments_gated = true, taking_payments_anon = false,
--   session_time_guard_trigger = true,
--   session_time_constraint = true, session_time_violations = 0 (if above 0, fix those rows
--   before validating the constraint),
--   pg_cron = true, pg_net = true, job_exists = true, job_schedule = '* * * * *',
--   secret_exists = true,
--   check_secret_anon = false, check_secret_authenticated = false, check_secret_service_role = true,
--   payouts_rpc_authenticated = true, payouts_rpc_anon = false,
--   tx_service_role = true, tx_anon = false, tx_authenticated = false
-- ---------------------------------------------------------------------
select
  (select count(*) from information_schema.columns
    where table_schema = 'public' and table_name = 'payments'
      and column_name in ('transfer_status', 'teacher_account_id', 'charge_id', 'release_at',
                          'transfer_id', 'transferred_at', 'transfer_reversed_cents',
                          'transfer_attempts', 'last_transfer_error',
                          'lesson_start_at', 'reversal_attempts')) as payments_new_columns,
  exists (select 1 from pg_constraint
           where conrelid = 'public.payments'::regclass and conname = 'payments_transfer_status_check') as payments_status_check_ok,
  (select count(*) from public.payments
    where transfer_status = 'none' and kind = 'lesson' and teacher_account_id is null
      and status in ('paid', 'partially_refunded', 'disputed')) as payments_old_flow_left_none,
  exists (select 1 from pg_indexes
           where schemaname = 'public' and indexname = 'payments_transfer_status_release_idx') as payments_index,
  has_column_privilege('authenticated', 'public.payments', 'charge_id', 'select') as learner_can_read_charge_id,
  has_column_privilege('authenticated', 'public.payments', 'teacher_account_id', 'select') as learner_can_read_teacher_account_id,
  has_column_privilege('authenticated', 'public.payments', 'transfer_id', 'select') as learner_can_read_transfer_id,
  has_column_privilege('authenticated', 'public.payments', 'transfer_status', 'select') as learner_can_read_transfer_status,
  exists (select 1 from information_schema.columns
           where table_schema = 'public' and table_name = 'teacher_payout_profile'
             and column_name = 'additional_activity') as additional_activity_column,
  has_column_privilege('authenticated', 'public.teacher_payout_profile', 'additional_activity', 'select') as additional_activity_readable,
  (select count(*) from pg_policies where schemaname = 'public' and tablename = 'platform_settings') as settings_policies,
  (select count(*) from pg_policies where schemaname = 'public' and tablename = 'commission_overrides') as overrides_policies,
  (select count(*) from pg_trigger
    where tgname in ('platform_settings_audit', 'commission_overrides_audit') and not tgisinternal) as audit_triggers,
  exists (select 1 from pg_trigger where tgname = 'trg_sync_release_at' and not tgisinternal) as release_at_trigger,
  pg_get_functiondef('public.teachers_taking_payments(uuid[])'::regprocedure) like '%teacher_paid_lessons_enabled%' as taking_payments_gated,
  has_function_privilege('anon', 'public.teachers_taking_payments(uuid[])', 'execute') as taking_payments_anon,
  exists (select 1 from pg_trigger where tgname = 'trg_guard_session_time' and not tgisinternal) as session_time_guard_trigger,
  exists (select 1 from pg_constraint
           where conrelid = 'public.lesson_sessions'::regclass
             and conname = 'lesson_sessions_session_time_format') as session_time_constraint,
  (select count(*) from public.lesson_sessions
    where session_time !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$') as session_time_violations,
  exists (select 1 from pg_extension where extname = 'pg_cron') as pg_cron,
  exists (select 1 from pg_extension where extname = 'pg_net') as pg_net,
  exists (select 1 from cron.job where jobname = 'release-transfers') as job_exists,
  (select schedule from cron.job where jobname = 'release-transfers') as job_schedule,
  exists (select 1 from vault.secrets where name = 'release_transfers_secret') as secret_exists,
  has_function_privilege('anon', 'public.check_release_secret(text)', 'execute') as check_secret_anon,
  has_function_privilege('authenticated', 'public.check_release_secret(text)', 'execute') as check_secret_authenticated,
  has_function_privilege('service_role', 'public.check_release_secret(text)', 'execute') as check_secret_service_role,
  has_function_privilege('authenticated', 'public.my_lesson_payouts()', 'execute') as payouts_rpc_authenticated,
  has_function_privilege('anon', 'public.my_lesson_payouts()', 'execute') as payouts_rpc_anon,
  has_function_privilege('service_role', 'public.save_payout_profile_tx(uuid,text,jsonb,jsonb)', 'execute') as tx_service_role,
  has_function_privilege('anon', 'public.save_payout_profile_tx(uuid,text,jsonb,jsonb)', 'execute') as tx_anon,
  has_function_privilege('authenticated', 'public.save_payout_profile_tx(uuid,text,jsonb,jsonb)', 'execute') as tx_authenticated;
