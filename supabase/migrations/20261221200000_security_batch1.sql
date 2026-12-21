-- Security batch 1 (audit 2026-12-21): H1, M1, M2, legacy objects, bucket limits.
-- Applied BY HAND by the owner in the Supabase SQL editor. Idempotent: safe to re-run.
-- Deploy order: run this file, then `npx supabase functions deploy stripe-checkout --yes`
-- (JWT verification stays ON, as for every function except the webhook / cron ones), then
-- the app. The app change is compatible with the old database too, except that new concert
-- files go under <inquiry_id>/ (the old policy allowed any path).
--
-- *** RUN THIS FIRST, BEFORE THIS FILE (read-only): rows where teacher = learner. ***
--   select 'lesson_sessions' as src, id, teacher_id, session_date, status, paid from public.lesson_sessions where teacher_id = learner_id;
--   select 'teach_requests'  as src, id, teacher_id, null::date, status, null::boolean from public.teach_requests where teacher_id = learner_id;
-- It must return no rows. The NOT VALID check below still fires on any later UPDATE of such a
-- row (stripe-webhook, release-transfers, cancel-session would then error on it): fix or delete
-- those rows first. The other read-only queries are at the bottom of the file.

-- =====================================================================
-- 1. Concert files (H1): only the hirer and the pianist of the inquiry.
-- =====================================================================
-- New uploads: <inquiry_id>/<timestamp>-<rand>.<ext>  (src/lib/concerts.js).
-- Files uploaded before: attachments/<timestamp>-<rand>.<ext>. Their only reference is
-- concert_messages.attachment_url (the one place the app stores a path), so the legacy
-- branch lets a participant of the message's inquiry read exactly that object name.
-- The object's uploader (storage.objects.owner) must be the message's sender, so nobody can
-- claim another inquiry's file by pasting its path into their own message.
-- The first folder is compared as text, so a path like 'attachments/...' never errors on a
-- uuid cast.
drop policy if exists "concert files read all" on storage.objects;
drop policy if exists "concert files upload own" on storage.objects;
drop policy if exists "concert files read participants" on storage.objects;
drop policy if exists "concert files upload participants" on storage.objects;

create policy "concert files read participants" on storage.objects
  for select to authenticated
  using (
    bucket_id = 'concert-files'
    and (
      exists (
        select 1 from public.concert_inquiries i
        where i.id::text = (storage.foldername(storage.objects.name))[1]
          and auth.uid() in (i.hirer_id, i.pianist_id)
      )
      or (
        storage.objects.name like 'attachments/%'
        and exists (
          select 1
          from public.concert_messages m
          join public.concert_inquiries i on i.id = m.inquiry_id
          where m.attachment_url = storage.objects.name
            and storage.objects.owner = m.sender_id
            and auth.uid() in (i.hirer_id, i.pianist_id)
        )
      )
    )
  );

-- Upload only into the folder of an inquiry you are a party to. No update / delete policy
-- exists (nobody overwrites or removes a file in a negotiation), and upsert is false in the app.
create policy "concert files upload participants" on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'concert-files'
    and exists (
      select 1 from public.concert_inquiries i
      where i.id::text = (storage.foldername(storage.objects.name))[1]
        and auth.uid() in (i.hirer_id, i.pianist_id)
    )
  );

-- The chat paperclip has no accept list; the app now checks 20 MB itself. Allowed: the kinds of
-- file that make sense in a negotiation (riders, contracts, scores, scans, recordings).
update storage.buckets set
  file_size_limit = 20971520,
  allowed_mime_types = array[
    -- images listed one by one: a wildcard would also let svg (script-capable) through
    'image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/heic', 'image/heif', 'image/avif',
    'image/tiff', 'image/bmp',
    'audio/*', 'audio/midi',
    'video/mp4', 'video/quicktime',
    'application/pdf', 'application/zip', 'application/rtf', 'text/plain', 'text/csv',
    'application/msword',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.ms-excel',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/vnd.oasis.opendocument.text',
    'application/vnd.ms-powerpoint',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    'application/vnd.recordare.musicxml+xml', 'application/vnd.recordare.musicxml'
  ]
where id = 'concert-files';

-- =====================================================================
-- 2. No lesson with yourself (M1).
-- =====================================================================
-- NOT VALID: existing rows are not checked (so this cannot fail on old data), every new
-- insert and every update is. If a row with teacher = learner exists, updating THAT row
-- fails until it is fixed: run the pre-check query at the bottom first.
alter table public.lesson_sessions drop constraint if exists lesson_sessions_teacher_not_learner;
alter table public.lesson_sessions
  add constraint lesson_sessions_teacher_not_learner check (teacher_id <> learner_id) not valid;

alter table public.teach_requests drop constraint if exists teach_requests_teacher_not_learner;
alter table public.teach_requests
  add constraint teach_requests_teacher_not_learner check (teacher_id <> learner_id) not valid;
