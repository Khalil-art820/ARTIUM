-- Security batch 2 (audit 2026-12-21, M7-M11): users can no longer approve their own content.
-- Applied BY HAND by the owner in the Supabase SQL editor. Idempotent: safe to re-run.
-- No edge function needs deploying. The app changes (two new error sentences) are optional
-- and compatible with the old database.
--
-- Every guard below acts only for the browser (JWT role 'authenticated') and only when the
-- caller is not an admin (public.is_admin()). The service role (edge functions, webhook,
-- cron) and the SQL editor have no JWT role 'authenticated', so they are untouched.

-- =====================================================================
-- 1. student_tracks (M7): the owner cannot approve their own recording.
-- =====================================================================
-- What the app does with tracks: the owner INSERTS (status 'pending') and DELETES; an admin
-- (Recordings screen) updates status / rejection_reason / decided_at. The owner never
-- updates a track, so locking those columns for non-admins changes nothing visible.
-- If an owner changes the audio, title, composer, file name, length or rights box of an
-- approved or rejected track by other means, the track goes back to 'pending' (the admin sees it in the queue again; it is no longer played on
-- the radio until re-approved). Who can read tracks is unchanged.
create or replace function public.guard_student_track()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  claims jsonb := nullif(current_setting('request.jwt.claims', true), '')::jsonb;
begin
  if claims->>'role' is distinct from 'authenticated' or public.is_admin() then
    return new;
  end if;

  if tg_op = 'INSERT' then
    new.status := 'pending';
    new.decided_at := null;
    new.rejection_reason := null;
    new.created_at := now();
    return new;
  end if;

  new.user_id := old.user_id;
  new.created_at := old.created_at;
  new.status := old.status;
  new.decided_at := old.decided_at;
  new.rejection_reason := old.rejection_reason;
  if old.status <> 'pending' and (
       new.audio_url is distinct from old.audio_url
    or new.title is distinct from old.title
    or new.composer is distinct from old.composer
    or new.audio_name is distinct from old.audio_name
    or new.duration_seconds is distinct from old.duration_seconds
    or new.rights_confirmed is distinct from old.rights_confirmed
  ) then
    new.status := 'pending';
    new.decided_at := null;
    new.rejection_reason := null;
  end if;
  return new;
end;
$$;

revoke all on function public.guard_student_track() from public, anon, authenticated;

drop trigger if exists trg_guard_student_track on public.student_tracks;
create trigger trg_guard_student_track
  before insert or update on public.student_tracks
  for each row execute function public.guard_student_track();

-- Audio swap through storage: an owner may delete their own object in student-audio and
-- upload different audio at the SAME path, so an approved track would keep playing under
-- its approval. The upload policy now refuses a path that any student_tracks row already
-- names. audio_url holds the plain object path (e.g. tracks/<ts>-<rand>.mp3, set from the
-- upload path in App.jsx), so the match is exact equality, no suffix matching. The app
-- uploads to a fresh random path BEFORE inserting the row, so normal uploads are
-- unaffected; delete / admin-delete policies are untouched. The helper is security definer
-- because other people's pending rows are invisible to the uploader under RLS.
create or replace function public.audio_path_in_use(p text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (select 1 from student_tracks where audio_url = p);
$$;

revoke all on function public.audio_path_in_use(text) from public, anon;
grant execute on function public.audio_path_in_use(text) to authenticated;

drop policy if exists "audio upload own" on storage.objects;
create policy "audio upload own" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'student-audio' and not public.audio_path_in_use(name));

-- =====================================================================
-- 2. promotions (M8): a new promotion is always 'pending'.
-- =====================================================================
-- The app inserts from the client in two places, both with status 'pending':
--   free weekly spotlight: kind 'free_weekly' + slot_date (a Saturday it picked);
--   paid promotion:        kind 'paid' + caption / proposed_date / proposed_time (no slot_date).
-- (The webhook / edge functions never insert into promotions; payment is a separate row.)
-- Only an admin updates a promotion (existing policy), so only INSERT needs a guard.
-- kind is already limited to 'paid' / 'free_weekly' by a CHECK constraint.
create or replace function public.guard_promotion_insert()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  claims jsonb := nullif(current_setting('request.jwt.claims', true), '')::jsonb;
begin
  if claims->>'role' is distinct from 'authenticated' or public.is_admin() then
    return new;
  end if;

  if new.kind = 'free_weekly' and new.slot_date is null then
    raise exception 'promotion_needs_slot';
  end if;
  if new.kind = 'paid' then
    new.slot_date := null;
  end if;

  new.status := 'pending';
  new.decided_at := null;
  new.rejection_reason := null;
  new.created_at := now();
  return new;
