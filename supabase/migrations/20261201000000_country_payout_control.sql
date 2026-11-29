-- Owner decision 2026-11-29: the admin, not a list hidden in the server code,
-- decides which countries' teachers can be paid by Artium.
--
-- Admin -> Countries now has two switches per country for teachers:
--   * teacher_status ENABLED        (the country is open for paid lessons)
--   * stripe_connect_supported      (shown as "Payouts allowed": Stripe may
--                                    create payout accounts there)
-- A teacher can be paid only when BOTH are on. teacher_paid_lessons_enabled,
-- which checkout, teachers_taking_payments(), onboarding and the payout job
-- already read, is derived from the two, so every gate follows the admin.
--
-- stripe-connect-onboard stops using its hard-coded country list and reads
-- teacher_paid_lessons_enabled instead (deploy it after running this).
-- Stripe itself still refuses countries it doesn't support; the admin page
-- warns before allowing payouts outside the 33 Stripe documents for a French
-- platform (EU27, Liechtenstein, Norway, UK, Switzerland, Canada, US).
--
-- Run this in the Supabase SQL editor.

create or replace function public.countries_derive()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'UPDATE' then
    new.iso2 := old.iso2;
    new.name := old.name;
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

-- Re-derive only the rows whose value changes under the new rule (an
-- ENABLED country without payouts allowed). The audit trigger records it.
update public.countries
   set teacher_paid_lessons_enabled = (teacher_status = 'ENABLED' and coalesce(stripe_connect_supported, false))
 where teacher_paid_lessons_enabled is distinct from
       (teacher_status = 'ENABLED' and coalesce(stripe_connect_supported, false));

-- Should return one row:
--   inconsistent_rows = 0, payouts_allowed = 33 (unless you've changed it),
--   paid_lessons_on = the countries you've enabled for teachers with payouts allowed
select
  (select count(*) from public.countries
    where teacher_paid_lessons_enabled is distinct from
          (teacher_status = 'ENABLED' and coalesce(stripe_connect_supported, false))) as inconsistent_rows,
  (select count(*) from public.countries where stripe_connect_supported) as payouts_allowed,
  (select string_agg(iso2, ', ' order by iso2) from public.countries where teacher_paid_lessons_enabled) as paid_lessons_on;
