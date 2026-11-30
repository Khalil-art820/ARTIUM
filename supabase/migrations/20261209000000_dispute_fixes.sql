-- Dispute fixes (owner-approved 2026-11-30). Run in the Supabase SQL editor after
-- 20261208000000. RE-RUNNABLE.
--
--   1. teacher_add_statement + teacher_message_at (learner_add_statement already accepts
--      no_show_disputed while stage = 'awaiting_admin': unchanged).
--   2. session_reviews.public_reason + resolve_session_review(..., p_public_reason).
--   3. admin_permissions 'view_dispute_messages'; admin_dispute_messages needs it;
--      admin_session_reviews returns can_read_messages.
--   4. Admins lose direct SELECT on the dispute-evidence bucket (admin-payment-action
--      'evidence_url' is the audited way in).
--   5. admin_session_reviews: party 'deleted_account' for evidence / join clicks.
--   6. close_stale_learner_absent(): learner_absent records close themselves.
--   7. Fairer learner limits: contest_upheld on a lost disputed no-show;
--      count_unjustified_no_show_reports().
--
-- DEPLOY ORDER: this migration first, then
--   npx supabase functions deploy report-no-show respond-no-show admin-payment-action delete-account stripe-checkout cancel-session --yes
--   npx supabase functions deploy settle-no-show-claims --no-verify-jwt --yes
--   (release-transfers and stripe-webhook are untouched: no redeploy needed.)
--
-- ERRORS (exception message, SQLSTATE P0001)
--   teacher_add_statement: not_allowed, wrong_state, already_added, invalid_message
--   admin_dispute_messages: not_allowed, permission_required, review_not_found, terms_not_accepted
--   resolve_session_review (service role): as before + invalid_public_reason

-- ---------------------------------------------------------------------
-- 1 + 2. Columns
-- ---------------------------------------------------------------------
alter table public.session_reviews
  add column if not exists teacher_message_at timestamptz,
  add column if not exists public_reason text;

alter table public.session_reviews drop constraint if exists session_reviews_public_reason_check;
alter table public.session_reviews add constraint session_reviews_public_reason_check
  check (public_reason is null or char_length(public_reason) <= 500);

-- Contested claims already carry a teacher_message: date it from the reply.
update public.session_reviews
   set teacher_message_at = teacher_replied_at
 where teacher_message is not null and teacher_message_at is null and teacher_replied_at is not null;

-- Column grants are additive; message / teacher_message / resolution_note stay private.
grant select (teacher_message_at, public_reason) on public.session_reviews to authenticated;

-- ---------------------------------------------------------------------
-- 1. teacher_add_statement
-- ---------------------------------------------------------------------
create or replace function public.teacher_add_statement(p_review uuid, p_message text)
returns timestamptz
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  r record;
  msg text := btrim(coalesce(p_message, ''));
  v_at timestamptz;
begin
  if auth.uid() is null then raise exception 'not_allowed'; end if;
  select r0.id, r0.kind, r0.status, r0.stage, r0.teacher_message, s.teacher_id
    into r
    from public.session_reviews r0
    join public.lesson_sessions s on s.id = r0.lesson_session_id
   where r0.id = p_review
   for update of r0;
  if not found or r.teacher_id is distinct from auth.uid() then raise exception 'not_allowed'; end if;
  if r.kind not in ('no_show_claim', 'no_show_disputed') or r.status <> 'open' or r.stage <> 'awaiting_admin' then
    raise exception 'wrong_state';
  end if;
  if r.teacher_message is not null then raise exception 'already_added'; end if;
  if char_length(msg) < 1 or char_length(msg) > 1000 then raise exception 'invalid_message'; end if;

  update public.session_reviews
     set teacher_message = msg, teacher_message_at = now()
   where id = r.id
  returning teacher_message_at into v_at;
  return v_at;
end;
$$;

