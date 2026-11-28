-- Payment account setup (teacher side), adapted to French law.
--
--   1. teacher_payout_profile: the legal identity the teacher declares before
--      Stripe's embedded onboarding (legal name, birth date, status, address,
--      payout e-mail, DAC7 consent, certification). One private row per teacher.
--   2. teacher_tax_ids: the tax identifiers (numero fiscal / TIN, SIRET, VAT,
--      company registration), ENCRYPTED by the save-payout-profile function with
--      TAX_DATA_KEY. Only the last 2 characters are kept in clear, for display.
--      Nobody but the service role can touch this table.
--   3. my_payout_profile(): the owner's view of (1) plus the masked values of
--      (2). It can never return a cipher.
--   4. teacher_payout_accounts: the bank account's last digits and bank name
--      as Stripe reports them, and what Stripe still needs.
--
-- Artium never sees or stores the IBAN: Stripe's embedded onboarding collects
-- the bank account and the ID documents. Only the last 4 digits and the bank
-- name come back, for display.
--
-- Vocabulary: "teacher" is profiles.role 'student', "learner" is role 'learner'.
--
-- Run this in the Supabase SQL editor, after 20261125000000. Run it BEFORE
-- deploying save-payout-profile, stripe-connect-onboard and
-- stripe-connect-status.
--
-- RE-RUNNING: safe. The grants on teacher_payout_profile are set only when the
-- table is first created (a re-run would otherwise reset column grants that a
-- later migration adds). Everything else is idempotent.

-- ---------------------------------------------------------------------
-- 1. teacher_payout_profile
-- ---------------------------------------------------------------------
-- [LEGAL] No foreign key to profiles and no cascade, on purpose: these rows
-- are DAC7 / tax records and must outlive an account deletion. French
-- retention is about 10 years (to be confirmed by counsel); purging is a
-- deliberate, separate act. delete-account does not touch them. The owner read
-- policy below keys on auth.uid(), so it needs no profile row.
--
-- Written ONLY by save-payout-profile (service role): the function validates
-- the French tax matrix, the age, the address and the status against the
-- establishment country, none of which a client-side write could be trusted
-- with. The owner and admins can read; nobody can write through the API.
do $payout_profile$
begin
  if to_regclass('public.teacher_payout_profile') is null then
    create table public.teacher_payout_profile (
      profile_id uuid primary key,
      legal_first_name text,
      legal_last_name text,
      birth_date date,
      legal_status text
        check (legal_status in ('individual', 'sole_trader', 'company', 'association')),
      company_name text,
      address_line1 text,
      address_line2 text,
      postal_code text,
      city text,
      address_country text references public.countries(iso2),
      payout_email text,
      -- DAC7: consent to receive the annual report electronically.
      paperless_dac7 boolean not null default true,
      certified_at timestamptz,
      certification_version text,
      submitted_at timestamptz,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    );

    -- Supabase's default privileges hand anon and authenticated everything on
    -- a new table. Start from nothing, then grant read per column.
    -- FUTURE COLUMNS: need an explicit grant to be visible to the owner.
    revoke all on public.teacher_payout_profile from anon, authenticated;
    grant select (profile_id, legal_first_name, legal_last_name, birth_date,
                  legal_status, company_name, address_line1, address_line2,
                  postal_code, city, address_country, payout_email,
                  paperless_dac7, certified_at, certification_version,
                  submitted_at, created_at, updated_at)
      on public.teacher_payout_profile to authenticated;
    -- No insert, update or delete grant to anon or authenticated.
  end if;
end
$payout_profile$;

alter table public.teacher_payout_profile enable row level security;

drop policy if exists "payout profile read" on public.teacher_payout_profile;
create policy "payout profile read" on public.teacher_payout_profile
  for select to authenticated using (auth.uid() = profile_id or public.is_admin());
-- No insert/update/delete policy: only the service role writes.

-- ---------------------------------------------------------------------
-- 2. teacher_tax_ids
-- ---------------------------------------------------------------------
-- [LEGAL] Same retention rule as teacher_payout_profile: no FK, no cascade.
-- *_cipher is base64(key version 0x01 || iv (12 bytes) || AES-256-GCM ciphertext),
-- bound to profile_id:field by the GCM additional data; the key lives in
-- the TAX_DATA_KEY secret, never in the database. *_last2 is the masked display
-- value. A later stage adds an admin tax permission with an audited reveal.
-- RLS on and no policy, plus no grant: anon and authenticated see nothing.
create table if not exists public.teacher_tax_ids (
  profile_id uuid primary key,
  tin_cipher text,
  tin_last2 text,
  tin_country text,
  no_tin_issued boolean not null default false,
  siret_cipher text,
  siret_last2 text,
  vat_cipher text,
  vat_last2 text,
  -- Company registration number, for teachers established outside France.
  business_reg_cipher text,
  business_reg_last2 text,
  updated_at timestamptz not null default now()
);

