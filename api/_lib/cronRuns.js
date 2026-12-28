// Cron run log (roadmap item 3; table: supabase/phase28_cron_runs.sql).
//
// withRunLog(jobName, handler) wraps a cron handler so every authorized
// invocation writes one `cron_runs` row: when it ran, whether it worked,
// a small summary of its own JSON response, and any picks it couldn't
// match. Settings → Health reads these rows; failure alerts are sent from
// here right after the row is written.
//
// Ground rules this file keeps:
// - Logging never changes what the cron does or returns. The handler gets
//   a thin proxy over `res` that records status/json; the real
//   res.json(body) is sent unchanged once the row is written. (It's sent
//   AFTER logging, not before, because Vercel may freeze a function as
//   soon as the response is out, so work after it isn't guaranteed.)
// - Logging never breaks or meaningfully slows the cron. Every DB call is
//   try/caught, the whole log+alert step is capped at LOG_BUDGET_MS, and a
//   missing table (phase28 not applied yet) logs one console line per cold
//   start and is otherwise ignored.
// - Only calls that carry the real CRON_SECRET are logged. Anyone can hit
//   a cron URL and get a 401; logging those would let a stranger fill the
//   table with failed runs and trip the "failed twice" alert.
//
// "Last successful run of job X" is getLastSuccessfulRun() below, or in
// SQL: select started_at from cron_runs where job = 'X' and ok
// order by started_at desc limit 1.
const { createClient } = require('@supabase/supabase-js');

const SUPABASE_URL_DEFAULT = 'https://cyojbvijcfbyprrlunyn.supabase.co';
const RETENTION_DAYS = 90;
const LOG_BUDGET_MS = 8000;
const UNMATCHED_ALERT_MS = 3 * 24 * 60 * 60 * 1000;
const MAX_UNMATCHED = 50;
const MAX_SUMMARY_CHARS = 4000;
const MAX_ERROR_CHARS = 1000;
const HISTORY_LIMIT = 200;
const TRIGGER_HEADER = 'x-fl-trigger';
const HEALTH_URL = '/?tab=settings&settings=health';

let missingTableWarned = false;

function isAuthorizedCronCall(req) {
  const secret = process.env.CRON_SECRET;
  const auth = req && req.headers && req.headers.authorization;
  return !!secret && auth === 'Bearer ' + secret;
}

// api/refresh-all.js sets this header on the fake request it hands each
// job; anything else (Vercel's scheduler, a manual curl with the secret)
// counts as 'schedule'.
function detectTrigger(req) {
  const headers = (req && req.headers) || {};
  return headers[TRIGGER_HEADER] === 'manual_refresh' ? 'manual_refresh' : 'schedule';
}

function isMissingTableError(error) {
  if (!error) return false;
  if (error.code === '42P01' || error.code === 'PGRST205') return true;
  return /cron_runs/.test(error.message || '') && /(does not exist|schema cache)/i.test(error.message || '');
}

