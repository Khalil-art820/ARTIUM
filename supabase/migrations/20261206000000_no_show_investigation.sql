-- No-show claims are investigated before any refund (owner decision 2026-11-30),
-- with dispute evidence, plus fixes 4 and 6.
--
-- Run this in the Supabase SQL editor, after 20261205000100. RE-RUNNABLE.
-- Needs pg_cron / pg_net / the 'release_transfers_secret' Vault secret and
-- check_release_secret() from 20261130000000 (stage 5).
--
-- DEPLOY ORDER: this migration first, then the edge functions:
--   npx supabase functions deploy report-no-show respond-no-show admin-payment-action release-transfers delete-account --yes
--   npx supabase functions deploy settle-no-show-claims --no-verify-jwt --yes
-- (the cron job below starts calling settle-no-show-claims within 10 minutes; until it
-- is deployed the call just fails and is retried by the next tick, nothing is lost).
--
-- THE FLOW
--   1. Learner reports (report-no-show -> open_no_show_claim): review kind 'no_show_claim',
--      stage 'awaiting_teacher', respond_by = now + 48 h; session 'no_show'; payout held
--      ('held' / last_transfer_error 'no_show_claim') unless already sent. No refund.
--      If the teacher had already marked the learner absent, kind 'no_show_disputed',
--      stage 'awaiting_admin' (no 48 h window), payout held 'no_show_disputed'.
--   2. Teacher (respond-no-show): 'admitted' -> refund + transfer reversal, closed
--      learner_right; 'contested' + message -> stage 'awaiting_admin'.
--   3. No reply by respond_by -> settle-no-show-claims refunds automatically.
--   4. Learner adds their side: learner_add_statement(review, message), once, while
--      stage = 'awaiting_admin'.
--   5. Admin decides (admin-payment-action resolve_review): the money follows.
--   stage: awaiting_teacher -> awaiting_admin -> closed (status 'resolved' exactly when closed).
--   settlement (money still to move after a decision): NULL = nothing to move,
--      'pending' -> 'done' | 'needs_admin'.
--
-- ERRORS (exception message, SQLSTATE P0001)
--   learner_add_statement: not_allowed (not signed in / not this session's learner / no such review),
--     wrong_state (review not in stage awaiting_admin, or not a no-show kind), already_added,
--     invalid_message (empty or over 1000 characters)
--   log_join_click: not_allowed (not signed in / not the teacher or learner of the pair / no
--     lesson_room_links row for the pair), invalid_provider. A click within a minute of the
--     same caller+pair+provider is skipped silently (returns normally).
--   admin_dispute_messages: not_allowed (not an admin), review_not_found,
--     terms_not_accepted (either party's profiles.terms_version < '2026-11-30.1' or no acceptance time);
--     an empty window after acceptance returns zero rows, no error
--   resolve_session_review (service role): review_not_found, already_resolved,
--     awaiting_teacher, note_required, outcome_required
--   open_no_show_claim (service role): not_allowed, wrong_state, session_confirmed,
--     payment_not_found, already_reported
--   teacher_contest_no_show: now also wrong_state when a no_show_claim exists.

-- ---------------------------------------------------------------------
-- 1. session_reviews: new kind, stage, teacher reply, statements, settlement
-- ---------------------------------------------------------------------
do $$
declare r record;
begin
  for r in
    select conname from pg_constraint
    where conrelid = 'public.session_reviews'::regclass and contype = 'c'
      and pg_get_constraintdef(oid) ilike '%kind%'
  loop
    execute format('alter table public.session_reviews drop constraint %I', r.conname);
  end loop;
end $$;
alter table public.session_reviews add constraint session_reviews_kind_check
  check (kind in ('learner_absent', 'no_show_contest', 'no_show_disputed', 'no_show_claim'));

alter table public.session_reviews
  add column if not exists stage text not null default 'awaiting_admin',
  add column if not exists respond_by timestamptz,
  add column if not exists teacher_reply text,
  add column if not exists teacher_replied_at timestamptz,
  add column if not exists teacher_message text,
  add column if not exists learner_statement text,
  add column if not exists learner_statement_at timestamptz,
  add column if not exists settlement text,
  add column if not exists settlement_attempts int not null default 0;

alter table public.session_reviews drop constraint if exists session_reviews_stage_check;
alter table public.session_reviews drop constraint if exists session_reviews_teacher_reply_check;
alter table public.session_reviews drop constraint if exists session_reviews_settlement_check;
alter table public.session_reviews drop constraint if exists session_reviews_texts_check;
alter table public.session_reviews drop constraint if exists session_reviews_stage_status_check;

-- Existing rows: open ones wait for Artium (the old model), resolved ones are closed.
update public.session_reviews set stage = 'closed' where status = 'resolved' and stage <> 'closed';

alter table public.session_reviews add constraint session_reviews_stage_check
  check (stage in ('awaiting_teacher', 'awaiting_admin', 'closed'));
alter table public.session_reviews add constraint session_reviews_stage_status_check
  check ((status = 'resolved') = (stage = 'closed'));
alter table public.session_reviews add constraint session_reviews_teacher_reply_check
  check (teacher_reply is null or teacher_reply in ('admitted', 'contested'));
alter table public.session_reviews add constraint session_reviews_settlement_check
  check (settlement is null or settlement in ('pending', 'done', 'needs_admin'));
alter table public.session_reviews add constraint session_reviews_texts_check
  check ((teacher_message is null or char_length(teacher_message) <= 1000)
     and (learner_statement is null or char_length(learner_statement) <= 1000));

create index if not exists session_reviews_expiry_idx
  on public.session_reviews (respond_by) where stage = 'awaiting_teacher';
create index if not exists session_reviews_settlement_idx
  on public.session_reviews (resolved_at) where settlement = 'pending';

-- Clients read ONLY these columns. NEVER message, teacher_message, learner_statement,
-- resolution_note, resolved_by, opened_by, settlement*: those are for admins, through
-- admin_session_reviews(). (Column grants: a new column is invisible without one.)
revoke all on public.session_reviews from anon, authenticated;
grant select (id, lesson_session_id, kind, status, stage, outcome, created_at, resolved_at,
              respond_by, teacher_reply, teacher_replied_at, learner_statement_at)
  on public.session_reviews to authenticated;

-- ---------------------------------------------------------------------
-- 2. Fix 6: a deleted person's lessons, reviews and confirmations stay
-- ---------------------------------------------------------------------
-- lesson_sessions.teacher_id / learner_id become nullable and ON DELETE SET NULL.
-- session_reviews / session_confirmations hang off lesson_sessions (cascade from the
-- SESSION, which is no longer deleted), so they stay. payments already SET NULL
-- (payer_user_id, teacher_profile_id, lesson_session_id). The other party keeps
-- access: every policy on these tables is "auth.uid() = teacher_id / in (teacher_id,
-- learner_id)", which a NULL on the other side doesn't affect. The BEFORE UPDATE
-- triggers on lesson_sessions return at once for the service role / cascade (no JWT).
-- NOT preserved: cancellation_events.learner_id (cascade, abuse-cap log of the deleted
-- learner), direct_messages (cascade), lesson_room_links and session_join_clicks (cascade).
alter table public.lesson_sessions alter column teacher_id drop not null;
alter table public.lesson_sessions alter column learner_id drop not null;

do $$
declare r record;
begin
  for r in
    select c.conname
      from pg_constraint c
      join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
     where c.conrelid = 'public.lesson_sessions'::regclass
       and c.contype = 'f'
       and c.confrelid = 'public.profiles'::regclass
       and array_length(c.conkey, 1) = 1
       and a.attname in ('teacher_id', 'learner_id')
  loop
    execute format('alter table public.lesson_sessions drop constraint %I', r.conname);
  end loop;
end $$;
alter table public.lesson_sessions add constraint lesson_sessions_teacher_id_fkey
  foreign key (teacher_id) references public.profiles(id) on delete set null;
alter table public.lesson_sessions add constraint lesson_sessions_learner_id_fkey
  foreign key (learner_id) references public.profiles(id) on delete set null;

-- LOW1: confirm_session_took_place from 20261205000000, one change: the party check uses
-- IS DISTINCT FROM because a deleted party's id is now NULL ("not in" with a NULL is never true).
create or replace function public.confirm_session_took_place(p_session uuid)
returns table (teacher_confirmed_at timestamptz, learner_confirmed_at timestamptz)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
#variable_conflict use_column
declare
  s record;
  start_at timestamptz;
  v_t timestamptz;
  v_l timestamptz;
begin
  if auth.uid() is null then raise exception 'not_allowed'; end if;

  select id, teacher_id, learner_id, session_date, session_time, status, paid
    into s from public.lesson_sessions where id = p_session for update;
  if not found or (auth.uid() is distinct from s.teacher_id and auth.uid() is distinct from s.learner_id) then
    raise exception 'not_allowed';
  end if;

  if s.status <> 'confirmed' or s.paid is not true then raise exception 'wrong_state'; end if;
  if exists (select 1 from public.session_reviews r where r.lesson_session_id = s.id) then
    raise exception 'wrong_state';
  end if;
  if s.session_time !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' then raise exception 'wrong_state'; end if;

  start_at := (s.session_date + s.session_time::time) at time zone 'Europe/Paris';
  if start_at > now() then raise exception 'too_early'; end if;
  if start_at < now() - interval '7 days' then raise exception 'too_late'; end if;

  insert into public.session_confirmations as c (session_id, teacher_confirmed_at, learner_confirmed_at)
  values (
    s.id,
    case when auth.uid() = s.teacher_id then now() end,
    case when auth.uid() = s.learner_id then now() end
  )
  on conflict (session_id) do update set
    teacher_confirmed_at = coalesce(c.teacher_confirmed_at, excluded.teacher_confirmed_at),
    learner_confirmed_at = coalesce(c.learner_confirmed_at, excluded.learner_confirmed_at),
    updated_at = now()
  returning c.teacher_confirmed_at, c.learner_confirmed_at into v_t, v_l;

  return query select v_t, v_l;
end;
$$;

revoke all on function public.confirm_session_took_place(uuid) from public, anon;
grant execute on function public.confirm_session_took_place(uuid) to authenticated;

-- ---------------------------------------------------------------------
-- 3. open_no_show_claim: the learner's report, in ONE transaction (service role only)
-- ---------------------------------------------------------------------
-- Called by report-no-show after its window / eligibility / abuse-cap checks. Locks the
-- session, creates the review, holds an unsent payout, moves the session to 'no_show' and
-- (for a claim) records the 'no_show_report' abuse-cap event. Returns
-- { review_id, kind, respond_by, payout_already_sent }.
create or replace function public.open_no_show_claim(p_session uuid, p_learner uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  s record;
  pay record;
  v_kind text;
  v_review uuid;
  v_respond timestamptz;
begin
  select id, learner_id, status, paid into s
    from public.lesson_sessions where id = p_session for update;
  if not found or s.learner_id is distinct from p_learner then raise exception 'not_allowed'; end if;
  if s.status <> 'confirmed' or s.paid is not true then raise exception 'wrong_state'; end if;
  if exists (select 1 from public.session_confirmations c
              where c.session_id = s.id and c.learner_confirmed_at is not null) then
    raise exception 'session_confirmed';
  end if;

  select id, transfer_status into pay
    from public.payments
   where lesson_session_id = s.id and kind = 'lesson' and status in ('paid', 'partially_refunded')
   order by created_at desc limit 1
   for update;
  if not found then raise exception 'payment_not_found'; end if;

  if exists (select 1 from public.session_reviews r
              where r.lesson_session_id = s.id and r.kind = 'learner_absent') then
    v_kind := 'no_show_disputed';
  else
    v_kind := 'no_show_claim';
    v_respond := now() + interval '48 hours';
  end if;

  begin
    insert into public.session_reviews (lesson_session_id, kind, opened_by, stage, respond_by)
    values (s.id, v_kind, p_learner,
            case when v_kind = 'no_show_claim' then 'awaiting_teacher' else 'awaiting_admin' end,
            v_respond)
    returning id into v_review;
  exception when unique_violation then
    raise exception 'already_reported';
  end;

  -- An unsent payout is held; one already sent (or being sent: release-transfers
  -- re-reads the session and holds it itself) is left alone.
  -- A payment already held for another reason (payout_not_ready, country_closed, ...)
  -- keeps that reason: it is only replaced when it is null or already a no-show reason,
  -- or when the row isn't 'held' yet (then last_transfer_error is just a retry code).
  update public.payments
     set transfer_status = 'held',
         last_transfer_error = case
           when transfer_status <> 'held' or last_transfer_error is null
                or last_transfer_error in ('no_show_claim', 'no_show_disputed')
           then v_kind else last_transfer_error end,
         updated_at = now()
   where id = pay.id and transfer_status in ('none', 'scheduled', 'held', 'failed');

  update public.lesson_sessions set status = 'no_show', updated_at = now() where id = s.id;

  if v_kind = 'no_show_claim' then
    insert into public.cancellation_events (learner_id, session_id, kind)
    values (p_learner, s.id, 'no_show_report');
  end if;

  return jsonb_build_object(
    'review_id', v_review,
    'kind', v_kind,
    'respond_by', v_respond,
    'payout_already_sent', pay.transfer_status in ('transferred', 'partially_reversed')
  );
end;
$$;

revoke all on function public.open_no_show_claim(uuid, uuid) from public, anon, authenticated;
grant execute on function public.open_no_show_claim(uuid, uuid) to service_role;

-- ---------------------------------------------------------------------
-- 4. resolve_session_review: stages, the claim kind, the money flag
-- ---------------------------------------------------------------------
-- Same signature as before (service role only; admin-payment-action calls it after the
-- audit entry). Money does NOT move here: for no_show_claim and no_show_disputed the review
-- gets settlement 'pending' and admin-payment-action / settle-no-show-claims move it.
--   no_show_claim    + teacher_right -> cancellation_events 'contest_upheld' (the report's own
--                                       'no_show_report' event was recorded when it was filed)
--   no_show_contest  + teacher_right -> 'contest_upheld' (legacy: warning only, learner already refunded)
--   no_show_disputed + teacher_right -> 'no_show_report' (the strike report-no-show held back)
-- learner_right adds nothing. learner_absent: optional outcome, no money, no event.
-- A claim still in stage awaiting_teacher can't be decided ('awaiting_teacher').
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
  money boolean;
begin
  select id, kind, status, stage, lesson_session_id into r
    from public.session_reviews where id = p_review for update;
  if not found then raise exception 'review_not_found'; end if;
  if r.status <> 'open' then raise exception 'already_resolved'; end if;
  if char_length(note) < 1 or char_length(note) > 500 then raise exception 'note_required'; end if;
  if r.kind in ('no_show_contest', 'no_show_disputed', 'no_show_claim') and outc is null then
    raise exception 'outcome_required';
  end if;
  if r.stage = 'awaiting_teacher' then raise exception 'awaiting_teacher'; end if;

  money := r.kind in ('no_show_disputed', 'no_show_claim');

  update public.session_reviews
     set status = 'resolved', stage = 'closed', outcome = outc, resolution_note = note,
         resolved_by = p_admin, resolved_at = now(),
         settlement = case when money then 'pending' end
   where id = r.id and status = 'open';
  if not found then raise exception 'already_resolved'; end if;

  if outc = 'teacher_right' and r.kind in ('no_show_contest', 'no_show_disputed', 'no_show_claim') then
    select learner_id into learner from public.lesson_sessions where id = r.lesson_session_id;
    if learner is not null then
      if r.kind in ('no_show_contest', 'no_show_claim') then
        insert into public.cancellation_events (learner_id, session_id, kind)
        values (learner, r.lesson_session_id, 'contest_upheld')
        on conflict do nothing;  -- cancellation_events_contest_upheld_idx
      else
        -- No unique index for this kind: de-duplicate here. The review row lock
        -- above already serialises resolves of this session.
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

-- teacher_contest_no_show stays ONLY for legacy reports (learner already refunded under
-- the old flow): refused as soon as a no_show_claim exists. Body of 20261203000000 with
-- that one change.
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
  if exists (select 1 from public.session_reviews x
              where x.lesson_session_id = s.id
                and x.kind in ('learner_absent', 'no_show_disputed', 'no_show_claim')) then
    raise exception 'wrong_state';
  end if;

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

-- ---------------------------------------------------------------------
-- 5. learner_add_statement: the learner's side, once, after the teacher contested
-- ---------------------------------------------------------------------
create or replace function public.learner_add_statement(p_review uuid, p_message text)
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
  select r0.id, r0.kind, r0.status, r0.stage, r0.learner_statement_at, s.learner_id
    into r
    from public.session_reviews r0
    join public.lesson_sessions s on s.id = r0.lesson_session_id
   where r0.id = p_review
   for update of r0;
  if not found or r.learner_id is distinct from auth.uid() then raise exception 'not_allowed'; end if;
  if r.kind not in ('no_show_claim', 'no_show_disputed') or r.status <> 'open' or r.stage <> 'awaiting_admin' then
    raise exception 'wrong_state';
  end if;
  if r.learner_statement_at is not null then raise exception 'already_added'; end if;
  if char_length(msg) < 1 or char_length(msg) > 1000 then raise exception 'invalid_message'; end if;

  update public.session_reviews
     set learner_statement = msg, learner_statement_at = now()
   where id = r.id
  returning learner_statement_at into v_at;
  return v_at;
end;
$$;

revoke all on function public.learner_add_statement(uuid, text) from public, anon;
grant execute on function public.learner_add_statement(uuid, text) to authenticated;

-- ---------------------------------------------------------------------
-- 6. E1: dispute-evidence bucket (private) and its policies
-- ---------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
  values ('dispute-evidence', 'dispute-evidence', false, 10485760,
          array['image/png', 'image/jpeg', 'image/webp', 'application/pdf'])
  on conflict (id) do update
    set public = false, file_size_limit = 10485760,
        allowed_mime_types = array['image/png', 'image/jpeg', 'image/webp', 'application/pdf'];

-- Path {review_id}/{uploader_id}/{uuid}.{ext}. A party of the review's session, into their
-- own folder, while the review is open, at most 5 files per person per review.
create or replace function public.can_upload_dispute_evidence(p_name text)
returns boolean
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  uid uuid := auth.uid();
  v_review uuid;
begin
  if uid is null or p_name is null then return false; end if;
  if p_name !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpg|jpeg|webp|pdf)$' then
    return false;
  end if;
  if split_part(p_name, '/', 2) <> uid::text then return false; end if;
  v_review := split_part(p_name, '/', 1)::uuid;
  if not exists (
    select 1 from public.session_reviews r
      join public.lesson_sessions s on s.id = r.lesson_session_id
     where r.id = v_review and r.status = 'open'
       and (s.teacher_id = uid or s.learner_id = uid)
  ) then
    return false;
  end if;
  return (select count(*) from storage.objects o
           where o.bucket_id = 'dispute-evidence'
             and o.name like v_review::text || '/' || uid::text || '/%') < 5;
end;
$$;

revoke all on function public.can_upload_dispute_evidence(text) from public, anon;
grant execute on function public.can_upload_dispute_evidence(text) to authenticated;

-- No update / delete policy: a client can't change or remove what it uploaded.
drop policy if exists "dispute evidence upload" on storage.objects;
create policy "dispute evidence upload" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'dispute-evidence' and public.can_upload_dispute_evidence(name));