alter table public.teacher_tax_ids enable row level security;
revoke all on public.teacher_tax_ids from anon, authenticated;

-- ---------------------------------------------------------------------
-- 3. my_payout_profile()
-- ---------------------------------------------------------------------
-- security definer because the owner has no access to teacher_tax_ids. It
-- reads the masked columns only, so a cipher can not leave the database
-- through here. null when the teacher has not submitted anything yet.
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

-- Supabase's default privileges grant EXECUTE on new public functions to anon
-- and authenticated by name, so "from public" alone is not enough.
revoke all on function public.my_payout_profile() from public, anon;
grant execute on function public.my_payout_profile() to authenticated;

-- ---------------------------------------------------------------------
-- 3b. save_payout_profile_tx(): the one atomic write
-- ---------------------------------------------------------------------
-- save-payout-profile calls this with the service role. The phone, the tax
-- identifiers and the payout profile are written in ONE transaction (a function
-- body is one), so a half-saved profile can't exist. The ciphers arrive already
-- encrypted: this function never sees a plaintext identifier. submitted_at and
-- certified_at are stamped here and nowhere else.
-- p_profile keys: legal_first_name, legal_last_name, birth_date, legal_status,
--   company_name, address_line1, address_line2, postal_code, city,
--   address_country, payout_email, paperless_dac7, certification_version.
-- p_tax keys: tin_cipher, tin_last2, tin_country, no_tin_issued, siret_cipher,
--   siret_last2, vat_cipher, vat_last2, business_reg_cipher, business_reg_last2.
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
    payout_email, paperless_dac7, certified_at, certification_version, submitted_at, updated_at
  ) values (
    p_profile_id, p_profile->>'legal_first_name', p_profile->>'legal_last_name',
    (p_profile->>'birth_date')::date, p_profile->>'legal_status', p_profile->>'company_name',
    p_profile->>'address_line1', p_profile->>'address_line2', p_profile->>'postal_code',
    p_profile->>'city', p_profile->>'address_country', p_profile->>'payout_email',
    (p_profile->>'paperless_dac7')::boolean, now(), p_profile->>'certification_version', now(), now()
  )
  on conflict (profile_id) do update set
    legal_first_name = excluded.legal_first_name, legal_last_name = excluded.legal_last_name,
    birth_date = excluded.birth_date, legal_status = excluded.legal_status,
    company_name = excluded.company_name, address_line1 = excluded.address_line1,
    address_line2 = excluded.address_line2, postal_code = excluded.postal_code,
    city = excluded.city, address_country = excluded.address_country,
    payout_email = excluded.payout_email, paperless_dac7 = excluded.paperless_dac7,
    certified_at = now(), certification_version = excluded.certification_version,
    submitted_at = now(), updated_at = now();
end;
$$;

-- service_role only. Supabase's defaults grant anon and authenticated by name.
revoke all on function public.save_payout_profile_tx(uuid, text, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.save_payout_profile_tx(uuid, text, jsonb, jsonb) to service_role;

-- ---------------------------------------------------------------------
-- 3c. set_payout_paperless(): the DAC7 e-delivery switch
-- ---------------------------------------------------------------------
-- The one thing a teacher may change on their payout profile without
-- re-submitting it. Touches paperless_dac7 and updated_at only, on the
-- caller's own existing row. Returns the new value, or null if no row.
create or replace function public.set_payout_paperless(p_value boolean)
returns boolean
language sql
security definer
set search_path = public, pg_temp
as $$
  update public.teacher_payout_profile
     set paperless_dac7 = p_value, updated_at = now()
   where profile_id = auth.uid()
     and p_value is not null
  returning paperless_dac7;
$$;

revoke all on function public.set_payout_paperless(boolean) from public, anon;
grant execute on function public.set_payout_paperless(boolean) to authenticated;

-- ---------------------------------------------------------------------
-- 4. teacher_payout_accounts: payout method and open requirements
-- ---------------------------------------------------------------------
-- Filled by stripe-connect-status from Stripe's external account (bank name and
-- last 4 only; never the IBAN) and requirements.currently_due.
alter table public.teacher_payout_accounts add column if not exists payout_method_last4 text;
alter table public.teacher_payout_accounts add column if not exists payout_method_bank text;
alter table public.teacher_payout_accounts add column if not exists requirements_due jsonb;

-- The table was created with Supabase's default grants (everything, held back
-- only by RLS and the lack of write policies). Tighten to what is used: the
-- owner reads their own row (the "Owner can read own payout account" policy),
-- whole-table select so the new columns are included, and nothing is writable
-- through the API. The service role is unaffected.
revoke all on public.teacher_payout_accounts from anon, authenticated;
grant select on public.teacher_payout_accounts to authenticated;

