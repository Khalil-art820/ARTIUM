-- Only payable countries may teach: a hard block.
--
-- A musician (profiles.role = 'student'; learners are never touched) may have
-- profiles.teaching_open = true only if their teaching country is payable,
-- that is countries.teacher_paid_lessons_enabled = true (computed by the
-- BEFORE trigger on countries from teacher_status and stripe_connect_supported).
--
-- Teaching country = coalesce(teacher_compliance.establishment_country,
-- profiles.country_code). The signup's "Country of residence" is
-- profiles.country_code; once the teacher saves an establishment country in
-- Payment account, that wins.
--
--   * Turning teaching ON with a known, non-payable teaching country is
--     refused with 'teaching_country_not_eligible' (also at INSERT, using
--     NEW.country_code, which closes the signup gap). Changing country_code
--     to a non-payable country while teaching_open is true and no
--     establishment country exists is refused the same way (backstop: the app
--     blocks it first). Teaching staying on with an unchanged country is never
--     refused. An unknown country is allowed (legacy members).
--   * A musician's country_code inserted or changed to a country with
--     teacher_registration_enabled = false is refused with 'country_not_available'.
--   * Whenever the effective country is non-payable (insert, country_code
--     change, compliance change, country closing) teaching is switched off if
--     it was on and an open row is kept in teaching_country_blocks, even if
--     teaching was already off, so the member hears when it opens.
--   * When the effective country becomes payable (or unknown) the open block
--     gets lifted_at = now(): the "you can teach again" signal. Teaching is
--     NOT switched back on; the member does that themselves.
--   * A one-time, re-runnable backfill covers existing musicians.
--
-- Findings on profiles.country_code (stage 1, 20261124000000): text, FK to
-- countries(iso2), nullable. No column grants exist on profiles, so members
-- already write it under the row-level policies; no grant is added here.
-- guard_learner_country skips role 'student' entirely, so the learner rules
-- ('country_required', learner_registration_enabled) do not affect musicians.
--
-- Interaction with other profiles triggers (checked): profiles_a_guard_authority
-- (BEFORE, every update) only resets is_admin and role to their old values, so
-- it never refuses our teaching_open = false. profiles_enforce_approval fires
-- only on approved / conservatory_* columns, profiles_file_school_email on
-- conservatory_*, profiles_learner_country on country_code / role but returns
-- at once for musicians. The automatic switch-off updates only teaching_open,
-- so it fires none of the country_code triggers: no loop.
--
-- Run this in the Supabase SQL editor, after 20261203000000.

-- ---------------------------------------------------------------------
-- 1. The table
-- ---------------------------------------------------------------------
create table if not exists public.teaching_country_blocks (
  profile_id uuid primary key references public.profiles(id) on delete cascade,
  country text not null references public.countries(iso2),
  blocked_at timestamptz not null default now(),
  lifted_at timestamptz
);

alter table public.teaching_country_blocks enable row level security;

revoke all on public.teaching_country_blocks from anon, authenticated;
grant select (profile_id, country, blocked_at, lifted_at)
  on public.teaching_country_blocks to authenticated;
-- No insert / update / delete: only the definer functions below write.

drop policy if exists "teaching blocks own read" on public.teaching_country_blocks;
create policy "teaching blocks own read" on public.teaching_country_blocks
  for select to authenticated
  using (profile_id = auth.uid());

drop policy if exists "teaching blocks admin read" on public.teaching_country_blocks;
create policy "teaching blocks admin read" on public.teaching_country_blocks
  for select to authenticated
  using (public.is_admin());

-- ---------------------------------------------------------------------
-- 2. Helpers (not callable from the API)
-- ---------------------------------------------------------------------
create or replace function public.is_payable_country(p_iso2 text)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce((select c.teacher_paid_lessons_enabled from public.countries c where c.iso2 = p_iso2), false);
$$;

-- Teaching off + open block row. An already-open block for the same country
-- keeps its blocked_at.
create or replace function public.block_teaching(p_profile uuid, p_country text)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  update public.profiles set teaching_open = false
   where id = p_profile and teaching_open is true;

  insert into public.teaching_country_blocks as b (profile_id, country, blocked_at, lifted_at)
  values (p_profile, p_country, now(), null)
  on conflict (profile_id) do update
    set blocked_at = case when b.lifted_at is null and b.country = excluded.country
                          then b.blocked_at else now() end,
        country = excluded.country,
        lifted_at = null;
end;
$$;

