-- Phase 30: columns the calendar-sync job needs (run in the Supabase SQL editor).
--
-- api/_lib/calendarSync.js fills in a new season's calendar_events and keeps
-- film dates current. Until this has been run the job does nothing.
--
--   event_key    stable id for a row the job created ("nfl_super_bowl",
--                "film|dune: part three"). Null on rows entered by hand.
--   auto_date    the last date the job wrote. If event_date is different,
--                someone changed it by hand, and the job leaves the row alone.
--                Null means the job never manages the row.
--   is_date_tbd  the date is an estimate; the Calendar shows "TBD".
--
-- No policy changes: the table stays readable by everyone and writable only
-- with the service role key. Safe to run more than once.

begin;

alter table public.calendar_events
  add column if not exists event_key text,
  add column if not exists auto_date date,
  add column if not exists is_date_tbd boolean not null default false;

-- Two overlapping runs can't both create the same row.
create unique index if not exists calendar_events_season_key
  on public.calendar_events (season_year, event_key);

-- Hand 2026's film rows to the job, so they follow the release dates the
-- scoreboard uses. Every other 2026 row stays exactly as entered.
update public.calendar_events
set auto_date = event_date
where season_year = 2026 and event_type = 'film_release'
  and auto_date is null and event_key is null;

commit;

notify pgrst, 'reload schema';

-- Check: expect 82 rows, of which 24 are film rows the job now manages.
select count(*) as rows_2026, count(auto_date) as managed_film_rows
from public.calendar_events where season_year = 2026;
