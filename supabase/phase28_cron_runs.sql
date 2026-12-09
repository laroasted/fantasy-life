-- Phase 28: cron run log (roadmap item 3).
--
-- One row per invocation of a wrapped cron handler (api/_lib/cronRuns.js's
-- withRunLog()), scheduled or via the header Refresh button
-- (api/refresh-all.js). Read by Settings → Health (commissioner-only) and,
-- next, by per-job Refresh cooldowns.
--
-- Safe to apply any time: until it exists, withRunLog() logs one console
-- line per cold start and carries on, and the Health tab shows a "run
-- phase28 SQL" note instead of data.
--
-- "Last successful run of job X" (the query other code should use):
--   select started_at, finished_at
--   from public.cron_runs
--   where job = 'update-sports' and ok
--   order by started_at desc
--   limit 1;
-- Served by cron_runs_job_started_idx below. From JS:
-- getLastSuccessfulRun(supabase, 'update-sports') in api/_lib/cronRuns.js.

create table if not exists public.cron_runs (
  id bigint generated always as identity primary key,
  job text not null,
  trigger text not null default 'schedule'
    check (trigger in ('schedule', 'manual_refresh')),
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  ok boolean not null default false,
  http_status integer,
  summary jsonb,
  -- array of { category, member_id, pick }; member_id can be null when the
  -- cron's own response only names the pick (update-sports).
  unmatched jsonb not null default '[]'::jsonb,
  error text
);

create index if not exists cron_runs_job_started_idx
  on public.cron_runs (job, started_at desc);

-- RLS: no anon access at all; the commissioner can read (Health tab);
-- writes only via the service role (crons), which bypasses RLS, so there
-- is deliberately no insert/update/delete policy.
alter table public.cron_runs enable row level security;

drop policy if exists "commissioners can read cron_runs" on public.cron_runs;
create policy "commissioners can read cron_runs"
on public.cron_runs
for select
to authenticated
using (public.is_commissioner());

revoke all on public.cron_runs from anon;

-- Retention: withRunLog() deletes this job's rows older than 90 days after
-- each insert (a per-job delete, so it uses the index above). To prune
-- everything by hand:
--   delete from public.cron_runs where started_at < now() - interval '90 days';