end;
$$;

revoke all on function public.guard_promotion_insert() from public, anon, authenticated;

drop trigger if exists trg_guard_promotion_insert on public.promotions;
create trigger trg_guard_promotion_insert
  before insert on public.promotions
  for each row execute function public.guard_promotion_insert();

-- =====================================================================
-- 3. Concerts at creation (M9): guards used to run on UPDATE only.
-- =====================================================================
-- A new inquiry is 'open', unsigned, between two different people, and the pianist must be
-- an approved student who is still open to concerts (profiles.concert_open; the app lists
-- only those, and the column defaults to true). A new offer always starts 'proposed'
-- (the table default; the other side accepts or declines it later through the existing
-- update guard). concert_messages needs nothing: its insert rule already requires being a
-- party to the inquiry and sender = me.
create or replace function public.guard_concert_inquiry_insert()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  claims jsonb := nullif(current_setting('request.jwt.claims', true), '')::jsonb;
begin
  if claims->>'role' is distinct from 'authenticated' or public.is_admin() then
    return new;
  end if;

  if new.pianist_id = new.hirer_id then
    raise exception 'concert_with_yourself';
  end if;
  if not exists (
    select 1 from public.profiles p
    where p.id = new.pianist_id
      and p.role = 'student'
      and p.approved is true
      and p.concert_open is not false
  ) then
    raise exception 'pianist_not_bookable';
  end if;

  new.status := 'open';
  new.hirer_signed_name := null;
  new.hirer_signed_at := null;
  new.pianist_signed_name := null;
  new.pianist_signed_at := null;
  return new;
end;
$$;

revoke all on function public.guard_concert_inquiry_insert() from public, anon, authenticated;

drop trigger if exists trg_guard_concert_inquiry_insert on public.concert_inquiries;
create trigger trg_guard_concert_inquiry_insert
  before insert on public.concert_inquiries
  for each row execute function public.guard_concert_inquiry_insert();

create or replace function public.guard_concert_offer_insert()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  claims jsonb := nullif(current_setting('request.jwt.claims', true), '')::jsonb;
begin
  if claims->>'role' is distinct from 'authenticated' or public.is_admin() then
    return new;
  end if;
  new.status := 'proposed';
  return new;
end;
$$;

revoke all on function public.guard_concert_offer_insert() from public, anon, authenticated;

drop trigger if exists trg_guard_concert_offer_insert on public.concert_offers;
create trigger trg_guard_concert_offer_insert
  before insert on public.concert_offers
  for each row execute function public.guard_concert_offer_insert();

-- =====================================================================
-- 4. student_verifications (M10): applicants cannot write the "machine checks".
-- =====================================================================
-- The app's only insert (App.jsx insertVerificationRequest) sends exactly: user_id, name,
-- personal_email, kind, document_url, document_name, conservatory_id, conservatory_email,
-- conservatory_name, conservatory_address, status. Insert is now granted for those columns
-- only (extracted, extraction_*, document_sha256, decision_reason, notified_at, ... are
-- not writable from the browser), and a trigger forces the rest to their starting values.
-- verify-document / notify-decision / admin screens use the service role or UPDATE, which
-- this does not change.
-- document_url is NOT tied to a per-user prefix: proofs are uploaded as
-- proofs/<timestamp>-<random>.<ext> during signup, before the row exists, so there is no
-- prefix to enforce (delete-account relies on the stored path, as before).
revoke insert on public.student_verifications from anon, authenticated;
grant insert (user_id, name, personal_email, kind, document_url, document_name,
              conservatory_id, conservatory_email, conservatory_name, conservatory_address, status)
  on public.student_verifications to authenticated;