revoke all on function public.teacher_add_statement(uuid, text) from public, anon;
grant execute on function public.teacher_add_statement(uuid, text) to authenticated;

-- ---------------------------------------------------------------------
-- 2 + 7c. resolve_session_review with a public reason; lost disputed claim = contest_upheld
-- ---------------------------------------------------------------------
drop function if exists public.resolve_session_review(uuid, text, text, uuid);
create or replace function public.resolve_session_review(
  p_review uuid, p_outcome text, p_note text, p_admin uuid, p_public_reason text default null
)
returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  r record;
  note text := btrim(coalesce(p_note, ''));
  reason text := nullif(btrim(coalesce(p_public_reason, '')), '');
  outc text := case when p_outcome in ('teacher_right', 'learner_right') then p_outcome else null end;
  learner uuid;
  money boolean;
  absent record;
begin
  select id, kind, status, stage, lesson_session_id into r
    from public.session_reviews where id = p_review for update;
  if not found then raise exception 'review_not_found'; end if;
  if r.status <> 'open' then raise exception 'already_resolved'; end if;
  if char_length(note) < 1 or char_length(note) > 500 then raise exception 'note_required'; end if;
  if reason is not null and char_length(reason) > 500 then raise exception 'invalid_public_reason'; end if;
  if r.kind in ('no_show_contest', 'no_show_disputed', 'no_show_claim') and outc is null then
    raise exception 'outcome_required';
  end if;
  if r.stage = 'awaiting_teacher' then raise exception 'awaiting_teacher'; end if;

  money := r.kind in ('no_show_disputed', 'no_show_claim');

  update public.session_reviews
     set status = 'resolved', stage = 'closed', outcome = outc, resolution_note = note,
         public_reason = reason,
         resolved_by = p_admin, resolved_at = now(),
         settlement = case when money then 'pending' end
   where id = r.id and status = 'open';
  if not found then raise exception 'already_resolved'; end if;

  -- Every lost claim counts exactly once, as 'contest_upheld' (the booking-block event;
  -- unique per session). A claim's own 'no_show_report' event (report cap) was recorded
  -- when it was filed.
  if outc = 'teacher_right' and r.kind in ('no_show_contest', 'no_show_disputed', 'no_show_claim') then
    select learner_id into learner from public.lesson_sessions where id = r.lesson_session_id;
    if learner is not null then
      insert into public.cancellation_events (learner_id, session_id, kind)
      values (learner, r.lesson_session_id, 'contest_upheld')
      on conflict do nothing;  -- cancellation_events_contest_upheld_idx
    end if;
  end if;

  -- The teacher's "learner absent" record for the same session closes with the dispute,
  -- in this transaction, with the same outcome.
  if r.kind in ('no_show_disputed', 'no_show_claim') then
    for absent in
      select x.id from public.session_reviews x
       where x.lesson_session_id = r.lesson_session_id and x.kind = 'learner_absent' and x.status = 'open'
       for update
    loop
      update public.session_reviews
         set status = 'resolved', stage = 'closed', outcome = outc, resolved_at = now(),
             resolution_note = 'Closed with the related dispute.'
       where id = absent.id and status = 'open';
      perform public.write_audit_log('session_review.auto_close_learner_absent', 'session_reviews', absent.id::text,
                                     jsonb_build_object('lesson_session_id', r.lesson_session_id,
                                                        'closed_with_review', r.id, 'outcome', outc));
    end loop;
  end if;
  return r.kind;
end;
$$;

revoke all on function public.resolve_session_review(uuid, text, text, uuid, text) from public, anon, authenticated;
grant execute on function public.resolve_session_review(uuid, text, text, uuid, text) to service_role;

-- ---------------------------------------------------------------------
-- 3. Permission 'view_dispute_messages'
-- ---------------------------------------------------------------------
do $$
declare r record;
begin
  for r in
    select conname from pg_constraint
    where conrelid = 'public.admin_permissions'::regclass and contype = 'c'
      and pg_get_constraintdef(oid) ilike '%permission%'
  loop
    execute format('alter table public.admin_permissions drop constraint %I', r.conname);
  end loop;