-- Re-evaluates one member: block if their effective teaching country is
-- unpayable, otherwise lift an open block. Musicians only.
create or replace function public.refresh_teaching_block(p_profile uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_country text;
begin
  select coalesce(tc.establishment_country, p.country_code) into v_country
    from public.profiles p
    left join public.teacher_compliance tc on tc.profile_id = p.id
   where p.id = p_profile and p.role is not distinct from 'student';
  if not found then
    return;
  end if;

  if v_country is not null and not public.is_payable_country(v_country) then
    perform public.block_teaching(p_profile, v_country);
  else
    update public.teaching_country_blocks
       set lifted_at = now()
     where profile_id = p_profile and lifted_at is null;
  end if;
end;
$$;

revoke all on function public.is_payable_country(text) from public, anon, authenticated;
revoke all on function public.block_teaching(uuid, text) from public, anon, authenticated;
revoke all on function public.refresh_teaching_block(uuid) from public, anon, authenticated;

-- ---------------------------------------------------------------------
-- 3. profiles: refuse teaching in a known non-payable country (BEFORE)
-- ---------------------------------------------------------------------
create or replace function public.guard_teaching_country()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_est text;
  v_country text;
  v_turning_on boolean;
  v_code_changed boolean;
begin
  if new.role is distinct from 'student' then
    return new;
  end if;

  -- Countries the owner closed to teachers: only when country_code is
  -- inserted or changed, never for an untouched legacy value.
  if new.country_code is not null
     and (tg_op = 'INSERT' or new.country_code is distinct from old.country_code)
     and exists (select 1 from public.countries c
                  where c.iso2 = new.country_code and not c.teacher_registration_enabled) then
    raise exception 'country_not_available';
  end if;

  -- A musician's country can't be cleared: an empty country would otherwise
  -- read as "unknown" and slip past the teaching check below.
  if tg_op = 'UPDATE' and old.country_code is not null and new.country_code is null then
    raise exception 'country_required';
  end if;

  if new.teaching_open is not true then
    return new;
  end if;

  v_turning_on := tg_op = 'INSERT' or old.teaching_open is not true;

  select tc.establishment_country into v_est
    from public.teacher_compliance tc where tc.profile_id = new.id;

  -- country_code only matters while no establishment country overrides it.
  v_code_changed := tg_op = 'UPDATE' and v_est is null
                    and new.country_code is distinct from old.country_code;

  if not (v_turning_on or v_code_changed) then
    return new;
  end if;

  v_country := coalesce(v_est, new.country_code);
  -- Turning teaching on needs a known, payable country. (Legacy rows already
  -- teaching with no country are untouched: they aren't turning it on.)
  if v_turning_on and v_country is null then
    raise exception 'teaching_country_not_eligible';
  end if;
  if v_country is not null and not public.is_payable_country(v_country) then
    raise exception 'teaching_country_not_eligible';
  end if;
  return new;
end;
$$;

revoke all on function public.guard_teaching_country() from public, anon, authenticated;

drop trigger if exists profiles_teaching_country on public.profiles;
create trigger profiles_teaching_country
  before insert or update of teaching_open, country_code on public.profiles
  for each row execute function public.guard_teaching_country();

-- AFTER: create / lift the block row when the residence country is set or changes.
create or replace function public.sync_teaching_block_from_profile()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  perform public.refresh_teaching_block(new.id);
  return null;
end;
$$;

revoke all on function public.sync_teaching_block_from_profile() from public, anon, authenticated;

drop trigger if exists profiles_teaching_block on public.profiles;
create trigger profiles_teaching_block
  after insert or update of country_code on public.profiles
  for each row execute function public.sync_teaching_block_from_profile();

-- ---------------------------------------------------------------------
-- 4. teacher_compliance: block or lift when the establishment country is set
-- ---------------------------------------------------------------------
create or replace function public.sync_teaching_block_from_compliance()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  perform public.refresh_teaching_block(new.profile_id);
  return null;
end;
$$;

revoke all on function public.sync_teaching_block_from_compliance() from public, anon, authenticated;

drop trigger if exists teacher_compliance_teaching_block on public.teacher_compliance;
create trigger teacher_compliance_teaching_block
  after insert or update of establishment_country on public.teacher_compliance
  for each row execute function public.sync_teaching_block_from_compliance();

-- ---------------------------------------------------------------------
-- 5. countries: a country becoming payable / unpayable
-- ---------------------------------------------------------------------
create or replace function public.sync_teaching_blocks_from_country()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  r record;
begin
  for r in
    select p.id
      from public.profiles p
      left join public.teacher_compliance tc on tc.profile_id = p.id
     where p.role is not distinct from 'student'
       and coalesce(tc.establishment_country, p.country_code) = new.iso2
  loop
    perform public.refresh_teaching_block(r.id);
  end loop;
  return null;
end;
$$;

revoke all on function public.sync_teaching_blocks_from_country() from public, anon, authenticated;

drop trigger if exists countries_teaching_block on public.countries;
create trigger countries_teaching_block
  after update on public.countries
  for each row
  when (old.teacher_paid_lessons_enabled is distinct from new.teacher_paid_lessons_enabled)
  execute function public.sync_teaching_blocks_from_country();

-- ---------------------------------------------------------------------
-- 6. Backfill (re-runnable): musicians only, learners never touched
-- ---------------------------------------------------------------------
select public.refresh_teaching_block(p.id)
  from public.profiles p
  left join public.teacher_compliance tc on tc.profile_id = p.id
  join public.countries c on c.iso2 = coalesce(tc.establishment_country, p.country_code)
 where p.role is not distinct from 'student'
   and not c.teacher_paid_lessons_enabled;

-- ---------------------------------------------------------------------
-- Verification. Should return one row:
--   blocks_table = true, blocks_rls = true, blocks_client_can_write = false,
--   blocks_anon_can_read = false, blocks_client_can_read = true,
--   profiles_trigger = true, profiles_block_trigger = true,
--   compliance_trigger = true, countries_trigger = true,
--   helpers_client_exec = false,
--   teaching_on_in_unpayable_countries = 0, stripe_countries_not_enabled = 0 (else open them in Admin > Countries first),
--   learner_blocks = 0,
--   open_blocks = number of musicians in a non-payable country (all of them,
--   teaching on or not)
-- ---------------------------------------------------------------------
select
  to_regclass('public.teaching_country_blocks') is not null as blocks_table,
  coalesce((select c.relrowsecurity from pg_class c where c.oid = to_regclass('public.teaching_country_blocks')), false) as blocks_rls,
  (has_table_privilege('authenticated', 'public.teaching_country_blocks', 'insert,update,delete,truncate')
    or has_any_column_privilege('authenticated', 'public.teaching_country_blocks', 'insert,update')) as blocks_client_can_write,
  (has_table_privilege('anon', 'public.teaching_country_blocks', 'select')
    or has_any_column_privilege('anon', 'public.teaching_country_blocks', 'select')) as blocks_anon_can_read,
  has_column_privilege('authenticated', 'public.teaching_country_blocks', 'lifted_at', 'select') as blocks_client_can_read,
  exists (select 1 from pg_trigger where tgname = 'profiles_teaching_country' and tgrelid = 'public.profiles'::regclass and not tgisinternal) as profiles_trigger,
  exists (select 1 from pg_trigger where tgname = 'profiles_teaching_block' and tgrelid = 'public.profiles'::regclass and not tgisinternal) as profiles_block_trigger,
  exists (select 1 from pg_trigger where tgname = 'teacher_compliance_teaching_block' and tgrelid = 'public.teacher_compliance'::regclass and not tgisinternal) as compliance_trigger,
  exists (select 1 from pg_trigger where tgname = 'countries_teaching_block' and tgrelid = 'public.countries'::regclass and not tgisinternal) as countries_trigger,
  (has_function_privilege('authenticated', 'public.block_teaching(uuid,text)', 'execute')
    or has_function_privilege('anon', 'public.block_teaching(uuid,text)', 'execute')
    or has_function_privilege('authenticated', 'public.refresh_teaching_block(uuid)', 'execute')
    or has_function_privilege('authenticated', 'public.is_payable_country(text)', 'execute')) as helpers_client_exec,
  (select count(*) from public.profiles p
     left join public.teacher_compliance tc on tc.profile_id = p.id
     join public.countries c on c.iso2 = coalesce(tc.establishment_country, p.country_code)
    where p.role is not distinct from 'student' and p.teaching_open is true
      and not c.teacher_paid_lessons_enabled) as teaching_on_in_unpayable_countries,
  (select count(*) from public.countries c
    where c.stripe_connect_supported and c.teacher_status <> 'ENABLED'
      and c.teacher_status <> 'DISABLED') as stripe_countries_not_enabled,
  (select count(*) from public.teaching_country_blocks b
     join public.profiles p on p.id = b.profile_id
    where p.role is distinct from 'student') as learner_blocks,
  (select count(*) from public.teaching_country_blocks where lifted_at is null) as open_blocks;
