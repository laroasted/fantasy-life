// Per-job cooldowns for the manual Refresh button (roadmap item 2d).
//
// api/refresh-all.js is open to anyone, with one global 2-minute cooldown.
// Without per-job limits every Refresh re-ran all seven data jobs, so a
// busy day of clicking could burn through OMDb's 1,000 calls/day (the
// entertainment job makes one per film per pick) and re-scrape Billboard
// and Country data that only changes weekly or monthly.
//
// Rules:
// - A job is skipped when its last SUCCESSFUL run, from the cron_runs log
//   (getLastSuccessfulRun, api/_lib/cronRuns.js), started less than its
//   interval ago. Scheduled runs count as well as manual ones: the data is
//   just as fresh either way, and getLastSuccessfulRun doesn't filter on
//   trigger. A failed run doesn't count, so a job that broke last time is
//   retried on the next Refresh.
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
  // OMDb quota (one call per film per pick) and weekly box-office data.
  'update-entertainment': 24 * HOUR,
  // Billboard charts publish weekly.
  'update-billboard': 24 * HOUR,
  // GDP forecasts and Olympic medal counts move monthly at most.
  'update-country': 7 * DAY,
};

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
  const getLastSuccessfulRun = options.getLastSuccessfulRun || require('./cronRuns').getLastSuccessfulRun;

  const decisions = {};
  jobs.forEach((job) => { decisions[job] = { run: true }; });
  if (!supabase) return decisions;

  const lookups = jobs.map(async (job) => {
    if (!intervals[job]) return;
    try {
      const lastRun = await getLastSuccessfulRun(supabase, job);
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
  decideCooldown,
  checkJobCooldowns,
};
