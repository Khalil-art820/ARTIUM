-- Yearly DAC7 statements to teachers (EU DAC7, French CGI art. 242 bis).
--
--   1. tax_statement_years: the years whose statements are published to
--      teachers.
--   2. tax_statement_emails: one row per teacher and year, the state of the
--      e-mail that carries the statement.
--
-- Both are touched only by the tax-statement edge function (service role):
-- RLS on, no policy, no grant to anon or authenticated. The figures themselves
-- are not stored; they are computed from the payments ledger on each read.
--
-- [LEGAL] No foreign key to profiles and no cascade, like the other tax
-- records: the proof that a statement was sent must outlive an account.
--
-- Run this in the Supabase SQL editor BEFORE deploying tax-statement.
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

alter table public.tax_statement_years enable row level security;
alter table public.tax_statement_emails enable row level security;

revoke all on public.tax_statement_years from anon, authenticated;
revoke all on public.tax_statement_emails from anon, authenticated;

-- ---------------------------------------------------------------------
-- Verification. Should return one row:
--   years_exists = true, years_rls = true, years_policies = 0,
--   years_anon_any_privilege = false, years_authenticated_any_privilege = false,
--   emails_exists = true, emails_rls = true, emails_policies = 0,
--   emails_anon_any_privilege = false, emails_authenticated_any_privilege = false,
--   emails_first_send_at = true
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
             and column_name = 'first_send_at') as emails_first_send_at;
