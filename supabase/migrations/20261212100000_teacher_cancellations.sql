-- A record of teachers' late cancellations.
--
-- Owner, 2026-12-12. A teacher cancelling a paid lesson always refunds the
-- learner in full, at no cost to the teacher, and until now left no trace:
-- someone could cancel at the last minute again and again unseen. From now on
-- cancel-session writes one row here for each paid lesson a teacher cancels
-- less than 24 hours before its start (hours_before = how long before). The
-- admins see the count per teacher in Teachers & payouts. It never changes a
-- refund or a payout.
--
-- Written only by cancel-session with the service role (no client insert,
-- update or delete policy): a teacher can read their own rows, an admin all.
--
-- Run order: this file, then deploy cancel-session. Before this file runs, a
-- deployed cancel-session just logs that the row could not be saved; the
-- cancellation itself goes through.

create table if not exists public.teacher_cancellation_events (
  id uuid primary key default gen_random_uuid(),
  teacher_id uuid not null references public.profiles(id) on delete cascade,
  session_id uuid not null,
  hours_before numeric,
  created_at timestamptz not null default now()
);

-- One row per lesson (a retried call can't count twice).
create unique index if not exists teacher_cancellation_events_session_idx
  on public.teacher_cancellation_events (session_id);
create index if not exists teacher_cancellation_events_teacher_idx
  on public.teacher_cancellation_events (teacher_id, created_at);

alter table public.teacher_cancellation_events enable row level security;

drop policy if exists "Teacher can read own cancellation events" on public.teacher_cancellation_events;
create policy "Teacher can read own cancellation events"
  on public.teacher_cancellation_events for select
  using (auth.uid() = teacher_id);

drop policy if exists "Admin can read all teacher cancellation events" on public.teacher_cancellation_events;
create policy "Admin can read all teacher cancellation events"
  on public.teacher_cancellation_events for select
  using (public.is_admin());

revoke insert, update, delete on public.teacher_cancellation_events from anon, authenticated;

-- Should return one row: table_exists = true, rls_on = true, policies = 2.
select
  to_regclass('public.teacher_cancellation_events') is not null as table_exists,
  (select relrowsecurity from pg_class where oid = 'public.teacher_cancellation_events'::regclass) as rls_on,
  (select count(*) from pg_policies where schemaname = 'public' and tablename = 'teacher_cancellation_events') as policies;