-- Once the pre-check shows no rows, you may also run:
--   alter table public.lesson_sessions validate constraint lesson_sessions_teacher_not_learner;
--   alter table public.teach_requests  validate constraint teach_requests_teacher_not_learner;

-- =====================================================================
-- 3. New lessons cannot be forged (M2).
-- =====================================================================
-- Only the browser (JWT role 'authenticated') is constrained; the service role (edge
-- functions, webhook, cron) and the SQL editor are untouched, like the other guards.
-- The one place the app creates lessons is proposeSession (teacher proposes to a student
-- from their accepted list): it writes teacher_id, learner_id, session_date, session_time,
-- status 'teacher_proposed', proposed_by 'teacher', paid false and NO details (the
-- recurring series is just several rows). So the details whitelist is empty: details is
-- reset to '{}' (that drops changed_from*, cancelled_*, flags that cancel-session /
-- release-transfers read). It fires before trg_lesson_payment_deadline etc. (alphabetical).
create or replace function public.guard_lesson_insert()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  claims jsonb := nullif(current_setting('request.jwt.claims', true), '')::jsonb;
begin
  if claims->>'role' is distinct from 'authenticated' then
    return new;
  end if;

  if not exists (
    select 1 from public.teach_requests r
    where r.teacher_id = new.teacher_id
      and r.learner_id = new.learner_id
      and r.status = 'accepted'
  ) then
    raise exception 'lesson_needs_accepted_request';
  end if;

  new.paid := false;
  new.proposed_by := 'teacher';
  new.details := '{}'::jsonb;
  return new;
end;
$$;

revoke all on function public.guard_lesson_insert() from public, anon, authenticated;

drop trigger if exists trg_guard_lesson_insert on public.lesson_sessions;
create trigger trg_guard_lesson_insert
  before insert on public.lesson_sessions
  for each row execute function public.guard_lesson_insert();

-- Agenda notes: the session must be a lesson of this very teacher/learner pair.
-- (The teacher reads the session through its own select policy.)
drop policy if exists "Teacher can insert own agenda notes" on public.agenda_notes;
create policy "Teacher can insert own agenda notes"
  on public.agenda_notes for insert
  with check (
    auth.uid() = teacher_id
    and exists (
      select 1 from public.lesson_sessions s
      where s.id = agenda_notes.session_id
        and s.teacher_id = agenda_notes.teacher_id
        and s.learner_id = agenda_notes.learner_id
    )
  );

-- =====================================================================
-- 4. Lock unused legacy objects (found live, not in the repo, unused by any code).
-- =====================================================================
-- Data stays; nobody can add, change or remove rows from the browser.
do $$
declare t text;
begin
  foreach t in array array['payments_legacy_pre_connect', 'teaching_requests'] loop
    if to_regclass('public.' || t) is not null then
      execute format('revoke insert, update, delete, truncate on public.%I from anon, authenticated', t);
    end if;
  end loop;
end $$;

-- Bucket 'photos' (public, unused by the app): no more uploads or changes; reading stays
-- so any old link keeps working. Small limit as a second lock.
drop policy if exists "Users upload photos" on storage.objects;
drop policy if exists "Users update photos" on storage.objects;
update storage.buckets set file_size_limit = 2097152 where id = 'photos';

