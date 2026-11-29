-- App gaps found by the legal drafting review (docs/legal/).
--
--   1. payments.late_fee_pct: the late-cancellation fee is fixed when the
--      learner books (stripe-checkout stores the teacher's current
--      teacher_rules.late_fee_pct on the payment row); cancel-session uses the
--      stored value. Payments made before this change keep NULL and fall back to
--      the teacher's current rule, as before.
--      No RPC is needed to SHOW the fee before payment: teacher_rules is
--      readable by every authenticated user (policy "Any authenticated can read
--      teacher rules", 20260912000000), so the app selects late_fee_pct from
--      teacher_rules where profile_id = <teacher> (no row = the default, 50).
--   2. teacher_seller_type(uuid[]): 'professional' / 'private' for a list of
--      teachers, and nothing else about their payout profile.
--   3. session_reviews: a teacher can say the learner did not come, or contest
--      a no-show report; Artium reviews. Teacher RPCs, an admin list RPC, and
--      the admin resolves through the admin-payment-action edge function.
--   4. platform_settings 'learner_limits'
--   (also: cancellation_events kind 'contest_upheld', session_reviews.outcome): the no-show / booking-block limits
--      as admin-editable settings (read by report-no-show and stripe-checkout).
--
-- Vocabulary: "teacher" is profiles.role 'student', "learner" is role 'learner'.
--
-- Run this in the Supabase SQL editor, after 20261202000000. RE-RUNNABLE.
-- DEPLOY ORDER: this migration first; then stripe-checkout, cancel-session,
-- report-no-show, admin-payment-action, release-transfers.
--
-- NOTE: this replaces public.platform_settings_audit() (it keeps logging the
-- commission rate exactly as before and now also logs 'learner_limits'), and
-- adds two policies on platform_settings. Because of those, the
-- "write_policy_commission_only" column of 20261201100000's verification query
-- (every write policy mentions artium_commission_rate) will now read FALSE.
-- That is expected: the new 'learner limits admin update' policy is limited to
-- the learner_limits key. Likewise the "settings_policies" total in Stage 5's
-- query no longer applies; this file checks its own policies by name instead.

-- ---------------------------------------------------------------------
-- 1. payments.late_fee_pct
-- ---------------------------------------------------------------------
alter table public.payments add column if not exists late_fee_pct int;

alter table public.payments drop constraint if exists payments_late_fee_pct_check;
alter table public.payments add constraint payments_late_fee_pct_check
  check (late_fee_pct is null or late_fee_pct between 50 and 100);

-- payments has column-level SELECT grants (Stage 5): a new column is invisible
-- without one. Additive; the payer and the teacher see it through the existing
-- row policies. Not a secret: it is the fee the learner agreed to.
grant select (late_fee_pct) on public.payments to authenticated;

-- Backfill: lesson payments that are pending, paid or partially refunded and
-- have no stored fee get the teacher's CURRENT rule (default 50). This
-- snapshots the fee at migration time: a teacher who edits their rule later
-- no longer changes the fee on these bookings. Only NULLs are touched, so a
-- re-run changes nothing.
update public.payments p
   set late_fee_pct = coalesce(
         (select r.late_fee_pct from public.teacher_rules r where r.profile_id = p.teacher_profile_id), 50)
 where p.kind = 'lesson'
   and p.status in ('pending', 'paid', 'partially_refunded')
   and p.late_fee_pct is null;

-- ---------------------------------------------------------------------
-- 2. teacher_seller_type()
-- ---------------------------------------------------------------------
-- No row for a teacher with no submitted payout profile (or no legal_status).
create or replace function public.teacher_seller_type(p_ids uuid[])
returns table (profile_id uuid, seller_type text)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select pp.profile_id,
         case when pp.legal_status in ('sole_trader', 'company', 'association') then 'professional'
              else 'private' end
    from public.teacher_payout_profile pp
   where pp.profile_id = any(p_ids)
     and cardinality(p_ids) <= 500
     and pp.legal_status in ('individual', 'sole_trader', 'company', 'association');
$$;

revoke all on function public.teacher_seller_type(uuid[]) from public, anon;
grant execute on function public.teacher_seller_type(uuid[]) to authenticated;

-- ---------------------------------------------------------------------
-- 2b. cancellation_events: new kind 'contest_upheld'
-- ---------------------------------------------------------------------
-- A warning on the learner when an admin upholds a teacher's no-show contest.
-- No money moves. It counts toward the booking block (stripe-checkout) and the
-- heads-up count (cancel-session): both count late_cancel + no_show_report +
-- contest_upheld. The original check was inline
-- (kind in ('late_cancel', 'no_show_report')); drop whatever check mentions
-- kind, then add the extended one.
do $$
declare r record;
begin
  for r in
    select conname from pg_constraint
    where conrelid = 'public.cancellation_events'::regclass and contype = 'c'
      and pg_get_constraintdef(oid) ilike '%kind%'
  loop
    execute format('alter table public.cancellation_events drop constraint %I', r.conname);
  end loop;
end $$;
alter table public.cancellation_events add constraint cancellation_events_kind_check
  check (kind in ('late_cancel', 'no_show_report', 'contest_upheld'));

-- One upheld-contest warning per session, enforced by the database. (No such
-- index for 'no_show_report': that kind already exists in production data and
-- could hold duplicates from old races; resolve_session_review de-duplicates
-- it itself.)
create unique index if not exists cancellation_events_contest_upheld_idx
  on public.cancellation_events (session_id) where kind = 'contest_upheld';

-- ---------------------------------------------------------------------
-- 3. session_reviews
-- ---------------------------------------------------------------------
create table if not exists public.session_reviews (
  id uuid primary key default gen_random_uuid(),
  lesson_session_id uuid not null references public.lesson_sessions(id) on delete cascade,
  kind text not null check (kind in ('learner_absent', 'no_show_contest', 'no_show_disputed')),
  opened_by uuid,
  message text check (message is null or char_length(message) <= 1000),
  status text not null default 'open' check (status in ('open', 'resolved')),
  resolution_note text,
  resolved_by uuid,
  resolved_at timestamptz,
  created_at timestamptz not null default now()
);

-- How an admin resolved it. Required for 'no_show_contest' (teacher_right adds
-- a 'contest_upheld' warning on the learner, no money moves); optional elsewhere.
-- (add column if not exists, so a re-run on an existing table also gets it.)
alter table public.session_reviews add column if not exists outcome text;
alter table public.session_reviews drop constraint if exists session_reviews_outcome_check;
alter table public.session_reviews add constraint session_reviews_outcome_check
  check (outcome is null or outcome in ('teacher_right', 'learner_right'));

-- One review of each kind per session: this is what makes "one per session"
-- race-proof in the RPCs and in report-no-show.
create unique index if not exists session_reviews_session_kind_idx
  on public.session_reviews (lesson_session_id, kind);
create index if not exists session_reviews_status_idx
  on public.session_reviews (status, created_at);

alter table public.session_reviews enable row level security;

-- Read only, and only these columns. message, resolution_note, resolved_by and
-- opened_by are NOT readable by clients (one party's account of events, and the
-- admin's internal note); admins get them through admin_session_reviews().
-- No insert / update / delete grant: rows are written by the RPCs below,
-- report-no-show and resolve_session_review (service role).
-- FUTURE COLUMNS need an explicit grant to be visible.
revoke all on public.session_reviews from anon, authenticated;
grant select (id, lesson_session_id, kind, status, outcome, created_at, resolved_at)
  on public.session_reviews to authenticated;

drop policy if exists "session reviews read" on public.session_reviews;
create policy "session reviews read" on public.session_reviews
  for select to authenticated
  using (
    public.is_admin()
    or exists (
      select 1 from public.lesson_sessions s
       where s.id = session_reviews.lesson_session_id
         and (s.teacher_id = auth.uid() or s.learner_id = auth.uid())
    )
  );

-- Errors (exception message, SQLSTATE P0001):
--   not_allowed      caller is not the session's teacher (or not signed in, or no such session)
--   wrong_state      session not in the state this needs (not confirmed + paid, unreadable time; for contest, not 'no_show',
--                    or the session already has a learner_absent / no_show_disputed review)
--   too_early        absent only from 15 minutes after the session's start
--   too_late         outside the window (7 days after start / 14 days after the report)
--   already_reported a review of this kind already exists for the session
--   invalid_message  message empty (contest only) or over 1000 characters
create or replace function public.teacher_mark_learner_absent(p_session uuid, p_message text)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  s record;
  start_at timestamptz;
  msg text := nullif(btrim(coalesce(p_message, '')), '');
  new_id uuid;
begin
  if auth.uid() is null then raise exception 'not_allowed'; end if;
  select id, teacher_id, session_date, session_time, status, paid
    into s from public.lesson_sessions where id = p_session;
  if not found or s.teacher_id is distinct from auth.uid() then raise exception 'not_allowed'; end if;
  if s.status <> 'confirmed' or s.paid is not true then raise exception 'wrong_state'; end if;
  if msg is not null and char_length(msg) > 1000 then raise exception 'invalid_message'; end if;

  if s.session_time !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' then raise exception 'wrong_state'; end if;
  start_at := (s.session_date + s.session_time::time) at time zone 'Europe/Paris';
  -- Not before start + 15 minutes: the learner gets time to arrive and to
  -- report first.
  if start_at + interval '15 minutes' > now() then raise exception 'too_early'; end if;
  if start_at < now() - interval '7 days' then raise exception 'too_late'; end if;

  begin
    insert into public.session_reviews (lesson_session_id, kind, opened_by, message)
    values (s.id, 'learner_absent', auth.uid(), msg)
    returning id into new_id;
  exception when unique_violation then
    raise exception 'already_reported';
  end;
  return new_id;
end;
$$;

revoke all on function public.teacher_mark_learner_absent(uuid, text) from public, anon;
grant execute on function public.teacher_mark_learner_absent(uuid, text) to authenticated;

create or replace function public.teacher_contest_no_show(p_session uuid, p_message text)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  s record;
  reported_at timestamptz;
  msg text := nullif(btrim(coalesce(p_message, '')), '');
  new_id uuid;
begin
  if auth.uid() is null then raise exception 'not_allowed'; end if;
  select id, teacher_id, status, updated_at
    into s from public.lesson_sessions where id = p_session;
  if not found or s.teacher_id is distinct from auth.uid() then raise exception 'not_allowed'; end if;
  if s.status <> 'no_show' then raise exception 'wrong_state'; end if;
  if msg is null or char_length(msg) > 1000 then raise exception 'invalid_message'; end if;
  -- A teacher who already said "the learner didn't come" (or whose claim the
  -- learner's report put under review) is in the dispute path: no second contest.
  if exists (select 1 from public.session_reviews x
              where x.lesson_session_id = s.id and x.kind in ('learner_absent', 'no_show_disputed')) then
    raise exception 'wrong_state';
  end if;

  -- When the learner reported it (cancellation_events), else when the session
  -- last changed.
  select max(e.created_at) into reported_at
    from public.cancellation_events e
   where e.session_id = s.id and e.kind = 'no_show_report';
  reported_at := coalesce(reported_at, s.updated_at);
  if reported_at < now() - interval '14 days' then raise exception 'too_late'; end if;

  begin
    insert into public.session_reviews (lesson_session_id, kind, opened_by, message)
    values (s.id, 'no_show_contest', auth.uid(), msg)
    returning id into new_id;
  exception when unique_violation then
    raise exception 'already_reported';
  end;
  return new_id;
end;
$$;

revoke all on function public.teacher_contest_no_show(uuid, text) from public, anon;
grant execute on function public.teacher_contest_no_show(uuid, text) to authenticated;

-- Admin list. p_status: 'open' (default), 'resolved' or 'all'. Empty unless
-- is_admin(). The payment is the session's latest settled lesson payment.
-- teacher_marked_absent_at / learner_reported_at = created_at of the session's
-- learner_absent / no_show_disputed review; teacher_absent_marks = that
-- teacher's learner_absent reviews; teacher_disputes_lost = disputed reviews on
-- that teacher's sessions resolved 'learner_right'.
-- learner_warnings = the learner's 'contest_upheld' events, and
-- learner_recent_events = their late_cancel + no_show_report + contest_upheld
-- events, both over the last learner_limits.booking_block_days days (30 if the
-- setting is missing or invalid): the same window the booking block uses.
drop function if exists public.admin_session_reviews(text);
create or replace function public.admin_session_reviews(p_status text default 'open')
returns table (
  id uuid,
  lesson_session_id uuid,
  kind text,
  opened_by uuid,
  message text,
  status text,
  outcome text,
  resolution_note text,
  resolved_by uuid,
  resolved_at timestamptz,
  created_at timestamptz,
  session_date date,
  session_time text,
  session_status text,
  teacher_name text,
  learner_name text,
  payment_id uuid,
  payment_status text,
  transfer_status text,
  learner_warnings bigint,
  learner_recent_events bigint,
  teacher_marked_absent_at timestamptz,
  learner_reported_at timestamptz,
  teacher_absent_marks bigint,
  teacher_disputes_lost bigint
)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  with lim as (
    select coalesce(
      (select (ps.value->>'booking_block_days')::int
         from public.platform_settings ps
        where ps.key = 'learner_limits'
          and jsonb_typeof(ps.value->'booking_block_days') = 'number'
          and (ps.value->>'booking_block_days')::numeric between 1 and 365
          and (ps.value->>'booking_block_days')::numeric = trunc((ps.value->>'booking_block_days')::numeric)),
      30) as days
  )
  select r.id, r.lesson_session_id, r.kind, r.opened_by, r.message, r.status, r.outcome,
         r.resolution_note, r.resolved_by, r.resolved_at, r.created_at,
         s.session_date, s.session_time, s.status,
         tp.name, lp.name,
         pay.id, pay.status, pay.transfer_status,
         (select count(*) from public.cancellation_events e
           where e.learner_id = s.learner_id and e.kind = 'contest_upheld'
             and e.created_at >= now() - make_interval(days => lim.days)),
         (select count(*) from public.cancellation_events e
           where e.learner_id = s.learner_id
             and e.kind in ('late_cancel', 'no_show_report', 'contest_upheld')
             and e.created_at >= now() - make_interval(days => lim.days)),
         (select min(x.created_at) from public.session_reviews x
           where x.lesson_session_id = r.lesson_session_id and x.kind = 'learner_absent'),
         (select min(x.created_at) from public.session_reviews x
           where x.lesson_session_id = r.lesson_session_id and x.kind = 'no_show_disputed'),
         (select count(*) from public.session_reviews x
            join public.lesson_sessions xs on xs.id = x.lesson_session_id
           where x.kind = 'learner_absent' and xs.teacher_id = s.teacher_id),
         (select count(*) from public.session_reviews x
            join public.lesson_sessions xs on xs.id = x.lesson_session_id
           where x.kind = 'no_show_disputed' and x.status = 'resolved' and x.outcome = 'learner_right'
             and xs.teacher_id = s.teacher_id)
    from public.session_reviews r
    cross join lim
    join public.lesson_sessions s on s.id = r.lesson_session_id
    left join public.profiles tp on tp.id = s.teacher_id
    left join public.profiles lp on lp.id = s.learner_id
    left join lateral (
      select p.id, p.status, p.transfer_status
        from public.payments p
       where p.lesson_session_id = r.lesson_session_id and p.kind = 'lesson'
         and p.status in ('paid', 'partially_refunded', 'refunded', 'disputed')
       order by p.created_at desc
       limit 1
    ) pay on true
   where public.is_admin()
     and case coalesce(p_status, 'open')
           when 'open' then r.status = 'open'
           when 'resolved' then r.status = 'resolved'
           when 'all' then true
           else false
         end
   -- Open first; disputed no-shows before everything else; oldest open first.
   order by (r.status = 'open') desc, (r.kind = 'no_show_disputed') desc,
            case when r.status = 'open' then r.created_at end asc, r.created_at desc, r.id desc
   limit 500;
$$;

revoke all on function public.admin_session_reviews(text) from public, anon;
grant execute on function public.admin_session_reviews(text) to authenticated;

-- Resolve a review in ONE transaction (service role only; called by
-- admin-payment-action after it has written the audit entry).
-- Errors (exception message): review_not_found, already_resolved,
-- note_required (note 1..500), outcome_required (kinds no_show_contest and
-- no_show_disputed need teacher_right / learner_right; for learner_absent it is
-- optional and an invalid value is ignored).
-- teacher_right adds ONE strike on the session's learner, in the same
-- transaction as the resolve:
--   no_show_contest  + teacher_right -> cancellation_events 'contest_upheld'
--   no_show_disputed + teacher_right -> cancellation_events 'no_show_report'
--                                       (the strike report-no-show held back)
-- learner_right adds nothing. Returns the review's kind.
create or replace function public.resolve_session_review(p_review uuid, p_outcome text, p_note text, p_admin uuid)
returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  r record;
  note text := btrim(coalesce(p_note, ''));
  outc text := case when p_outcome in ('teacher_right', 'learner_right') then p_outcome else null end;
  learner uuid;
begin
  select id, kind, status, lesson_session_id into r
    from public.session_reviews where id = p_review for update;
  if not found then raise exception 'review_not_found'; end if;
  if r.status <> 'open' then raise exception 'already_resolved'; end if;
  if char_length(note) < 1 or char_length(note) > 500 then raise exception 'note_required'; end if;
  if r.kind in ('no_show_contest', 'no_show_disputed') and outc is null then raise exception 'outcome_required'; end if;

  update public.session_reviews
     set status = 'resolved', outcome = outc, resolution_note = note,
         resolved_by = p_admin, resolved_at = now()
   where id = r.id and status = 'open';
  if not found then raise exception 'already_resolved'; end if;

  if outc = 'teacher_right' and r.kind in ('no_show_contest', 'no_show_disputed') then
    select learner_id into learner from public.lesson_sessions where id = r.lesson_session_id;
    if learner is not null then
      if r.kind = 'no_show_contest' then
        insert into public.cancellation_events (learner_id, session_id, kind)
        values (learner, r.lesson_session_id, 'contest_upheld')
        on conflict do nothing;  -- the partial unique index above
      else
        -- No unique index for this kind (see above): de-duplicate here. The
        -- review row lock above already serialises resolves of this session.
        insert into public.cancellation_events (learner_id, session_id, kind)
        select learner, r.lesson_session_id, 'no_show_report'
         where not exists (select 1 from public.cancellation_events e
                            where e.session_id = r.lesson_session_id and e.kind = 'no_show_report');
      end if;
    end if;
  end if;
  return r.kind;
end;
$$;

revoke all on function public.resolve_session_review(uuid, text, text, uuid) from public, anon, authenticated;
grant execute on function public.resolve_session_review(uuid, text, text, uuid) to service_role;

-- admin_payments' 'attention' filter (20261202000000) already lists every
-- transfer_status 'held' row, and report-no-show parks a disputed payment as
-- held / 'no_show_disputed', so it needs no change.

-- ---------------------------------------------------------------------
-- 4. platform_settings 'learner_limits'
-- ---------------------------------------------------------------------
insert into public.platform_settings (key, value)
values ('learner_limits', '{"no_show_reports_max": 3, "no_show_reports_days": 90, "booking_block_events": 5, "booking_block_days": 30}'::jsonb)
on conflict (key) do nothing;

-- Whole numbers only: events 1..50, days 1..365 (the functions apply the same
-- bounds and fall back to these defaults if a value is missing or invalid).
alter table public.platform_settings drop constraint if exists platform_settings_learner_limits_range;
alter table public.platform_settings add constraint platform_settings_learner_limits_range
  check (key <> 'learner_limits' or (
    jsonb_typeof(value) = 'object'
    and case when jsonb_typeof(value->'no_show_reports_max') = 'number'
             then (value->>'no_show_reports_max')::numeric between 1 and 50
              and (value->>'no_show_reports_max')::numeric = trunc((value->>'no_show_reports_max')::numeric)
             else false end
    and case when jsonb_typeof(value->'no_show_reports_days') = 'number'
             then (value->>'no_show_reports_days')::numeric between 1 and 365
              and (value->>'no_show_reports_days')::numeric = trunc((value->>'no_show_reports_days')::numeric)
             else false end
    and case when jsonb_typeof(value->'booking_block_events') = 'number'
             then (value->>'booking_block_events')::numeric between 1 and 50
              and (value->>'booking_block_events')::numeric = trunc((value->>'booking_block_events')::numeric)
             else false end
    and case when jsonb_typeof(value->'booking_block_days') = 'number'
             then (value->>'booking_block_days')::numeric between 1 and 365
              and (value->>'booking_block_days')::numeric = trunc((value->>'booking_block_days')::numeric)
             else false end
  ));

-- Column grants from Stage 5 already allow select (key, value, updated_at) and
-- update (value); only the row policies are per key.
drop policy if exists "learner limits admin read" on public.platform_settings;
create policy "learner limits admin read" on public.platform_settings
  for select to authenticated
  using (public.is_admin() and key = 'learner_limits');

drop policy if exists "learner limits admin update" on public.platform_settings;
create policy "learner limits admin update" on public.platform_settings
  for update to authenticated
  using (public.is_admin() and key = 'learner_limits')
  with check (public.is_admin() and key = 'learner_limits');

-- Same function and trigger as Stage 5 (commission branch unchanged), plus the
-- learner_limits branch. The trigger itself is already attached.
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
-- Verification: run after the migration. Expected values in the comment.
-- ---------------------------------------------------------------------
--   late_fee_col = true, late_fee_check = true, late_fee_learner_can_read = true,
--   reviews_rls = true, reviews_policies = 1, reviews_client_can_write = false,
--   seller_type_anon = false, seller_type_auth = true,
--   rpcs_auth = 4 (teacher_mark_learner_absent, teacher_contest_no_show, admin_session_reviews, teacher_seller_type; resolve_session_review is service_role only),
--   rpcs_anon = 0, limits_row = true, limits_policies = 2,
--   audit_triggers = 2,
--   outcome_col = true, kind_allows_contest_upheld = true, reviews_returns_learner_warnings = true,
--   reviews_client_reads_message = false, reviews_client_reads_status = true,
--   resolve_fn_client_exec = false, resolve_fn_service_exec = true, contest_upheld_unique_idx = true,
--   reviews_returns_teacher_track_record = true, late_fee_null_open_payments = 0
select
  exists (select 1 from information_schema.columns
          where table_schema = 'public' and table_name = 'payments' and column_name = 'late_fee_pct') as late_fee_col,
  exists (select 1 from pg_constraint where conname = 'payments_late_fee_pct_check') as late_fee_check,
  has_column_privilege('authenticated', 'public.payments', 'late_fee_pct', 'select') as late_fee_learner_can_read,
  coalesce((select c.relrowsecurity from pg_class c where c.oid = to_regclass('public.session_reviews')), false) as reviews_rls,
  (select count(*) from pg_policies where schemaname = 'public' and tablename = 'session_reviews') as reviews_policies,
  (has_table_privilege('authenticated', 'public.session_reviews', 'insert,update,delete,truncate')
    or has_any_column_privilege('authenticated', 'public.session_reviews', 'insert,update')) as reviews_client_can_write,
  has_function_privilege('anon', 'public.teacher_seller_type(uuid[])', 'execute') as seller_type_anon,
  has_function_privilege('authenticated', 'public.teacher_seller_type(uuid[])', 'execute') as seller_type_auth,
  (select count(*) from (values
      ('public.teacher_mark_learner_absent(uuid,text)'), ('public.teacher_contest_no_show(uuid,text)'),
      ('public.admin_session_reviews(text)'), ('public.teacher_seller_type(uuid[])')) f(sig)
    where has_function_privilege('authenticated', f.sig, 'execute')) as rpcs_auth,
  (select count(*) from (values
      ('public.teacher_mark_learner_absent(uuid,text)'), ('public.teacher_contest_no_show(uuid,text)'),
      ('public.admin_session_reviews(text)')) f(sig)
    where has_function_privilege('anon', f.sig, 'execute')) as rpcs_anon,
  exists (select 1 from public.platform_settings where key = 'learner_limits') as limits_row,
  (select count(*) from pg_policies where schemaname = 'public' and tablename = 'platform_settings'
     and policyname in ('learner limits admin read', 'learner limits admin update')) as limits_policies,
  (select count(*) from pg_trigger
    where tgname in ('platform_settings_audit', 'commission_overrides_audit') and not tgisinternal) as audit_triggers,
  exists (select 1 from information_schema.columns
          where table_schema = 'public' and table_name = 'session_reviews' and column_name = 'outcome') as outcome_col,
  exists (select 1 from pg_constraint
          where conrelid = 'public.cancellation_events'::regclass and contype = 'c'
            and pg_get_constraintdef(oid) ilike '%contest_upheld%') as kind_allows_contest_upheld,
  coalesce((select 'learner_warnings' = any (proargnames) from pg_proc
             where oid = 'public.admin_session_reviews(text)'::regprocedure), false) as reviews_returns_learner_warnings,
  has_column_privilege('authenticated', 'public.session_reviews', 'message', 'select') as reviews_client_reads_message,
  has_column_privilege('authenticated', 'public.session_reviews', 'status', 'select') as reviews_client_reads_status,
  (has_function_privilege('authenticated', 'public.resolve_session_review(uuid,text,text,uuid)', 'execute')
    or has_function_privilege('anon', 'public.resolve_session_review(uuid,text,text,uuid)', 'execute')) as resolve_fn_client_exec,
  has_function_privilege('service_role', 'public.resolve_session_review(uuid,text,text,uuid)', 'execute') as resolve_fn_service_exec,
  exists (select 1 from pg_indexes where schemaname = 'public' and indexname = 'cancellation_events_contest_upheld_idx') as contest_upheld_unique_idx,
  coalesce((select 'teacher_disputes_lost' = any (proargnames) from pg_proc
             where oid = 'public.admin_session_reviews(text)'::regprocedure), false) as reviews_returns_teacher_track_record,
  (select count(*) from public.payments
    where kind = 'lesson' and status in ('pending', 'paid', 'partially_refunded') and late_fee_pct is null) as late_fee_null_open_payments;