-- Admins read everything; an uploader reads only their own folder (the other party never sees it).
drop policy if exists "dispute evidence read" on storage.objects;
create policy "dispute evidence read" on storage.objects
  for select to authenticated
  using (
    bucket_id = 'dispute-evidence'
    and (public.is_admin() or split_part(name, '/', 2) = auth.uid()::text)
  );

-- ---------------------------------------------------------------------
-- 7. E2: join clicks
-- ---------------------------------------------------------------------
create table if not exists public.session_join_clicks (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.lesson_sessions(id) on delete cascade,
  teacher_id uuid not null references public.profiles(id) on delete cascade,
  learner_id uuid not null references public.profiles(id) on delete cascade,
  clicked_by uuid not null references public.profiles(id) on delete cascade,
  provider text not null check (provider in ('zoom', 'meet')),
  clicked_at timestamptz not null default now()
);

-- (a database that ran an earlier draft of this file gets the column here, nullable)
alter table public.session_join_clicks
  add column if not exists session_id uuid references public.lesson_sessions(id) on delete cascade;

create index if not exists session_join_clicks_pair_idx
  on public.session_join_clicks (teacher_id, learner_id, clicked_at);
create index if not exists session_join_clicks_throttle_idx
  on public.session_join_clicks (clicked_by, teacher_id, learner_id, provider, clicked_at);