create or replace function public.guard_verification_insert()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  claims jsonb := nullif(current_setting('request.jwt.claims', true), '')::jsonb;
begin
  if claims->>'role' is distinct from 'authenticated' or public.is_admin() then
    return new;
  end if;
  new.status := 'pending';
  new.extracted := null;
  new.extraction_status := 'none';
  new.extraction_error := null;
  new.document_sha256 := null;
  new.decision_reason := null;
  new.notified_at := null;
  return new;
end;
$$;

revoke all on function public.guard_verification_insert() from public, anon, authenticated;

drop trigger if exists trg_guard_verification_insert on public.student_verifications;
create trigger trg_guard_verification_insert
  before insert on public.student_verifications
  for each row execute function public.guard_verification_insert();

-- =====================================================================
-- 5. Unapproved accounts: no messages, no connection requests (M11).
-- =====================================================================
-- public.is_member() = approved student, OR admin, OR any account whose role is not
-- 'student' (learners, hirers and other roles have no approval step). Admins are members.
-- Exception on purpose: anyone may message an admin (a waiting or rejected student can
-- still write to the team). Admin -> anyone is covered because admins are members.
-- Edge functions that insert system messages use the service role (no policy applies).
create or replace function public.dm_recipient_is_admin(p uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce((select is_admin from profiles where id = p), false);
$$;

revoke all on function public.dm_recipient_is_admin(uuid) from public, anon;
grant execute on function public.dm_recipient_is_admin(uuid) to authenticated;

drop policy if exists "Sender can insert own message" on public.direct_messages;
create policy "Sender can insert own message" on public.direct_messages
  for insert
  with check (auth.uid() = sender_id and sender_id <> recipient_id
              and not public.dm_is_blocked(sender_id, recipient_id)
              and (public.is_member() or public.dm_recipient_is_admin(recipient_id)));

-- Connection requests: both sides approved students, neither has blocked the other.
-- (The rest of the function is unchanged from 20261018000000_connections.sql.)
create or replace function public.enforce_connection()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    if not exists (select 1 from profiles where id = new.requester_id and role = 'student')
       or not exists (select 1 from profiles where id = new.addressee_id and role = 'student') then
      raise exception 'Connections are between conservatory students.';
    end if;
    if not exists (select 1 from profiles where id = new.requester_id and approved is true)
       or not exists (select 1 from profiles where id = new.addressee_id and approved is true) then
      raise exception 'Connections are between approved members.';
    end if;
    if public.dm_is_blocked(new.requester_id, new.addressee_id) then
      raise exception 'You can''t connect with this member.';
    end if;
    if (select count(*) from connections
         where requester_id = new.requester_id and created_at > now() - interval '24 hours') >= 40 then
      raise exception 'You have sent a lot of requests today. Try again tomorrow.';
    end if;
    new.status := 'pending';
    new.responded_at := null;
    return new;
  end if;

  if old.status <> 'pending' or new.status <> 'accepted' then
    raise exception 'A connection request can only be accepted.';
  end if;
  new.responded_at := now();
  return new;
end $$;

-- =====================================================================
-- Verification: one row, every value must be true.
-- =====================================================================
select
  -- true: tracks guard exists
  exists (select 1 from pg_trigger where tgname = 'trg_guard_student_track'
          and tgrelid = 'public.student_tracks'::regclass and tgenabled <> 'D') as track_guard,
  -- true: the audio upload policy refuses a path a track already uses, and keeps the bucket condition
  exists (select 1 from pg_policies where schemaname = 'storage' and tablename = 'objects'
          and policyname = 'audio upload own' and cmd = 'INSERT'
          and with_check like '%audio_path_in_use%' and with_check like '%student-audio%') as audio_upload_no_reuse,
  -- true: the track guard resets on content edits and pins / stamps created_at
  (select pg_get_functiondef('public.guard_student_track()'::regprocedure) like '%rights_confirmed is distinct%'
      and pg_get_functiondef('public.guard_student_track()'::regprocedure) like '%created_at := old.created_at%'
      and pg_get_functiondef('public.guard_student_track()'::regprocedure) like '%created_at := now()%') as track_guard_content_reset,
  -- true: the promotions guard stamps created_at
  (select pg_get_functiondef('public.guard_promotion_insert()'::regprocedure) like '%created_at := now()%') as promotion_created_at,
  -- true: promotions insert guard exists
  exists (select 1 from pg_trigger where tgname = 'trg_guard_promotion_insert'
          and tgrelid = 'public.promotions'::regclass and tgenabled <> 'D') as promotion_guard,
  -- true: both concert insert guards exist
  (select count(*) = 2 from pg_trigger where tgname in ('trg_guard_concert_inquiry_insert', 'trg_guard_concert_offer_insert')
     and tgenabled <> 'D') as concert_insert_guards,
  -- true: verification insert guard exists
  exists (select 1 from pg_trigger where tgname = 'trg_guard_verification_insert'
          and tgrelid = 'public.student_verifications'::regclass and tgenabled <> 'D') as verification_guard,
  -- true: the browser can write the applicant's fields but not the machine-check columns
  has_column_privilege('authenticated', 'public.student_verifications', 'personal_email', 'INSERT')
    and not has_column_privilege('authenticated', 'public.student_verifications', 'extracted', 'INSERT')
    and not has_column_privilege('authenticated', 'public.student_verifications', 'extraction_status', 'INSERT')
    and not has_column_privilege('authenticated', 'public.student_verifications', 'document_sha256', 'INSERT')
    as verification_columns_locked,
  -- true: the message insert rule asks for a member (or an admin recipient) and checks blocks
  exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'direct_messages'
          and cmd = 'INSERT' and with_check like '%is_member%' and with_check like '%dm_is_blocked%') as dm_requires_member,
  -- true: the connection trigger now checks approval and blocks
  (select pg_get_functiondef('public.enforce_connection()'::regprocedure) like '%approved is true%'
      and pg_get_functiondef('public.enforce_connection()'::regprocedure) like '%dm_is_blocked%') as connection_checks;

