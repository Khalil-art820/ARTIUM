-- Yearly DAC7 statements to teachers (EU DAC7, French CGI art. 242 bis).
--
--   1. tax_statement_years: the years whose statements are published to
--      teachers.
--   2. tax_statement_emails: one row per teacher and year, the state of the
--      e-mail that carries the statement.
--   3. tax_statements: each teacher's statement as it was when the year was
--      published. The app, the e-mail and the accountant's export read it.
--   4. Deleting an account no longer removes DAC7 data: payments keep their
--      teacher id, and teacher_compliance (the countries) is kept for anyone
--      with a paid lesson. teacher_payout_profile and teacher_tax_ids never
--      had a foreign key and are already kept.
--
-- 1 to 3 are touched only by the edge functions (service role): RLS on, no
-- policy, no grant to anon or authenticated.
--
-- [LEGAL] No foreign key to profiles and no cascade, like the other tax
-- records: they must outlive an account. Nothing purges them yet; the
-- retention period is to be confirmed by counsel.
--
-- Run this in the Supabase SQL editor BEFORE deploying tax-statement and
-- admin-tax-export.
-- RE-RUNNING: safe.

create table if not exists public.tax_statement_years (
  year int primary key,
  published_at timestamptz not null default now(),
  published_by uuid
);

create table if not exists public.tax_statement_emails (
  year int not null,
  profile_id uuid not null,
  status text not null check (status in ('sent', 'failed')),
  attempts int not null default 0,
  -- A short code ('no_email', 'resend_429', 'sending'), never an address.
  last_error text,
  sent_at timestamptz,
  updated_at timestamptz default now(),
  -- First request made to Resend. Unconfirmed and older than its 24 h
  -- Idempotency-Key, it is never retried automatically.
  first_send_at timestamptz,
  primary key (year, profile_id)
);
alter table public.tax_statement_emails add column if not exists first_send_at timestamptz;

create table if not exists public.tax_statements (
  year int not null,
  profile_id uuid not null,
  statement jsonb not null,
  frozen_at timestamptz not null default now(),
  primary key (year, profile_id)
);

alter table public.tax_statement_years enable row level security;
alter table public.tax_statement_emails enable row level security;
alter table public.tax_statements enable row level security;

revoke all on public.tax_statement_years from anon, authenticated;
revoke all on public.tax_statement_emails from anon, authenticated;
revoke all on public.tax_statements from anon, authenticated;

-- ---------------------------------------------------------------------
-- 4. Keep DAC7 data when an account is deleted
-- ---------------------------------------------------------------------
-- payments.teacher_profile_id was ON DELETE SET NULL and teacher_compliance
-- ON DELETE CASCADE. The constraints are looked up, not assumed by name.
do $dac7_keep$
declare
  c record;
begin
  for c in
    select con.conname, con.conrelid::regclass as tbl
      from pg_constraint con
      join pg_attribute a on a.attrelid = con.conrelid and a.attnum = any (con.conkey)
     where con.contype = 'f'
       and ((con.conrelid = 'public.payments'::regclass and a.attname = 'teacher_profile_id')
         or (con.conrelid in ('public.teacher_compliance'::regclass,
                              'public.teacher_payout_profile'::regclass,
                              'public.teacher_tax_ids'::regclass) and a.attname = 'profile_id'))
  loop
    execute format('alter table %s drop constraint %I', c.tbl, c.conname);
  end loop;
end
$dac7_keep$;

-- Without the cascade, this removes the countries of everyone who has nothing
-- to report, as before. A trigger, so it also holds for a deletion made from
-- the dashboard.
create or replace function public.drop_compliance_unless_reported()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  delete from public.teacher_compliance
   where profile_id = old.id
     and not exists (
       select 1 from public.payments p
        where p.teacher_profile_id = old.id and p.kind = 'lesson'
          and p.status in ('pending', 'paid', 'partially_refunded', 'refunded', 'disputed'));
  return null;
end;
$$;

revoke all on function public.drop_compliance_unless_reported() from public, anon, authenticated;

drop trigger if exists profiles_drop_compliance on public.profiles;
create trigger profiles_drop_compliance
  after delete on public.profiles
  for each row execute function public.drop_compliance_unless_reported();

-- country_close_impact (20261201200000) counted every teacher_compliance row
-- as a teacher: leave the deleted ones out. Otherwise unchanged.
create or replace function public.country_close_impact(p_codes text[])
returns table (iso2 text, teachers integer, waiting_payouts integer, waiting_cents bigint)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select c.iso2,
         (select count(*)::int from teacher_compliance tc
            join profiles pr on pr.id = tc.profile_id
           where tc.establishment_country = c.iso2) as teachers,
         (select count(*)::int
            from payments p
            join teacher_compliance tc on tc.profile_id = p.teacher_profile_id
           where tc.establishment_country = c.iso2
             and p.kind = 'lesson'
             and p.transfer_status in ('scheduled', 'processing', 'held')) as waiting_payouts,
         (select coalesce(sum(p.teacher_amount_cents), 0)::bigint
            from payments p
            join teacher_compliance tc on tc.profile_id = p.teacher_profile_id
           where tc.establishment_country = c.iso2
             and p.kind = 'lesson'
             and p.transfer_status in ('scheduled', 'processing', 'held')) as waiting_cents
    from countries c
   where public.is_admin()
     and c.iso2 = any(p_codes)
     and cardinality(p_codes) <= 300
   order by c.iso2;