alter table public.session_join_clicks enable row level security;

-- Admins read; nobody writes directly (log_join_click is the only way in).
revoke all on public.session_join_clicks from anon, authenticated;
grant select (id, session_id, teacher_id, learner_id, clicked_by, provider, clicked_at)
  on public.session_join_clicks to authenticated;

drop policy if exists "join clicks admin read" on public.session_join_clicks;
create policy "join clicks admin read" on public.session_join_clicks
  for select to authenticated
  using (public.is_admin());

create or replace function public.log_join_click(p_teacher uuid, p_learner uuid, p_provider text)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  uid uuid := auth.uid();
  v_session uuid;
begin
  if uid is null or (uid is distinct from p_teacher and uid is distinct from p_learner) then
    raise exception 'not_allowed';
  end if;
  if p_provider is null or p_provider not in ('zoom', 'meet') then raise exception 'invalid_provider'; end if;
  if not exists (select 1 from public.lesson_room_links l
                  where l.teacher_id = p_teacher and l.learner_id = p_learner) then
    raise exception 'not_allowed';
  end if;

  -- Only during a live lesson: a confirmed, paid session of the pair that started at most
  -- 3 hours ago or starts within the hour. Anything else is skipped silently (never an error).
  select s.id into v_session
    from public.lesson_sessions s
   where s.teacher_id = p_teacher and s.learner_id = p_learner
     and s.status = 'confirmed' and s.paid is true
     and case when s.session_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
              then (s.session_date + s.session_time::time) at time zone 'Europe/Paris' end
         between now() - interval '3 hours' and now() + interval '1 hour'
   order by s.session_date desc, s.session_time desc
   limit 1;
  if v_session is null then return; end if;

  -- At most one row per caller + pair + provider per minute; the rest are skipped silently.
  if exists (select 1 from public.session_join_clicks c
              where c.clicked_by = uid and c.teacher_id = p_teacher and c.learner_id = p_learner
                and c.provider = p_provider and c.clicked_at > now() - interval '1 minute') then
    return;
  end if;

  insert into public.session_join_clicks (session_id, teacher_id, learner_id, clicked_by, provider)
  values (v_session, p_teacher, p_learner, uid, p_provider);