end $$;
alter table public.admin_permissions add constraint admin_permissions_permission_check
  check (permission in ('view_tax_ids', 'view_dispute_messages'));

-- Every profile that is an admin today.
insert into public.admin_permissions (profile_id, permission)
select p.id, 'view_dispute_messages' from public.profiles p where p.is_admin is true
on conflict do nothing;

-- admin_dispute_messages: body of 20261206000000 + the permission check (before anything is read or audited).
create or replace function public.admin_dispute_messages(p_review uuid)
returns table (sender_id uuid, body text, created_at timestamptz, unsent boolean)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  r record;
  start_at timestamptz;
  msgs public.direct_messages[];
  since timestamptz;
begin
  if not public.is_admin() then raise exception 'not_allowed'; end if;
  if not public.has_admin_permission('view_dispute_messages') then raise exception 'permission_required'; end if;

  select rv.id, rv.created_at as reported_at, s.teacher_id, s.learner_id, s.session_date, s.session_time
    into r
    from public.session_reviews rv
    join public.lesson_sessions s on s.id = rv.lesson_session_id
   where rv.id = p_review;
  if not found then raise exception 'review_not_found'; end if;

  if r.teacher_id is not null and r.learner_id is not null then
    since := public.dispute_terms_since(r.teacher_id, r.learner_id);
    if since is null then raise exception 'terms_not_accepted'; end if;
  end if;

  if r.teacher_id is not null and r.learner_id is not null then
    if r.session_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' then
      start_at := (r.session_date + r.session_time::time) at time zone 'Europe/Paris';
    else
      start_at := r.session_date::timestamptz;
    end if;
    select array_agg(m order by m.created_at) into msgs
      from public.direct_messages m
     where ((m.sender_id = r.teacher_id and m.recipient_id = r.learner_id)
         or (m.sender_id = r.learner_id and m.recipient_id = r.teacher_id))
       and m.created_at >= greatest(start_at - interval '48 hours', since)
       and m.created_at <= r.reported_at + interval '48 hours';
  end if;

  perform public.write_audit_log(
    'dispute.messages_read', 'session_reviews', p_review::text,
    jsonb_build_object('by', auth.uid(), 'review_id', p_review, 'message_count', coalesce(cardinality(msgs), 0))
  );

  return query
    select x.sender_id, x.body, x.created_at, x.deleted_at is not null
      from unnest(msgs) x
     order by x.created_at, x.id;
end;
$$;

revoke all on function public.admin_dispute_messages(uuid) from public, anon;
grant execute on function public.admin_dispute_messages(uuid) to authenticated;

-- ---------------------------------------------------------------------
-- 4. Evidence bucket: uploaders read their own folder; admins go through evidence_url
-- ---------------------------------------------------------------------
-- (Upload policy unchanged: can_upload_dispute_evidence lets either party of the session
-- upload into their own folder while the review is status 'open', whatever its stage.)
drop policy if exists "dispute evidence read" on storage.objects;
create policy "dispute evidence read" on storage.objects
  for select to authenticated
  using (
    bucket_id = 'dispute-evidence'
    and split_part(name, '/', 2) = auth.uid()::text
  );

-- ---------------------------------------------------------------------
-- 6. learner_absent records close themselves
-- ---------------------------------------------------------------------
-- Started more than 48 h 10 min ago and the learner filed nothing: closed, no outcome, no money.
-- Returns how many were closed. Service role only (settle-no-show-claims calls it).
create or replace function public.close_stale_learner_absent()
returns int
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  n int := 0;
  r record;
