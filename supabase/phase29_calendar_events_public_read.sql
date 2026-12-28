-- Phase 29: let the browser read calendar_events (run in the Supabase SQL editor).
--
-- The table has rows, but the public (anon) key got back an empty list:
-- row level security is on with no policy letting that key read. An empty
-- result isn't an error, so the Calendar tab silently used its hardcoded
-- 2026 list and the header strip dropped its "next event".
--
-- Read-only, same shape as the other public tables (score_events,
-- projections). No write policy is added. Safe to run more than once.

alter table public.calendar_events enable row level security;

drop policy if exists "public can read calendar_events" on public.calendar_events;
create policy "public can read calendar_events"
on public.calendar_events
for select
to anon, authenticated
using (true);

-- Check: lists every policy on the table. Expect the SELECT policy above,
-- and nothing that lets anon or authenticated write.
select policyname, cmd, roles, permissive from pg_policies
where schemaname = 'public' and tablename = 'calendar_events';