-- =====================================================================
-- READ-ONLY queries for the owner (run separately; not part of the migration).
-- =====================================================================
-- (a) Tracks / promotions that may have been self-approved: admin approval always stamps
--     decided_at, a forged 'approved' usually does not (a clever forger could send decided_at).
--   select id, user_id, title, created_at from public.student_tracks where status = 'approved' and decided_at is null;
--   select id, user_id, kind, created_at from public.promotions where status = 'approved' and decided_at is null;
--
-- (b) Concert inquiries / offers that were created already past the start:
--   select id, status, hirer_id, pianist_id, created_at from public.concert_inquiries
--   where (hirer_signed_at is not null or pianist_signed_at is not null or status <> 'open')
--     and not exists (select 1 from public.concert_offers o where o.inquiry_id = concert_inquiries.id);
--   select id, status, hirer_id, pianist_id from public.concert_inquiries
--   where status in ('agreed', 'confirmed')
--     and not exists (select 1 from public.concert_offers o where o.inquiry_id = concert_inquiries.id and o.status = 'accepted');
--   select o.id, o.inquiry_id, o.version, o.created_by, o.created_at, i.created_at as inquiry_created_at
--   from public.concert_offers o join public.concert_inquiries i on i.id = o.inquiry_id
--   where o.status = 'accepted' order by o.created_at;   -- accepted offers: look for ones accepted at creation
--
-- (c) Verification rows whose "machine checks" were not written by verify-document
--     (the function always stamps extracted->>'model'):
--   select id, user_id, name, extraction_status, created_at from public.student_verifications
--   where (extracted is not null or document_sha256 is not null or extraction_status <> 'none')
--     and (extracted is null or extracted->>'model' is null);
--
-- (d) Messages and connection requests sent by people who are not (or not yet) members:
--   select m.id, m.sender_id, p.name, p.role, p.approved, m.recipient_id, m.created_at
--   from public.direct_messages m join public.profiles p on p.id = m.sender_id
--   where not (p.approved is true or p.is_admin is true or p.role is distinct from 'student');
--   select c.id, c.requester_id, c.addressee_id, c.status, c.created_at
--   from public.connections c
--   where not exists (select 1 from public.profiles p where p.id = c.requester_id and p.approved is true)
--      or not exists (select 1 from public.profiles p where p.id = c.addressee_id and p.approved is true);