begin
  for r in
    select rv.id, rv.lesson_session_id
      from public.session_reviews rv
      join public.lesson_sessions s on s.id = rv.lesson_session_id
     where rv.kind = 'learner_absent' and rv.status = 'open'
       and case when s.session_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
                then (s.session_date + s.session_time::time) at time zone 'Europe/Paris'
                else s.session_date::timestamptz end < now() - interval '48 hours 10 minutes'
       and not exists (select 1 from public.session_reviews x
                        where x.lesson_session_id = rv.lesson_session_id
                          and x.kind in ('no_show_claim', 'no_show_disputed'))
     order by rv.created_at
     limit 200
     for update of rv skip locked
  loop
    update public.session_reviews
       set status = 'resolved', stage = 'closed', outcome = null, resolved_at = now(),
           resolution_note = 'Closed automatically: the learner made no report within 48 hours.'
     where id = r.id and status = 'open';
    if found then
      n := n + 1;
      perform public.write_audit_log('session_review.auto_close_learner_absent', 'session_reviews', r.id::text,
                                     jsonb_build_object('lesson_session_id', r.lesson_session_id));
    end if;
  end loop;
  return n;
end;
$$;

revoke all on function public.close_stale_learner_absent() from public, anon, authenticated;
grant execute on function public.close_stale_learner_absent() to service_role;

-- Existing rows, once (a run of 200 per call; repeat until 0 if more).
select public.close_stale_learner_absent();

-- Open "learner absent" records whose session already has a decided claim / disputed review
-- close with it (same outcome as that decision).
do $$
declare a record;
begin
  for a in
    select rv.id, rv.lesson_session_id, d.id as dispute_id, d.outcome
      from public.session_reviews rv
      join lateral (
        select x.id, x.outcome from public.session_reviews x
         where x.lesson_session_id = rv.lesson_session_id
           and x.kind in ('no_show_disputed', 'no_show_claim') and x.status = 'resolved'
         order by x.resolved_at desc nulls last limit 1
      ) d on true
     where rv.kind = 'learner_absent' and rv.status = 'open'
       for update of rv
  loop
    update public.session_reviews
       set status = 'resolved', stage = 'closed', outcome = a.outcome, resolved_at = now(),
           resolution_note = 'Closed with the related dispute.'
     where id = a.id and status = 'open';
    perform public.write_audit_log('session_review.auto_close_learner_absent', 'session_reviews', a.id::text,
                                   jsonb_build_object('lesson_session_id', a.lesson_session_id,
                                                      'closed_with_review', a.dispute_id, 'outcome', a.outcome));
  end loop;
end $$;

-- ---------------------------------------------------------------------
-- 7b. Report cap: only reports NOT found justified
-- ---------------------------------------------------------------------
-- 'no_show_report' events whose session's claim / disputed review closed learner_right
-- (admin, teacher admitted, or silent teacher: all store outcome learner_right) don't count.
-- Pending, teacher_right and legacy events (no review) count. Service role only.
create or replace function public.count_unjustified_no_show_reports(p_learner uuid, p_since timestamptz)
returns int
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select count(*)::int
    from public.cancellation_events e
   where e.learner_id = p_learner and e.kind = 'no_show_report' and e.created_at >= p_since
     and not exists (select 1 from public.session_reviews r
                      where r.lesson_session_id = e.session_id
                        and r.kind in ('no_show_claim', 'no_show_disputed')
                        and r.status = 'resolved' and r.outcome = 'learner_right');
$$;

revoke all on function public.count_unjustified_no_show_reports(uuid, timestamptz) from public, anon, authenticated;
grant execute on function public.count_unjustified_no_show_reports(uuid, timestamptz) to service_role;