end;
$$;

revoke all on function public.log_join_click(uuid, uuid, text) from public, anon;
grant execute on function public.log_join_click(uuid, uuid, text) to authenticated;

-- ---------------------------------------------------------------------
-- 8. E3: messages for the admin, behind the Terms gate (internal helper + RPC)
-- ---------------------------------------------------------------------
-- The Terms version that contains the clause allowing message review in disputes.
-- profiles.terms_version is text in the format 'YYYY-MM-DD.N', so a plain text
-- comparison orders it correctly; collate "C" makes it byte-wise (the database's
-- default collation could ignore the '-' and '.'). Revisit when N reaches 10 on a day.
-- Keep in step with TERMS_VERSION in src/lib/profiles.js.
-- Messages are only returned from the later of the two parties' terms_accepted_at on.
create or replace function public.dispute_terms_since(p_a uuid, p_b uuid)
returns timestamptz
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select case when p_a is not null and p_b is not null and p_a <> p_b
              and count(*) = 2 and count(p.terms_accepted_at) = 2
         then max(p.terms_accepted_at) end
    from public.profiles p
   where p.id in (p_a, p_b)
     and coalesce(p.terms_version, '') collate "C" >= '2026-11-30.1';
$$;

-- terms_version / terms_accepted_at are client-writable, so a profile could claim the new
-- Terms retroactively: this trigger stamps terms_accepted_at itself (the client value is
-- ignored) and admin_dispute_messages only reads messages written after both acceptances.
-- Fires only when terms_version / terms_accepted_at are in the statement; on an update that
-- doesn't change terms_version the old acceptance time is kept. Named "b" so it runs after
-- profiles_a_guard_authority.
create or replace function public.stamp_terms_accepted()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  if tg_op = 'INSERT' then
    new.terms_accepted_at := case when new.terms_version is not null then now() end;
  elsif new.terms_version is distinct from old.terms_version then
    new.terms_accepted_at := case when new.terms_version is not null then now() end;
  else
    new.terms_accepted_at := old.terms_accepted_at;
  end if;
  return new;