function truncate(str, max) {
  if (str == null) return null;
  const s = String(str);
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

// ── Unmatched-pick extractors ──
// Read only what each cron's response says. The common shape, used by
// every cron that reports unmatched picks: results[key].unmatched is a list
// of pick strings (update-sports, no member id) or { member, pick,
// category? } objects; `category` defaults to the results key. A few crons
// also mark unmatched rows inside their rankings, read by the job-specific
// extractors below. Billboard reports nothing: a Musician pick with no
// chart weeks is usually an artist who didn't chart, not a bad name, and
// chart rows carry no id to tell the two apart. Snapshot and projections
// have nothing to match.
function eachResult(body, fn) {
  const results = body && body.results;
  if (!results || typeof results !== 'object') return;
  Object.keys(results).forEach((key) => {
    const r = results[key];
    if (r && typeof r === 'object') fn(key, r);
  });
}

function genericUnmatched(body) {
  const out = [];
  eachResult(body, (key, r) => {
    (Array.isArray(r.unmatched) ? r.unmatched : []).forEach((u) => {
      if (u && typeof u === 'object') {
        out.push({ category: String(u.category || r.category || key), member_id: u.member || u.member_id || null, pick: String(u.pick == null ? '' : u.pick) });
      } else if (u != null) {
        out.push({ category: String(r.category || key), member_id: null, pick: String(u) });
      }
    });
  });
  return out;
}

const UNMATCHED_EXTRACTORS = {
  // Tennis/Golf/F1 rankings rows carry espnMatch: 'Not found'.
  'update-events': (body) => {
    const out = [];
    eachResult(body, (category, r) => {
      (Array.isArray(r.rankings) ? r.rankings : []).forEach((row) => {
        if (row && row.espnMatch === 'Not found') {
          out.push({ category, member_id: row.member || null, pick: String(row.pick) });
        }
      });
    });
    return out;
  },
  // GDP rankings rows carry gdpGrowth: 'No data' when the country had no
  // forecast (usually an ISO mapping gap).
  'update-country': (body) => {
    const gdp = body && body.results && body.results.gdp;
    const rows = gdp && Array.isArray(gdp.rankings) ? gdp.rankings : [];
    return rows
      .filter((row) => row && row.gdpGrowth === 'No data')
      .map((row) => ({ category: 'Country', member_id: row.member || null, pick: String(row.country) }));
  },
  // Actor/Actress rankings rows carry status: 'not found on TMDB'.
  'update-entertainment': (body) => {
    const out = [];
    eachResult(body, (category, r) => {
      (Array.isArray(r.rankings) ? r.rankings : []).forEach((row) => {
        if (row && row.status === 'not found on TMDB') {
          out.push({ category, member_id: row.member || null, pick: String(row.pick) });
        }
      });
    });
    return out;
  },
};

function extractUnmatched(job, body) {
  if (!body) return [];
  try {
    const extractor = UNMATCHED_EXTRACTORS[job];
    const all = genericUnmatched(body).concat(extractor ? extractor(body) : []);
    const seen = new Set();
    return all.filter((u) => {
      if (!u.pick) return false;
      const key = unmatchedKey(u) + '|' + (u.member_id || '');
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).slice(0, MAX_UNMATCHED);
  } catch (e) {
    return [];
  }
}

// Categories where a cron says no pick matched at all (results[key]
// .noneMatched). Every pick failing at once almost always means the data
// source is down or changed shape, not twelve misspellings, so these get
// their own alert and Health note instead of per-pick "check spelling".
function extractNoneMatched(body) {
  const out = [];
  try {
    eachResult(body, (key, r) => {
      if (r.noneMatched === true) {
        const category = String(r.category || key);
        if (out.indexOf(category) === -1) out.push(category);
      }
    });
  } catch (e) {
    return [];
  }
  return out;
}

// A few scalar fields from the response, plus per-category status, never
// the full rankings (those can be tens of KB per run).
function buildSummary(body) {
  if (!body || typeof body !== 'object') return null;
  const summary = {};
  ['message', 'error', 'detail', 'skipped', 'season'].forEach((k) => {
    if (body[k] !== undefined && typeof body[k] !== 'object') summary[k] = body[k];
  });
  if (Array.isArray(body.failedDates)) summary.failed_dates = body.failedDates.length;
  if (body.results && typeof body.results === 'object') {
    const results = {};
    eachResult(body, (key, r) => {
      const entry = {};
      ['status', 'reason', 'updated', 'total', 'fetchFailures', 'omdbCached'].forEach((k) => {
        if (r[k] !== undefined && typeof r[k] !== 'object') entry[k] = r[k];
      });
      if (Array.isArray(r.unmatched)) entry.unmatched = r.unmatched.length;
      if (Array.isArray(r.missingOpenPrice) && r.missingOpenPrice.length > 0) entry.missing_open_price = r.missingOpenPrice.length;
      results[key] = entry;
    });
    summary.results = results;
  }
  const noneMatched = extractNoneMatched(body);
  if (noneMatched.length > 0) summary.none_matched = noneMatched;
  if (JSON.stringify(summary).length > MAX_SUMMARY_CHARS) delete summary.results;
  if (summary.message) summary.message = truncate(summary.message, 300);
  if (summary.detail) summary.detail = truncate(summary.detail, 300);
  return summary;
}

// ── Alert decisions (pure; `runs` are newest first, current run included) ──

// True only on the run where "last 2 runs both failed" first becomes true,
// so a job that keeps failing alerts once, not on every run.
function shouldAlertConsecutiveFailures(runs) {
  if (!Array.isArray(runs) || runs.length < 2) return false;
  if (runs[0].ok || runs[1].ok) return false;
  return runs.length < 3 || !!runs[2].ok;
}

function unmatchedKey(u) {
  return String(u.category || '').toLowerCase() + '|' + String(u.pick || '').trim().toLowerCase();
}

// Picks in the current run that have now been unmatched in an unbroken
// streak of successful runs spanning >= thresholdMs, returned only on the
// run where the streak first crosses the threshold. Failed runs are
// skipped (they don't say anything about matching); a successful run
// without the pick ends the streak.
function findNewlyStaleUnmatched(runs, thresholdMs = UNMATCHED_ALERT_MS) {
  if (!Array.isArray(runs) || runs.length === 0 || !runs[0].ok) return [];
  const okRuns = runs.filter((r) => r.ok);
  const current = okRuns[0];
  const keysByRun = okRuns.map((r) => new Set((Array.isArray(r.unmatched) ? r.unmatched : []).map(unmatchedKey)));
  const time = (r) => new Date(r.started_at).getTime();
  const out = [];
  const seen = new Set();
  (Array.isArray(current.unmatched) ? current.unmatched : []).forEach((u) => {
    const key = unmatchedKey(u);
    if (seen.has(key)) return;
    seen.add(key);
    let idx = 0;
    while (idx + 1 < okRuns.length && keysByRun[idx + 1].has(key)) idx++;
    if (idx === 0) return;
    const earliest = time(okRuns[idx]);
    const span = time(current) - earliest;
    const prevSpan = time(okRuns[1]) - earliest;
    if (span >= thresholdMs && prevSpan < thresholdMs) out.push(u);
  });
  return out;
}

function noneMatchedOf(run) {
  const list = run && run.summary && Array.isArray(run.summary.none_matched) ? run.summary.none_matched : [];
  return list.map(String);
}

// Categories that newly have "no pick matched" in the current run: present
// now, absent from the previous successful run. Alerts once per outage.
function findNewlyNoneMatched(runs) {
  if (!Array.isArray(runs) || runs.length === 0 || !runs[0].ok) return [];
  const prevOk = runs.slice(1).find((r) => r.ok);
  const before = new Set(noneMatchedOf(prevOk).map((c) => c.toLowerCase()));
  return noneMatchedOf(runs[0]).filter((c) => !before.has(c.toLowerCase()));
}

// Member ids of everyone who's a commissioner: profiles.role, plus the
// commissioner_emails allow-list matched to profiles by email (the same
// two sources is_commissioner() checks). Only people who've claimed a
// member identity can be pushed.
async function getCommissionerMemberIds(supabase) {
  const ids = new Set();
  try {
    const { data } = await supabase
      .from('profiles')
      .select('member_id')
      .in('role', ['commissioner', 'admin'])
      .not('member_id', 'is', null);
    (data || []).forEach((p) => p.member_id && ids.add(p.member_id));
  } catch (e) { /* fall through */ }
  try {
    const { data: emails } = await supabase.from('commissioner_emails').select('email');
    const list = (emails || []).map((e) => String(e.email || '').toLowerCase()).filter(Boolean);
    if (list.length > 0) {
      const { data } = await supabase
        .from('profiles')
        .select('member_id, email')
        .not('member_id', 'is', null);
      (data || []).forEach((p) => {
        if (p.member_id && list.includes(String(p.email || '').toLowerCase())) ids.add(p.member_id);
      });
    }
  } catch (e) { /* fall through */ }
  return Array.from(ids);
}

async function notifyCommissioners(supabase, payload) {
  const memberIds = await getCommissionerMemberIds(supabase);
  if (memberIds.length === 0) {
    console.warn('cron_runs: alert not sent, no commissioner has a claimed member identity:', payload.title);
    return;
  }
  // Required lazily: push.js pulls in web-push, which nothing else in this
  // file needs unless an alert actually fires.
  const { sendPushToMember } = require('./push');
  for (const memberId of memberIds) {
    try {
      await sendPushToMember(supabase, memberId, payload);
    } catch (e) {
      console.error('cron_runs: alert push to ' + memberId + ' failed:', e.message);
    }
  }
}

async function checkAlerts(supabase, job) {
  const { data: runs, error } = await supabase
    .from('cron_runs')
    .select('id, ok, started_at, unmatched, http_status, error, summary')
    .eq('job', job)
    .order('started_at', { ascending: false })
    .limit(HISTORY_LIMIT);
  if (error || !runs) return;

  if (shouldAlertConsecutiveFailures(runs)) {
    const last = runs[0];
    const why = last.error ? truncate(last.error, 120) : 'HTTP ' + (last.http_status || '?');
    await notifyCommissioners(supabase, {
      title: job + ' failed twice in a row',
      body: why + ' · See Settings → Health.',
      url: HEALTH_URL,
    });
  }

  const noneMatched = findNewlyNoneMatched(runs);
  if (noneMatched.length > 0) {
    await notifyCommissioners(supabase, {
      title: 'No ' + noneMatched.join(', ') + ' pick matched (' + job + ')',
      body: 'Every pick failed at once, so the data source is probably down or changed, not misspelled. Those picks were not rescored from it this run. See Settings → Health.',
      url: HEALTH_URL,
    });
  }

  // Picks in a category where nothing matched are covered by the alert
  // above; a "check spelling" alert for all of them would point the wrong way.
  const outage = new Set(noneMatchedOf(runs[0]).map((c) => c.toLowerCase()));
  const stale = findNewlyStaleUnmatched(runs).filter((u) => !outage.has(String(u.category || '').toLowerCase()));
  if (stale.length > 0) {
    const names = stale.map((u) => u.pick + ' (' + u.category + ')');
    await notifyCommissioners(supabase, {
      title: stale.length === 1 ? 'Pick unmatched for 3+ days' : stale.length + ' picks unmatched for 3+ days',
      body: truncate(names.join(', '), 160) + ' · Check spelling in Settings → Health.',
      url: HEALTH_URL,
    });
  }
}

async function recordRun({ job, trigger, startedAt, finishedAt, status, body, thrown }) {
  const key = process.env.SUPABASE_SERVICE_KEY;
  if (!key) return;
  const supabase = createClient(process.env.SUPABASE_URL || SUPABASE_URL_DEFAULT, key, {
    auth: { persistSession: false },
  });

  const ok = !thrown && typeof status === 'number' && status < 400;
  let error = null;
  if (thrown) error = thrown.message || String(thrown);
  else if (!ok && body && typeof body === 'object') error = [body.error, body.detail].filter(Boolean).join(': ') || null;

  const row = {
    job,
    trigger,
    started_at: startedAt.toISOString(),
    finished_at: finishedAt.toISOString(),
    ok,
    http_status: typeof status === 'number' ? status : null,
    summary: buildSummary(body),
    unmatched: ok ? extractUnmatched(job, body) : [],
    error: truncate(error, MAX_ERROR_CHARS),
  };

  const { error: insertErr } = await supabase.from('cron_runs').insert(row);
  if (insertErr) {
    if (isMissingTableError(insertErr)) {
      if (!missingTableWarned) {
        missingTableWarned = true;
        console.warn('cron_runs table missing (apply supabase/phase28_cron_runs.sql); run log skipped.');
      }
    } else {
      console.error('cron_runs: insert failed:', insertErr.message);
    }
    return;
  }

  const cutoff = new Date(Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000).toISOString();
  try {
    const { error: pruneErr } = await supabase.from('cron_runs').delete().eq('job', job).lt('started_at', cutoff);
    if (pruneErr) console.error('cron_runs: prune failed:', pruneErr.message);
  } catch (e) {
    console.error('cron_runs: prune threw:', e.message);
  }

  try {
    await checkAlerts(supabase, job);
  } catch (e) {
    console.error('cron_runs: alert check failed:', e.message);
  }
}

function withBudget(promise, ms) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => {
      console.warn('cron_runs: logging took over ' + ms + 'ms, not waiting for it');
      resolve();
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function withRunLog(job, handler, options = {}) {
  const budgetMs = options.budgetMs || LOG_BUDGET_MS;

  async function runLogged(req, res) {
    if (!isAuthorizedCronCall(req)) return handler(req, res);

    const startedAt = new Date();
    const trigger = detectTrigger(req);
    const captured = { status: 200, body: undefined, jsonCalled: false };

    // status() is forwarded right away (it only sets a field); json() is
    // held until the run is logged. Everything else passes straight
    // through to the real response object.
    const proxy = new Proxy(res, {
      get(target, prop) {
        if (prop === 'status') {
          return (code) => {
            captured.status = code;
            if (typeof target.status === 'function') target.status(code);
            return proxy;
          };
        }
        if (prop === 'json') {
          return (body) => {
            captured.body = body;
            captured.jsonCalled = true;
            return proxy;
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    let thrown = null;
    try {
      await handler(req, proxy);
    } catch (e) {
      thrown = e;
    }

    try {
      await withBudget(
        recordRun({
          job,
          trigger,
          startedAt,
          finishedAt: new Date(),
          status: thrown ? 500 : captured.status,
          body: captured.body,
          thrown,
        }).catch((e) => console.error('cron_runs: logging failed:', e.message)),
        budgetMs
      );
    } catch (e) {
      console.error('cron_runs: logging failed:', e.message);
    }

    if (thrown) throw thrown;
    if (captured.jsonCalled) return res.json(captured.body);
    return undefined;
  }

  // Keep whatever else the cron module hangs off its export
  // (fetchESPNStandings for api/draft-lookup.js, test helpers, …).
  Object.keys(handler).forEach((k) => { runLogged[k] = handler[k]; });
  return runLogged;
}

async function getLastSuccessfulRun(supabase, job) {
  const { data, error } = await supabase
    .from('cron_runs')
    .select('started_at, finished_at, trigger')
    .eq('job', job)
    .eq('ok', true)
    .order('started_at', { ascending: false })
    .limit(1);
  if (error || !data || data.length === 0) return null;
  return data[0];
}

module.exports = {
  withRunLog,
  getLastSuccessfulRun,
  notifyCommissioners,
  TRIGGER_HEADER,
  __testing: {
    isAuthorizedCronCall,
    detectTrigger,
    isMissingTableError,
    extractUnmatched,
    extractNoneMatched,
    buildSummary,
    findNewlyNoneMatched,
    shouldAlertConsecutiveFailures,
    findNewlyStaleUnmatched,
    getCommissionerMemberIds,
    resetMissingTableWarning: () => { missingTableWarned = false; },
  },
};