-- ---------------------------------------------------------------------
-- 3 + 5. admin_session_reviews: body of 20261206000000 plus
--   public_reason, teacher_message_at, can_read_messages (caller holds view_dispute_messages),
--   party 'deleted_account' / clicked_by_party, and learner_recent_events on the booking-block
--   kinds (late_cancel, contest_upheld).
-- ---------------------------------------------------------------------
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
  teacher_disputes_lost bigint,
  stage text,
  respond_by timestamptz,
  teacher_reply text,
  teacher_replied_at timestamptz,
  teacher_message text,
  learner_statement text,
  learner_statement_at timestamptz,
  settlement text,
  teacher_id uuid,
  learner_id uuid,
  teacher_evidence_count bigint,
  learner_evidence_count bigint,
  evidence jsonb,
  join_clicks jsonb,
  messages_gate_open boolean,
  teacher_confirmed_at timestamptz,
  learner_confirmed_at timestamptz,
  public_reason text,
  teacher_message_at timestamptz,
  can_read_messages boolean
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
             and e.kind in ('late_cancel', 'contest_upheld')
             and e.created_at >= now() - make_interval(days => lim.days)),
         (select min(x.created_at) from public.session_reviews x
           where x.lesson_session_id = r.lesson_session_id and x.kind = 'learner_absent'),
         (select min(x.created_at) from public.session_reviews x
           where x.lesson_session_id = r.lesson_session_id and x.kind in ('no_show_disputed', 'no_show_claim')),
         (select count(*) from public.session_reviews x
            join public.lesson_sessions xs on xs.id = x.lesson_session_id
           where x.kind = 'learner_absent' and xs.teacher_id = s.teacher_id),
         (select count(*) from public.session_reviews x
            join public.lesson_sessions xs on xs.id = x.lesson_session_id
           where x.kind in ('no_show_disputed', 'no_show_claim') and x.status = 'resolved'
             and x.outcome = 'learner_right' and x.resolved_by is not null
             and xs.teacher_id = s.teacher_id),
         r.stage, r.respond_by, r.teacher_reply, r.teacher_replied_at, r.teacher_message,
         r.learner_statement, r.learner_statement_at, r.settlement,
         s.teacher_id, s.learner_id,
         ev.t_n, ev.l_n, ev.items,
         jc.items,
         public.dispute_terms_since(s.teacher_id, s.learner_id) is not null,
         sc.teacher_confirmed_at, sc.learner_confirmed_at,
         r.public_reason, r.teacher_message_at,
         public.has_admin_permission('view_dispute_messages')
    from public.session_reviews r
    cross join lim
    join public.lesson_sessions s on s.id = r.lesson_session_id
    left join public.profiles tp on tp.id = s.teacher_id
    left join public.profiles lp on lp.id = s.learner_id
    left join public.session_confirmations sc on sc.session_id = s.id
    left join lateral (
      select p.id, p.status, p.transfer_status
        from public.payments p
       where p.lesson_session_id = r.lesson_session_id and p.kind = 'lesson'
         and p.status in ('paid', 'partially_refunded', 'refunded', 'disputed')
       order by p.created_at desc
       limit 1
    ) pay on true
    left join lateral (
      select count(*) filter (where split_part(o.name, '/', 2) = s.teacher_id::text) as t_n,
             count(*) filter (where split_part(o.name, '/', 2) = s.learner_id::text) as l_n,
             coalesce(jsonb_agg(jsonb_build_object(
               'path', o.name,
               'party', case when split_part(o.name, '/', 2) = s.learner_id::text then 'learner'
                             when split_part(o.name, '/', 2) = s.teacher_id::text then 'teacher'
                             else 'deleted_account' end,
               'created_at', o.created_at) order by o.created_at), '[]'::jsonb) as items
        from storage.objects o
       where o.bucket_id = 'dispute-evidence'
         and o.name like r.id::text || '/%'
    ) ev on true
    left join lateral (
      select case when s.session_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
                  then (s.session_date + s.session_time::time) at time zone 'Europe/Paris' end as start_at
    ) st on true
    left join lateral (
      select coalesce(jsonb_agg(jsonb_build_object(
               'clicked_by', c.clicked_by, 'provider', c.provider, 'clicked_at', c.clicked_at,
               'clicked_by_party', case when c.clicked_by = s.learner_id then 'learner'
                                        when c.clicked_by = s.teacher_id then 'teacher'
                                        else 'deleted_account' end)
               order by c.clicked_at), '[]'::jsonb) as items
        from (
          select k.clicked_by, k.provider, k.clicked_at
            from public.session_join_clicks k
           where k.session_id = s.id
             and k.clicked_at between st.start_at - interval '3 hours' and st.start_at + interval '3 hours'
           order by k.clicked_at
           limit 100
        ) c
    ) jc on true
   where public.is_admin()
     and case coalesce(p_status, 'open')
           when 'open' then r.status = 'open'
           when 'resolved' then r.status = 'resolved'
           when 'all' then true
           else false
         end
   order by (r.status = 'open') desc, (r.stage = 'awaiting_admin') desc, (r.kind = 'no_show_disputed') desc,
            case when r.status = 'open' then r.created_at end asc, r.created_at desc, r.id desc
   limit 500;