end;
$$;

revoke all on function public.stamp_terms_accepted() from public, anon, authenticated;

drop trigger if exists profiles_b_terms_stamp on public.profiles;
create trigger profiles_b_terms_stamp
  before insert or update of terms_version, terms_accepted_at on public.profiles
  for each row execute function public.stamp_terms_accepted();

revoke all on function public.dispute_terms_since(uuid, uuid) from public, anon, authenticated;

-- The direct messages between the two parties from 48 h before the lesson's start to
-- 48 h after the report (the review's created_at), oldest first. An unsent message has
-- unsent = true and its text replaced by '·' (that is how dm_unsend stores it). The audit
-- row is written BEFORE the rows are returned.
-- A party whose account was deleted (ids are NULL) has no messages left (they cascade):
-- the call returns no rows (and is still audited with 0 messages).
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
-- 9. E4: admin_session_reviews with the investigation data
-- ---------------------------------------------------------------------
-- Everything the old version returned, plus (after teacher_disputes_lost):
--   stage, respond_by, teacher_reply, teacher_replied_at, teacher_message,
--   learner_statement, learner_statement_at, settlement, teacher_id, learner_id,
--   teacher_evidence_count, learner_evidence_count,
--   evidence jsonb [{path, party 'teacher'|'learner', created_at}] (admins can sign the
--     paths in the dispute-evidence bucket),
--   join_clicks jsonb [{clicked_by, provider, clicked_at}] logged for THAT session within 3 h
--     of its start (at most 100),
--   messages_gate_open boolean (both parties accepted Terms '2026-11-30.1' AND have an
--     acceptance time; admin_dispute_messages only returns messages from the later of the two),
--   teacher_confirmed_at, learner_confirmed_at (session_confirmations).
-- teacher_disputes_lost now also counts no_show_claim reviews an ADMIN decided for the
-- learner (a teacher who admitted, or never replied, is not a lost dispute).
-- Order: open first, those waiting for Artium before those waiting for the teacher,
-- disputed no-shows first, oldest open first.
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
  learner_confirmed_at timestamptz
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
         sc.teacher_confirmed_at, sc.learner_confirmed_at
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
               'party', case when split_part(o.name, '/', 2) = s.teacher_id::text then 'teacher' else 'learner' end,
               'created_at', o.created_at) order by o.created_at), '[]'::jsonb) as items
        from storage.objects o
       where o.bucket_id = 'dispute-evidence'
         and o.name like r.id::text || '/%'
    ) ev on true
    left join lateral (
      -- LOW5: the cast only runs on a well-formed time (CASE), whatever the planner does.
      select case when s.session_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
                  then (s.session_date + s.session_time::time) at time zone 'Europe/Paris' end as start_at
    ) st on true
    left join lateral (
      select coalesce(jsonb_agg(jsonb_build_object(
               'clicked_by', c.clicked_by, 'provider', c.provider, 'clicked_at', c.clicked_at)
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
-- 10. Fix 4: teaching_country_blocks.teacher_was_on
-- ---------------------------------------------------------------------
-- True when teaching was actually switched OFF by the block (so the "you can teach again"
-- notice can say "switch it back on"); stays true while the same block (same country,
-- not lifted) stays open; a new block starts from what that call did. Rows that already
-- exist start at false: whether they switched teaching off was never recorded.
alter table public.teaching_country_blocks
  add column if not exists teacher_was_on boolean not null default false;
grant select (teacher_was_on) on public.teaching_country_blocks to authenticated;

-- 20261204000000 body; only teacher_was_on is new.
create or replace function public.block_teaching(p_profile uuid, p_country text)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_switched boolean;
begin
  update public.profiles set teaching_open = false
   where id = p_profile and teaching_open is true;
  v_switched := found;

  insert into public.teaching_country_blocks as b (profile_id, country, blocked_at, lifted_at, teacher_was_on)
  values (p_profile, p_country, now(), null, v_switched)
  on conflict (profile_id) do update
    set blocked_at = case when b.lifted_at is null and b.country = excluded.country
                          then b.blocked_at else now() end,
        teacher_was_on = case when b.lifted_at is null and b.country = excluded.country
                              then b.teacher_was_on or excluded.teacher_was_on else excluded.teacher_was_on end,
        country = excluded.country,
        lifted_at = null;
end;
$$;

revoke all on function public.block_teaching(uuid, text) from public, anon, authenticated;

-- ---------------------------------------------------------------------
-- 11. Cron: settle-no-show-claims every 10 minutes
-- ---------------------------------------------------------------------
-- Same mechanism as release-transfers (stage 5): the shared Vault secret is read inside the
-- job at run time, never stored in cron.job; the function checks it with check_release_secret().
-- Needs settle-no-show-claims deployed with --no-verify-jwt.
do $sched$
begin
  if exists (select 1 from cron.job where jobname = 'settle-no-show-claims') then
    perform cron.unschedule('settle-no-show-claims');
  end if;
  perform cron.schedule(
    'settle-no-show-claims',
    '*/10 * * * *',
    $job$
    select net.http_post(
      url := 'https://scvqmntiquczlvfqtvmg.supabase.co/functions/v1/settle-no-show-claims',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'release_transfers_secret')
      ),
      body := '{}'::jsonb,
      timeout_milliseconds := 30000
    );
    $job$
  );
end
$sched$;

-- ---------------------------------------------------------------------
-- Old account-deletion shortcut. The app used to call delete_own_account()
-- (created by hand, not in these migrations), which skipped every safety check
-- of the delete-account function (open disputes, owed refunds, paid lessons,
-- payouts, closing the Stripe account). The app now calls delete-account, so
-- members may no longer call the old function directly. Whatever its
-- arguments, every overload is closed; nothing happens if it doesn't exist.
-- ---------------------------------------------------------------------
do $close$
declare
  f regprocedure;
begin
  for f in select p.oid::regprocedure from pg_proc p
            join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'public' and p.proname = 'delete_own_account'
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
end
$close$;

-- ---------------------------------------------------------------------
-- Verification. Should return ONE row, every column as listed:
--   claim_kind_allowed = true, review_new_columns = 9, stage_status_check = true,
--   client_reads_private_review_text = false, client_reads_review_fields = true,
--   bucket_exists = true, bucket_private = true, bucket_limits = true,
--   evidence_policies = 2, evidence_client_can_update_delete = false,
--   clicks_table = true, clicks_rls = true, clicks_client_can_write = false, clicks_anon_can_read = false,
--   learner_statement_auth = true, learner_statement_anon = false,
--   join_click_auth = true, join_click_anon = false,
--   dispute_messages_auth = true, dispute_messages_anon = false,
--   service_only_fns_client_exec = false, definer_fns_pinned = 11, terms_stamp_trigger = true, confirm_fn_distinct_from = true, clicks_have_session_id = true,
--   admin_reviews_has_new_fields = true,
--   cron_job_exists = true, cron_schedule = '*/10 * * * *',
--   teacher_was_on_col = true, teacher_was_on_readable = true,
--   lesson_sessions_fks_set_null = 2, lesson_sessions_parties_nullable = true,
--   no_client_can_read_message_columns = true,
--   delete_shortcut_closed = true
-- ---------------------------------------------------------------------
select
  exists (select 1 from pg_constraint where conname = 'session_reviews_kind_check'
            and conrelid = 'public.session_reviews'::regclass
            and pg_get_constraintdef(oid) ilike '%no_show_claim%') as claim_kind_allowed,
  (select count(*) from information_schema.columns
    where table_schema = 'public' and table_name = 'session_reviews'
      and column_name in ('stage', 'respond_by', 'teacher_reply', 'teacher_replied_at', 'teacher_message',
                          'learner_statement', 'learner_statement_at', 'settlement', 'settlement_attempts')) as review_new_columns,
  exists (select 1 from pg_constraint where conname = 'session_reviews_stage_status_check') as stage_status_check,
  (has_column_privilege('authenticated', 'public.session_reviews', 'message', 'select')
    or has_column_privilege('authenticated', 'public.session_reviews', 'teacher_message', 'select')
    or has_column_privilege('authenticated', 'public.session_reviews', 'learner_statement', 'select')
    or has_column_privilege('authenticated', 'public.session_reviews', 'resolution_note', 'select')
    or has_column_privilege('authenticated', 'public.session_reviews', 'settlement', 'select')) as client_reads_private_review_text,
  (select bool_and(has_column_privilege('authenticated', 'public.session_reviews', c, 'select'))
     from unnest(array['id', 'lesson_session_id', 'kind', 'status', 'stage', 'outcome', 'created_at', 'resolved_at',
                       'respond_by', 'teacher_reply', 'teacher_replied_at', 'learner_statement_at']) c) as client_reads_review_fields,
  exists (select 1 from storage.buckets where id = 'dispute-evidence') as bucket_exists,
  coalesce((select not public from storage.buckets where id = 'dispute-evidence'), false) as bucket_private,
  coalesce((select file_size_limit = 10485760
              and allowed_mime_types @> array['image/png', 'image/jpeg', 'image/webp', 'application/pdf']
              and cardinality(allowed_mime_types) = 4
              from storage.buckets where id = 'dispute-evidence'), false) as bucket_limits,
  (select count(*) from pg_policies where schemaname = 'storage' and tablename = 'objects'
     and policyname in ('dispute evidence upload', 'dispute evidence read')) as evidence_policies,
  exists (select 1 from pg_policies where schemaname = 'storage' and tablename = 'objects'
            and policyname like 'dispute evidence%' and cmd in ('UPDATE', 'DELETE', 'ALL')) as evidence_client_can_update_delete,
  to_regclass('public.session_join_clicks') is not null as clicks_table,
  coalesce((select relrowsecurity from pg_class where oid = to_regclass('public.session_join_clicks')), false) as clicks_rls,
  (has_table_privilege('authenticated', 'public.session_join_clicks', 'insert,update,delete,truncate')
    or has_any_column_privilege('authenticated', 'public.session_join_clicks', 'insert,update')) as clicks_client_can_write,
  has_any_column_privilege('anon', 'public.session_join_clicks', 'select,insert,update') as clicks_anon_can_read,
  has_function_privilege('authenticated', 'public.learner_add_statement(uuid,text)', 'execute') as learner_statement_auth,
  has_function_privilege('anon', 'public.learner_add_statement(uuid,text)', 'execute') as learner_statement_anon,
  has_function_privilege('authenticated', 'public.log_join_click(uuid,uuid,text)', 'execute') as join_click_auth,
  has_function_privilege('anon', 'public.log_join_click(uuid,uuid,text)', 'execute') as join_click_anon,
  has_function_privilege('authenticated', 'public.admin_dispute_messages(uuid)', 'execute') as dispute_messages_auth,
  has_function_privilege('anon', 'public.admin_dispute_messages(uuid)', 'execute') as dispute_messages_anon,
  (has_function_privilege('authenticated', 'public.open_no_show_claim(uuid,uuid)', 'execute')
    or has_function_privilege('anon', 'public.open_no_show_claim(uuid,uuid)', 'execute')
    or has_function_privilege('authenticated', 'public.resolve_session_review(uuid,text,text,uuid)', 'execute')
    or has_function_privilege('anon', 'public.resolve_session_review(uuid,text,text,uuid)', 'execute')
    or has_function_privilege('authenticated', 'public.dispute_terms_since(uuid,uuid)', 'execute')
    or has_function_privilege('authenticated', 'public.block_teaching(uuid,text)', 'execute')) as service_only_fns_client_exec,
  (select count(*) from pg_proc
    where oid in ('public.open_no_show_claim(uuid,uuid)'::regprocedure,
                  'public.resolve_session_review(uuid,text,text,uuid)'::regprocedure,
                  'public.teacher_contest_no_show(uuid,text)'::regprocedure,
                  'public.learner_add_statement(uuid,text)'::regprocedure,
                  'public.can_upload_dispute_evidence(text)'::regprocedure,
                  'public.log_join_click(uuid,uuid,text)'::regprocedure,
                  'public.dispute_terms_since(uuid,uuid)'::regprocedure,
                  'public.admin_dispute_messages(uuid)'::regprocedure,
                  'public.admin_session_reviews(text)'::regprocedure,
                  'public.block_teaching(uuid,text)'::regprocedure,
                  'public.confirm_session_took_place(uuid)'::regprocedure)
      and prosecdef is true
      and array_to_string(proconfig, ',') like '%search_path=public, pg_temp%') as definer_fns_pinned,
  exists (select 1 from pg_trigger where tgname = 'profiles_b_terms_stamp' and tgrelid = 'public.profiles'::regclass and not tgisinternal) as terms_stamp_trigger,
  (select prosrc ilike '%is distinct from s.teacher_id%' from pg_proc where oid = 'public.confirm_session_took_place(uuid)'::regprocedure) as confirm_fn_distinct_from,
  exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'session_join_clicks' and column_name = 'session_id') as clicks_have_session_id,
  coalesce((select 'join_clicks' = any (proargnames) and 'messages_gate_open' = any (proargnames)
                   and 'stage' = any (proargnames) and 'learner_evidence_count' = any (proargnames)
                   and 'learner_confirmed_at' = any (proargnames)
              from pg_proc where oid = 'public.admin_session_reviews(text)'::regprocedure), false) as admin_reviews_has_new_fields,
  exists (select 1 from cron.job where jobname = 'settle-no-show-claims') as cron_job_exists,
  (select schedule from cron.job where jobname = 'settle-no-show-claims') as cron_schedule,
  exists (select 1 from information_schema.columns
           where table_schema = 'public' and table_name = 'teaching_country_blocks' and column_name = 'teacher_was_on') as teacher_was_on_col,
  has_column_privilege('authenticated', 'public.teaching_country_blocks', 'teacher_was_on', 'select') as teacher_was_on_readable,
  (select count(*) from pg_constraint c
     join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
    where c.conrelid = 'public.lesson_sessions'::regclass and c.contype = 'f'
      and c.confrelid = 'public.profiles'::regclass and a.attname in ('teacher_id', 'learner_id')
      and c.confdeltype = 'n') as lesson_sessions_fks_set_null,
  (select bool_and(not attnotnull) from pg_attribute
    where attrelid = 'public.lesson_sessions'::regclass and attname in ('teacher_id', 'learner_id')) as lesson_sessions_parties_nullable,
  not (has_column_privilege('authenticated', 'public.session_reviews', 'message', 'select')
       or has_column_privilege('authenticated', 'public.session_reviews', 'teacher_message', 'select')
       or has_column_privilege('authenticated', 'public.session_reviews', 'learner_statement', 'select')
       or has_table_privilege('authenticated', 'public.session_join_clicks', 'insert')
       or has_function_privilege('anon', 'public.admin_dispute_messages(uuid)', 'execute')) as no_client_can_read_message_columns,
  not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
               where n.nspname = 'public' and p.proname = 'delete_own_account'
                 and (has_function_privilege('authenticated', p.oid, 'execute')
                      or has_function_privilege('anon', p.oid, 'execute'))) as delete_shortcut_closed;