-- =====================================================================
-- 5. Size / type limits on buckets that had none.
-- =====================================================================
-- student-proofs: the app refuses > 10 MB and accepts image/* and PDF (App.jsx uploadProof).
update storage.buckets set
  file_size_limit = 10485760,
  allowed_mime_types = array[
    'application/pdf',
    'image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/heic', 'image/heif', 'image/avif', 'image/tiff', 'image/bmp'
  ]
where id = 'student-proofs';

-- student-audio: the app refuses > 12 MB (TRACK_MAX_BYTES) and accepts audio/*.
update storage.buckets set
  file_size_limit = 12582912,
  allowed_mime_types = array['audio/*'
  ]
where id = 'student-audio';

-- =====================================================================
-- Verification: one row, every value must be true.
-- =====================================================================
select
  -- true: the old "any signed-in user reads every concert file" policy is gone
  not exists (select 1 from pg_policies where schemaname = 'storage' and tablename = 'objects'
              and policyname = 'concert files read all') as concert_files_read_all_gone,
  -- true: participant-only read and upload policies exist
  (select count(*) = 2 from pg_policies where schemaname = 'storage' and tablename = 'objects'
     and policyname in ('concert files read participants', 'concert files upload participants')
  ) as concert_files_participant_policy,
  -- true: concert-files has a 20 MB limit and a mime list
  exists (select 1 from storage.buckets where id = 'concert-files'
          and file_size_limit = 20971520 and allowed_mime_types is not null) as concert_files_bucket_limits,
  -- true: no select / insert / all policy on storage.objects names 'concert-files' except the
  -- two new ones ("concert files upload own" is therefore gone too)
  not exists (select 1 from pg_policies where schemaname = 'storage' and tablename = 'objects'
              and cmd in ('SELECT', 'INSERT', 'ALL')
              and (coalesce(qual, '') like '%concert-files%' or coalesce(with_check, '') like '%concert-files%')
              and policyname not in ('concert files read participants', 'concert files upload participants')
  ) as concert_files_no_other_policy,
  -- true: no insert / update / all policy on storage.objects lacks a bucket_id condition
  -- (a bucket-agnostic write policy would make every bucket, 'photos' included, writable)
  not exists (select 1 from pg_policies where schemaname = 'storage' and tablename = 'objects'
              and cmd in ('INSERT', 'UPDATE', 'ALL')
              and coalesce(qual, '') not like '%bucket_id%' and coalesce(with_check, '') not like '%bucket_id%'
  ) as no_bucket_agnostic_write_policy,
  -- true: both "teacher <> learner" checks exist
  (select count(*) = 2 from pg_constraint
     where conname in ('lesson_sessions_teacher_not_learner', 'teach_requests_teacher_not_learner')
  ) as self_lesson_check,
  -- true: the insert guard trigger exists and is enabled
  exists (select 1 from pg_trigger where tgname = 'trg_guard_lesson_insert'
          and tgrelid = 'public.lesson_sessions'::regclass and tgenabled <> 'D') as lesson_insert_guard,
  -- true: the agenda insert rule checks the lesson row
  exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'agenda_notes'
          and cmd = 'INSERT' and with_check like '%lesson_sessions%') as agenda_insert_check,
  -- true: neither legacy table can be written to by anon / authenticated
  not (
    has_table_privilege('authenticated', 'public.payments_legacy_pre_connect', 'INSERT, UPDATE, DELETE, TRUNCATE')
    or has_table_privilege('anon', 'public.payments_legacy_pre_connect', 'INSERT, UPDATE, DELETE, TRUNCATE')
    or has_table_privilege('authenticated', 'public.teaching_requests', 'INSERT, UPDATE, DELETE, TRUNCATE')
    or has_table_privilege('anon', 'public.teaching_requests', 'INSERT, UPDATE, DELETE, TRUNCATE')
  ) as legacy_tables_locked,
  -- true: no insert / update policy on storage.objects names the 'photos' bucket
  not exists (select 1 from pg_policies where schemaname = 'storage' and tablename = 'objects'
              and cmd in ('INSERT', 'UPDATE', 'ALL')
              and (coalesce(qual, '') like '%''photos''%' or coalesce(with_check, '') like '%''photos''%')
  ) as photos_uploads_closed,
  -- true: reading photos still works (a select policy names the bucket) and it has a 2 MB limit
  exists (select 1 from pg_policies where schemaname = 'storage' and tablename = 'objects'
          and cmd = 'SELECT' and coalesce(qual, '') like '%''photos''%')
    and exists (select 1 from storage.buckets where id = 'photos' and file_size_limit = 2097152)
    as photos_read_kept_and_limited,
  -- true: student-proofs 10 MB + types, student-audio 12 MB + types
  exists (select 1 from storage.buckets where id = 'student-proofs'
          and file_size_limit = 10485760 and allowed_mime_types is not null)
    and exists (select 1 from storage.buckets where id = 'student-audio'
          and file_size_limit = 12582912 and allowed_mime_types is not null)
    as bucket_limits_set;

-- =====================================================================
-- READ-ONLY queries for the owner (run separately; not part of the migration).
-- =====================================================================
-- (a) Before running (also at the top of this file): lessons / requests where teacher = learner (should be 0 rows each).
--   select 'lesson_sessions' as src, id, teacher_id, session_date, status, paid from public.lesson_sessions where teacher_id = learner_id;
--   select 'teach_requests'  as src, id, teacher_id, null::date, status, null::boolean from public.teach_requests where teacher_id = learner_id;
--
-- (b) Before running: existing lessons that have NO accepted request between the pair
--     (informational: these keep working; only NEW lessons need the accepted request).
--   select s.id, s.teacher_id, s.learner_id, s.status, s.paid from public.lesson_sessions s
--   where not exists (select 1 from public.teach_requests r where r.teacher_id = s.teacher_id
--                     and r.learner_id = s.learner_id and r.status = 'accepted');
--
-- (c) Concert files that no message references (these become unreadable for everyone
--     except via the SQL editor / service role; expected: test uploads only).
--   select o.name, o.created_at from storage.objects o
--   where o.bucket_id = 'concert-files'
--     and not exists (select 1 from public.concert_messages m where m.attachment_url = o.name);
--
-- (d) Photos bucket usage: how many objects, and any profile / composer column still pointing at it.
--   select count(*) as photos_objects, coalesce(sum((metadata->>'size')::bigint), 0) as bytes
--   from storage.objects where bucket_id = 'photos';
--   select 'profiles.photo_url' as col, count(*) from public.profiles where photo_url like '%/photos/%'
--   union all select 'profiles.cover_photo_url', count(*) from public.profiles where cover_photo_url like '%/photos/%'
--   union all select 'composers.photo_url', count(*) from public.composers where photo_url like '%/photos/%';