$$;

revoke all on function public.admin_session_reviews(text) from public, anon;
grant execute on function public.admin_session_reviews(text) to authenticated;

-- ---------------------------------------------------------------------
-- Verification: ONE row. Expect:
--   columns_client_readable = true, teacher_statement_auth = true, teacher_statement_anon = false,
--   permission_allowed = true, owner_has_view_dispute_messages = N (number of admins, 1 today),
--   admin_direct_bucket_read_removed = true, auto_close_fn_exists = true,
--   auto_close_fn_client_exec = false, stale_learner_absent_open = 0,
--   resolve_new_signature_service_only = true, old_resolve_signature_gone = true
-- ---------------------------------------------------------------------
select
  (has_column_privilege('authenticated', 'public.session_reviews', 'public_reason', 'select')
   and has_column_privilege('authenticated', 'public.session_reviews', 'teacher_message_at', 'select')
   and not has_column_privilege('authenticated', 'public.session_reviews', 'teacher_message', 'select')
   and not has_column_privilege('authenticated', 'public.session_reviews', 'resolution_note', 'select')) as columns_client_readable,
  has_function_privilege('authenticated', 'public.teacher_add_statement(uuid,text)', 'execute') as teacher_statement_auth,
  has_function_privilege('anon', 'public.teacher_add_statement(uuid,text)', 'execute') as teacher_statement_anon,
  exists (select 1 from pg_constraint where conrelid = 'public.admin_permissions'::regclass
            and pg_get_constraintdef(oid) ilike '%view_dispute_messages%') as permission_allowed,
  (select count(*) from public.admin_permissions where permission = 'view_dispute_messages') as owner_has_view_dispute_messages,
  exists (select 1 from pg_policies where schemaname = 'storage' and tablename = 'objects'
            and policyname = 'dispute evidence read' and qual not ilike '%is_admin%') as admin_direct_bucket_read_removed,
  to_regprocedure('public.close_stale_learner_absent()') is not null as auto_close_fn_exists,
  has_function_privilege('authenticated', 'public.close_stale_learner_absent()', 'execute') as auto_close_fn_client_exec,
  (select count(*) from public.session_reviews rv join public.lesson_sessions s on s.id = rv.lesson_session_id
    where rv.kind = 'learner_absent' and rv.status = 'open'
      and case when s.session_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
               then (s.session_date + s.session_time::time) at time zone 'Europe/Paris'
               else s.session_date::timestamptz end < now() - interval '48 hours 10 minutes') as stale_learner_absent_open,
  (has_function_privilege('service_role', 'public.resolve_session_review(uuid,text,text,uuid,text)', 'execute')
   and not has_function_privilege('authenticated', 'public.resolve_session_review(uuid,text,text,uuid,text)', 'execute')) as resolve_new_signature_service_only,
  to_regprocedure('public.resolve_session_review(uuid,text,text,uuid)') is null as old_resolve_signature_gone;
