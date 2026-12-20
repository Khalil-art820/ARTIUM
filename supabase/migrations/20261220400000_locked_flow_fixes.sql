-- Locked flow, review fixes: audit the two new platform_settings keys.
--
-- platform_settings_audit() (last defined in 20261203000000_legal_review_fixes.sql)
-- logs a change to artium_commission_rate and learner_limits. The locked flow adds
-- two more keys that move money, so a change to either now leaves a row in
-- admin_audit_log too:
--   charge_flow            the switch between today's flow and the locked flow
--   withdraw_cushion_cents the amount kept back from "safe to withdraw"
-- Both are service-role / SQL-editor settings (no client policy exists for them),
-- so the audit row's actor is empty, like the other rows written from the editor.
--
-- The two earlier branches are copied unchanged. The trigger itself is already
-- attached (it fires on UPDATE only; an INSERT of a new key is not logged).
--
-- Run order: this file only; no function needs redeploying for it. The code
-- changes (stripe-webhook, release-transfers, admin-payment-action, stripe-checkout)
-- need no new column: they use the ones from 20261220000000_locked_flow.sql.
-- Idempotent.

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
  elsif new.key = 'learner_limits' and new.value is distinct from old.value then
    perform public.write_audit_log(
      'learner_limits.update', 'platform_settings', new.key,
      jsonb_build_object('from', old.value, 'to', new.value)
    );
  elsif new.key = 'charge_flow' and new.value is distinct from old.value then
    perform public.write_audit_log(
      'charge_flow.update', 'platform_settings', new.key,
      jsonb_build_object('from', old.value, 'to', new.value)
    );
  elsif new.key = 'withdraw_cushion_cents' and new.value is distinct from old.value then
    perform public.write_audit_log(
      'withdraw_cushion.update', 'platform_settings', new.key,
      jsonb_build_object('from', old.value, 'to', new.value)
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

-- ---------------------------------------------------------------------
-- Verification: one row. Expected:
--   audits_charge_flow = true, audits_withdraw_cushion = true,
--   audits_commission = true, audits_learner_limits = true,
--   trigger_exists = true, fn_client_executable = false
-- ---------------------------------------------------------------------
select
  pg_get_functiondef('public.platform_settings_audit()'::regprocedure) like '%charge_flow.update%' as audits_charge_flow,
  pg_get_functiondef('public.platform_settings_audit()'::regprocedure) like '%withdraw_cushion.update%' as audits_withdraw_cushion,
  pg_get_functiondef('public.platform_settings_audit()'::regprocedure) like '%commission.update%' as audits_commission,
  pg_get_functiondef('public.platform_settings_audit()'::regprocedure) like '%learner_limits.update%' as audits_learner_limits,
  exists (select 1 from pg_trigger where tgname = 'platform_settings_audit'
           and tgrelid = 'public.platform_settings'::regclass and not tgisinternal) as trigger_exists,
  (has_function_privilege('anon', 'public.platform_settings_audit()', 'execute')
    or has_function_privilege('authenticated', 'public.platform_settings_audit()', 'execute')) as fn_client_executable;