$$;

revoke all on function public.country_close_impact(text[]) from public, anon;
grant execute on function public.country_close_impact(text[]) to authenticated;

-- ---------------------------------------------------------------------
-- Verification. Should return one row:
--   years_exists = true, years_rls = true, years_policies = 0,
--   years_anon_any_privilege = false, years_authenticated_any_privilege = false,
--   emails_exists = true, emails_rls = true, emails_policies = 0,
--   emails_anon_any_privilege = false, emails_authenticated_any_privilege = false,
--   emails_first_send_at = true, statements_exists = true, statements_rls = true,
--   statements_policies = 0, statements_anon_any_privilege = false,
--   statements_authenticated_any_privilege = false,
--   dac7_foreign_keys_left = 0, compliance_trigger = true,
--   lessons_already_without_teacher = 0 (more than 0: accounts deleted before
--   this migration; those lessons can't be attributed by the export)
-- ---------------------------------------------------------------------
select
  to_regclass('public.tax_statement_years') is not null as years_exists,
  coalesce((select c.relrowsecurity from pg_class c
            where c.oid = to_regclass('public.tax_statement_years')), false) as years_rls,
  (select count(*) from pg_policies
    where schemaname = 'public' and tablename = 'tax_statement_years') as years_policies,
  (has_table_privilege('anon', 'public.tax_statement_years', 'select,insert,update,delete,truncate,references,trigger')
    or has_any_column_privilege('anon', 'public.tax_statement_years', 'select,insert,update,references')) as years_anon_any_privilege,
  (has_table_privilege('authenticated', 'public.tax_statement_years', 'select,insert,update,delete,truncate,references,trigger')
    or has_any_column_privilege('authenticated', 'public.tax_statement_years', 'select,insert,update,references')) as years_authenticated_any_privilege,
  to_regclass('public.tax_statement_emails') is not null as emails_exists,
  coalesce((select c.relrowsecurity from pg_class c
            where c.oid = to_regclass('public.tax_statement_emails')), false) as emails_rls,
  (select count(*) from pg_policies
    where schemaname = 'public' and tablename = 'tax_statement_emails') as emails_policies,
  (has_table_privilege('anon', 'public.tax_statement_emails', 'select,insert,update,delete,truncate,references,trigger')
    or has_any_column_privilege('anon', 'public.tax_statement_emails', 'select,insert,update,references')) as emails_anon_any_privilege,
  (has_table_privilege('authenticated', 'public.tax_statement_emails', 'select,insert,update,delete,truncate,references,trigger')
    or has_any_column_privilege('authenticated', 'public.tax_statement_emails', 'select,insert,update,references')) as emails_authenticated_any_privilege,
  exists (select 1 from information_schema.columns
           where table_schema = 'public' and table_name = 'tax_statement_emails'
             and column_name = 'first_send_at') as emails_first_send_at,
  to_regclass('public.tax_statements') is not null as statements_exists,
  coalesce((select c.relrowsecurity from pg_class c
            where c.oid = to_regclass('public.tax_statements')), false) as statements_rls,
  (select count(*) from pg_policies
    where schemaname = 'public' and tablename = 'tax_statements') as statements_policies,
  (has_table_privilege('anon', 'public.tax_statements', 'select,insert,update,delete,truncate,references,trigger')
    or has_any_column_privilege('anon', 'public.tax_statements', 'select,insert,update,references')) as statements_anon_any_privilege,
  (has_table_privilege('authenticated', 'public.tax_statements', 'select,insert,update,delete,truncate,references,trigger')
    or has_any_column_privilege('authenticated', 'public.tax_statements', 'select,insert,update,references')) as statements_authenticated_any_privilege,
  (select count(*) from pg_constraint con
     join pg_attribute a on a.attrelid = con.conrelid and a.attnum = any (con.conkey)
    where con.contype = 'f'
      and ((con.conrelid = 'public.payments'::regclass and a.attname = 'teacher_profile_id')
        or (con.conrelid in ('public.teacher_compliance'::regclass,
                             'public.teacher_payout_profile'::regclass,
                             'public.teacher_tax_ids'::regclass) and a.attname = 'profile_id'))) as dac7_foreign_keys_left,
  exists (select 1 from pg_trigger
           where tgname = 'profiles_drop_compliance' and tgrelid = 'public.profiles'::regclass) as compliance_trigger,
  (select count(*) from public.payments
    where kind = 'lesson' and teacher_profile_id is null
      and status in ('paid', 'partially_refunded')) as lessons_already_without_teacher;
