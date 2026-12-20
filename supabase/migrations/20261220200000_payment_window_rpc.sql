-- Lets the app show "Payment opens on <date>" without asking Stripe.
--
-- get_payment_window() returns the charge_flow switch as the app needs it:
--   {"mode": "separate" | "locked", "window_days": 1..80}
-- read exactly like supabase/functions/_shared/chargeFlow.ts: anything but
-- mode 'locked' is 'separate'; a missing, non-integer or out-of-range
-- window_days is 30; no row at all = separate, 30. In 'locked' mode a lesson
-- can be paid from (start - window_days days); stripe-checkout enforces it.
--
-- platform_settings stays service-role only; this function exposes just these
-- two values, to signed-in users only.
--
-- Run order: after 20261220000000_locked_flow.sql (it only reads the row that
-- file inserts, and works without it). No function deploy needed.

create or replace function public.get_payment_window()
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select jsonb_build_object(
    'mode',
      case when s.v->>'mode' = 'locked' then 'locked' else 'separate' end,
    'window_days',
      case
        when jsonb_typeof(s.v->'window_days') = 'number'
         and (s.v->>'window_days') ~ '^[0-9]+$'
         and (s.v->>'window_days')::int between 1 and 80
          then (s.v->>'window_days')::int
        else 30
      end
  )
  from (select (select value from public.platform_settings where key = 'charge_flow') as v) s;
$$;

revoke all on function public.get_payment_window() from public, anon, authenticated;
grant execute on function public.get_payment_window() to authenticated;

-- Verification: expect {"mode": "separate", "window_days": 30} until the switch
-- is flipped, anon_can_execute = false, authenticated_can_execute = true.
select
  public.get_payment_window() as payment_window,
  has_function_privilege('anon', 'public.get_payment_window()', 'execute') as anon_can_execute,
  has_function_privilege('authenticated', 'public.get_payment_window()', 'execute') as authenticated_can_execute;