-- ---------------------------------------------------------------------
-- Verification. Should return one row:
--   payout_profile_exists = true, payout_profile_rls = true,
--   payout_profile_policies = 1, tax_ids_exists = true, tax_ids_rls = true,
--   tax_ids_policies = 0, tax_ids_anon_any_privilege = false,
--   tax_ids_authenticated_any_privilege = false,
--   profile_authenticated_can_write = false, profile_anon_any_privilege = false,
--   rpc_authenticated_can_execute = true, rpc_anon_can_execute = false,
--   new_account_columns = 3, owner_can_read_new_columns = true,
--   authenticated_can_write_accounts = false,
--   tx_service_role_can_execute = true, tx_anon_can_execute = false,
--   tx_authenticated_can_execute = false, payout_tables_fk_count = 0,
--   paperless_authenticated_can_execute = true, paperless_anon_can_execute = false
-- ---------------------------------------------------------------------
select
  to_regclass('public.teacher_payout_profile') is not null as payout_profile_exists,
  coalesce((select c.relrowsecurity from pg_class c
            where c.oid = to_regclass('public.teacher_payout_profile')), false) as payout_profile_rls,
  (select count(*) from pg_policies
    where schemaname = 'public' and tablename = 'teacher_payout_profile') as payout_profile_policies,
  to_regclass('public.teacher_tax_ids') is not null as tax_ids_exists,
  coalesce((select c.relrowsecurity from pg_class c
            where c.oid = to_regclass('public.teacher_tax_ids')), false) as tax_ids_rls,
  (select count(*) from pg_policies
    where schemaname = 'public' and tablename = 'teacher_tax_ids') as tax_ids_policies,
  (has_table_privilege('anon', 'public.teacher_tax_ids', 'select,insert,update,delete,truncate,references,trigger')
    or has_any_column_privilege('anon', 'public.teacher_tax_ids', 'select,insert,update,references')) as tax_ids_anon_any_privilege,
  (has_table_privilege('authenticated', 'public.teacher_tax_ids', 'select,insert,update,delete,truncate,references,trigger')
    or has_any_column_privilege('authenticated', 'public.teacher_tax_ids', 'select,insert,update,references')) as tax_ids_authenticated_any_privilege,
  (has_table_privilege('authenticated', 'public.teacher_payout_profile', 'insert,update,delete,truncate,references,trigger')
    or has_any_column_privilege('authenticated', 'public.teacher_payout_profile', 'insert,update,references')) as profile_authenticated_can_write,
  (has_table_privilege('anon', 'public.teacher_payout_profile', 'select,insert,update,delete,truncate,references,trigger')
    or has_any_column_privilege('anon', 'public.teacher_payout_profile', 'select,insert,update,references')) as profile_anon_any_privilege,
  has_function_privilege('authenticated', 'public.my_payout_profile()', 'execute') as rpc_authenticated_can_execute,
  has_function_privilege('anon', 'public.my_payout_profile()', 'execute') as rpc_anon_can_execute,
  (select count(*) from information_schema.columns
    where table_schema = 'public' and table_name = 'teacher_payout_accounts'
      and column_name in ('payout_method_last4', 'payout_method_bank', 'requirements_due')) as new_account_columns,
  has_column_privilege('authenticated', 'public.teacher_payout_accounts', 'payout_method_last4', 'select')
    and has_column_privilege('authenticated', 'public.teacher_payout_accounts', 'payout_method_bank', 'select')
    and has_column_privilege('authenticated', 'public.teacher_payout_accounts', 'requirements_due', 'select') as owner_can_read_new_columns,
  (has_table_privilege('authenticated', 'public.teacher_payout_accounts', 'insert,update,delete,truncate')
    or has_any_column_privilege('authenticated', 'public.teacher_payout_accounts', 'insert,update')) as authenticated_can_write_accounts,
  has_function_privilege('service_role', 'public.save_payout_profile_tx(uuid,text,jsonb,jsonb)', 'execute') as tx_service_role_can_execute,
  has_function_privilege('anon', 'public.save_payout_profile_tx(uuid,text,jsonb,jsonb)', 'execute') as tx_anon_can_execute,
  has_function_privilege('authenticated', 'public.save_payout_profile_tx(uuid,text,jsonb,jsonb)', 'execute') as tx_authenticated_can_execute,
  has_function_privilege('authenticated', 'public.set_payout_paperless(boolean)', 'execute') as paperless_authenticated_can_execute,
  has_function_privilege('anon', 'public.set_payout_paperless(boolean)', 'execute') as paperless_anon_can_execute,
  (select count(*) from pg_constraint
    where contype = 'f' and conrelid in ('public.teacher_payout_profile'::regclass, 'public.teacher_tax_ids'::regclass)
      and confrelid = 'public.profiles'::regclass) as payout_tables_fk_count;
