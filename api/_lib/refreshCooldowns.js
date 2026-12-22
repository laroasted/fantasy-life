// Per-job cooldowns for the manual Refresh button (roadmap item 2d).
//
// api/refresh-all.js is open to anyone, with one global 2-minute cooldown.
// Without per-job limits every Refresh re-ran all seven data jobs, so a
// busy day of clicking could burn through OMDb's 1,000 calls/day (the
// entertainment job makes one per film per pick) and re-scrape Billboard
// and Country data that only changes weekly or monthly.
//
// Rules:
// - A job is skipped when its last SUCCESSFUL run that actually got data,
//   from the cron_runs log, started less than its interval ago. Scheduled
//   runs count as well as manual ones: the data is just as fresh either
//   way. A failed run doesn't count, so a job that broke last time is
//   retried on the next Refresh.
// - "Actually got data": a few crons return HTTP 200 (so cron_runs.ok is
//   true) when their upstream source gave them nothing and they changed no
//   scores (NO_DATA_MESSAGES below). Counting those would, for example,
//   keep Country off Refresh for a week after one IMF outage. This is the
//   same query as getLastSuccessfulRun (api/_lib/cronRuns.js) plus
//   `summary`, looking past those no-data rows; it lives here rather than
//   in cronRuns.js so that shared file stays untouched.
// - Fail open. No Supabase key, no cron_runs table yet (phase28 not
//   applied), a read error, no row at all, or a read slower than
//   LOOKUP_BUDGET_MS: the job runs, same as before this file existed.
//   Never block a refresh because the log can't be read.
//
// Keys are the cron_runs job names (each cron's withRunLog('<job>') line).

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const JOB_MIN_INTERVAL_MS = {
  'update-sports': 10 * MINUTE,
  'update-college': 10 * MINUTE,
  'update-stocks': 10 * MINUTE,
  'update-events': 10 * MINUTE,
  // Was 24h, which made the Refresh button silently (ok:true, skipped:true)
  // no-op this job for the rest of any day it had already run on — no UI
  // ever surfaced the skip (see App.jsx's handleRefresh, which only logs a
  // jobs_skipped count to Mixpanel), so during an active opening weekend
  // for a big release, repeated manual Refreshes looked like they weren't
  // working. A full run costs ~56-85 OMDb calls (one per film with box
  // office; noise/no-box-office credits are skipped — see isLikelyNoise),
  // measured directly against this league's 24 current Actor/Actress picks
  // (85 film_entries rows, 56 of them with box_office > 0). At 3h, the
  // worst case is 8 manual-triggered runs/day (8 * 85 = 680 calls), well
  // under OMDb's 1,000/day free-tier quota with the weekly scheduled run
  // (vercel.json: Mondays) added on top, while still letting a commissioner
  // force several corrections across a release day instead of waiting 24h.
  // Hitting the quota anyway isn't destructive either way: getRTScore()
  // treats OMDb's rate-limit response as a failed lookup (null), which
  // falls back to the stored RT rather than zeroing it.
  'update-entertainment': 3 * HOUR,
  // Billboard charts publish weekly.
  'update-billboard': 24 * HOUR,
  // GDP forecasts and Olympic medal counts move monthly at most.
  'update-country': 7 * DAY,
};

// summary.message prefixes of HTTP-200 responses where the cron fetched
// nothing and wrote no scores. Keep in sync with the crons' own messages.
const NO_DATA_MESSAGES = {
  'update-country': /^IMF live fetch failed and no cached gdp_forecasts/,
  'update-stocks': /^No prices fetched/,
  'update-billboard': /^No chart data cached yet/,
};
const RECENT_RUNS_LIMIT = 10;

function isNoDataRun(job, row) {
  const pattern = NO_DATA_MESSAGES[job];
  const message = row && row.summary && row.summary.message;
  return !!(pattern && typeof message === 'string' && pattern.test(message));
}

// Newest successful run of `job` that wasn't a no-data run, or null (no
// rows, no table, a read error: all mean "run it").
async function getLastFreshDataRun(supabase, job) {
  const { data, error } = await supabase
    .from('cron_runs')
    .select('started_at, finished_at, trigger, summary')
    .eq('job', job)
    .eq('ok', true)
    .order('started_at', { ascending: false })
    .limit(RECENT_RUNS_LIMIT);
  if (error || !Array.isArray(data)) return null;
  return data.find((row) => !isNoDataRun(job, row)) || null;
}

// All lookups run in parallel; this caps the total wait before Refresh
// gives up on the log and runs everything.
const LOOKUP_BUDGET_MS = 3000;

const TIMED_OUT = { timedOut: true };

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(TIMED_OUT), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// Pure decision: given a last-successful-run row (or null), should this
// job run now? Returns { run: true } or a skip record.
function decideCooldown(job, lastRun, nowMs, intervals = JOB_MIN_INTERVAL_MS) {
  const interval = intervals[job];
  if (!interval || !lastRun || !lastRun.started_at) return { run: true };
  const lastMs = Date.parse(lastRun.started_at);
  if (!Number.isFinite(lastMs)) return { run: true };
  const nextMs = lastMs + interval;
  if (nowMs >= nextMs) return { run: true };
  return {
    run: false,
    reason: 'cooldown',
    last_run_at: new Date(lastMs).toISOString(),
    last_run_trigger: lastRun.trigger || null,
    min_interval_minutes: Math.round(interval / MINUTE),
    next_eligible_at: new Date(nextMs).toISOString(),
  };
}

// Looks up every job's last successful run in parallel and returns
// { [job]: decision }. Any problem for a job means { run: true } for it.
async function checkJobCooldowns(supabase, jobs, options = {}) {
  const now = options.now != null ? options.now : Date.now();
  const budgetMs = options.budgetMs || LOOKUP_BUDGET_MS;
  const intervals = options.intervals || JOB_MIN_INTERVAL_MS;
  const getLastRun = options.getLastRun || getLastFreshDataRun;

  const decisions = {};
  jobs.forEach((job) => { decisions[job] = { run: true }; });
  if (!supabase) return decisions;

  const lookups = jobs.map(async (job) => {
    if (!intervals[job]) return;
    try {
      const lastRun = await getLastRun(supabase, job);
      decisions[job] = decideCooldown(job, lastRun, now, intervals);
    } catch (e) {
      console.error('refresh-all: cooldown lookup for ' + job + ' failed, running it:', e.message);
    }
  });

  // On timeout, return a fresh all-run map rather than whatever partial
  // decisions landed so far, so a slow log can't half-apply.
  const result = await withTimeout(Promise.all(lookups), budgetMs);
  if (result === TIMED_OUT) {
    console.warn('refresh-all: cooldown lookups took over ' + budgetMs + 'ms, running every job');
    const all = {};
    jobs.forEach((job) => { all[job] = { run: true }; });
    return all;
  }
  return decisions;
}

module.exports = {
  JOB_MIN_INTERVAL_MS,
  LOOKUP_BUDGET_MS,
  NO_DATA_MESSAGES,
  decideCooldown,
  isNoDataRun,
  getLastFreshDataRun,
  checkJobCooldowns,
};
