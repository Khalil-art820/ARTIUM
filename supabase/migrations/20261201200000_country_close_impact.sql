-- What closing a country would affect, so the admin is warned before freezing
-- payouts (owner decision 2026-11-29). Used by Admin -> Countries when a
-- country's teachers are moved off "enabled", and before a Stripe sync that
-- removes countries.
--
-- Per country: how many teachers are established there, how many of their
-- lesson payouts are still waiting (scheduled / processing, or already held),
-- and the teacher share those payouts add up to. Counts and totals only:
-- nothing about who the teachers or learners are.
--
-- Admin only: the function checks is_admin() itself and returns nothing to
-- anyone else; execute is granted to signed-in members only.
--
-- Run this in the Supabase SQL editor.

create or replace function public.country_close_impact(p_codes text[])
returns table (iso2 text, teachers integer, waiting_payouts integer, waiting_cents bigint)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select c.iso2,
         (select count(*)::int from teacher_compliance tc where tc.establishment_country = c.iso2) as teachers,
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

-- Should return one row: impact_fn = true, anon_can_execute = false,
-- authenticated_can_execute = true
select
  exists (select 1 from pg_proc where proname = 'country_close_impact') as impact_fn,
  has_function_privilege('anon', 'public.country_close_impact(text[])', 'execute') as anon_can_execute,
  has_function_privilege('authenticated', 'public.country_close_impact(text[])', 'execute') as authenticated_can_execute;
