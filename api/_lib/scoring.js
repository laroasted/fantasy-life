// The steps every scoring cron (api/cron/update-*.js) shares: start-up checks,
// member names, locks, ranking points, and the guarded write to `picks`.
// Change a scoring rule here and every category follows it.

const { createClient } = require('@supabase/supabase-js');
const { SUPABASE_URL } = require('./supabase');

/**
 * Checks the cron secret and service key. Returns a Supabase client, or null
 * when the request was refused (the response has already been sent).
 */
function startCron(req, res) {
  const secret = process.env.CRON_SECRET, key = process.env.SUPABASE_SERVICE_KEY;
  if (!secret || req.headers['authorization'] !== 'Bearer ' + secret) {
    res.status(401).json({ error: 'Unauthorized' });
    return null;
  }
  if (!key) {
    res.status(500).json({ error: 'Missing SUPABASE_SERVICE_KEY env var' });
    return null;
  }
  return createClient(SUPABASE_URL, key);
}

/**
 * The active season's row, or null when there isn't one. A failed read
 * throws, so the run is logged as failed instead of "no active season".
 */
async function loadActiveSeason(supabase, columns) {
  const { data, error } = await supabase.from('seasons').select(columns).eq('status', 'active').maybeSingle();
  if (error) throw new Error('season read failed: ' + error.message);
  return data || null;
}

/**
 * { memberId: name } for every member. A failed read throws: locks are keyed
 * by member name, so carrying on without names would overwrite locked scores.
 */
async function loadMemberNames(supabase) {
  const { data, error } = await supabase.from('members').select('id, name');
  if (error) throw new Error('members read failed: ' + error.message);
  const names = {};
  (data || []).forEach((m) => { names[m.id] = m.name; });
  return names;
}

function isFieldLocked(locks, category, ownerName, field) {
  return !!(locks && locks[category + '|' + ownerName + '|' + field]);
}

/**
 * Ranking points: 1st of 12 gets 12, 2nd 11, and so on. Rows tied on
 * `metricKey` share the average of the places they cover (a two-way tie for
 * 1st is (12 + 11) / 2 = 11.5 each).
 *
 * `rows` must already be sorted best first. Sets `rank` and `pointsKey` on
 * each row and returns the same array. A row whose metric is null (Country
 * with no GDP figure) gets neither.
 */
function assignRankPoints(rows, totalMembers, { metricKey, pointsKey = 'newBase' }) {
  let i = 0;
  while (i < rows.length) {
    const value = rows[i][metricKey];
    if (value === null) { i++; continue; }
    let j = i + 1; // not i: NaN never equals itself, and would loop forever
    while (j < rows.length && rows[j][metricKey] === value) j++;
    // Places i+1..j are worth totalMembers-i down to totalMembers-j+1.
    const average = (2 * totalMembers - i - j + 1) / 2;
    for (let k = i; k < j; k++) {
      rows[k][pointsKey] = average;
      rows[k].rank = i + 1;
    }
    i = j;
  }
  return rows;
}

/** Whether today is inside a league's activeStart → freezeDate window (either can wrap past New Year). */
function isActive(config, now = new Date()) {
  const today = (now.getMonth() + 1) * 100 + now.getDate();
  const start = config.activeStart.month * 100 + config.activeStart.day;
  const freeze = config.freezeDate.month * 100 + config.freezeDate.day;
  return start <= freeze ? (today >= start && today <= freeze) : (today >= start || today <= freeze);
}

// Failed writes per run. Keyed by the client because startCron() makes a new
// one each run, so runs sharing a warm function never see each other's.
const writeErrors = new WeakMap();

/** Records a failed write so finishRun() reports the run as failed. No error: does nothing. */
function noteWriteError(supabase, what, error) {
  if (!error) return;
  if (!writeErrors.has(supabase)) writeErrors.set(supabase, []);
  writeErrors.get(supabase).push(what + ': ' + error.message);
}

/**
 * Updates one pick, but only if the scores in `expected` ({ base, bonus },
 * whichever this run is changing) still hold the values this run read.
 *
 * The scheduled cron and a visitor's Refresh can run at the same moment, and
 * Vercel can retry a trigger. Both runs read the same old score and work out
 * the same new one. Without this check both would log a score event, so the
 * Activity Feed would show the change twice and the member would get two
 * pushes. With it, the first write moves the score and the second matches no
 * row.
 *
 * Returns { ok: true }, { ok: false, error } when the write failed, or
 * { ok: false, raced: true } when another run got there first. Only log a
 * score event when ok.
 */
async function updatePickScore(supabase, pickId, patch, expected) {
  let query = supabase.from('picks').update(patch).eq('id', pickId);
  for (const [column, value] of Object.entries(expected)) {
    // SQL: `= null` never matches, so an unset score needs `is null`.
    query = value === null || value === undefined ? query.is(column, null) : query.eq(column, value);
  }
  const { data, error } = await query.select('id');
  noteWriteError(supabase, 'picks ' + pickId, error);
  if (error) return { ok: false, raced: false, error };
  if (!data || data.length === 0) return { ok: false, raced: true, error: null };
  return { ok: true, raced: false, error: null };
}

/** Change in a pick's total, to one decimal. Compare against 0 before logging a score event. */
function scoreDelta(before, after) {
  const total = (s) => (Number(s.base) || 0) + (Number(s.bonus) || 0);
  return Math.round((total(after) - total(before)) * 10) / 10;
}

/** results[category] for a category whose picks couldn't be read. */
const picksReadFailed = (error) => ({ status: 'error', reason: 'picks read failed: ' + error.message });

/**
 * Sends the final response. Any category with status 'error', or any write
 * recorded by noteWriteError(), makes the run a 500, so the run log and
 * Settings → Health show it as failed.
 */
function finishRun(res, supabase, body) {
  const results = body.results || {};
  const problems = Object.keys(results).filter((k) => results[k] && results[k].status === 'error')
    .map((k) => k + ' ' + (results[k].reason || results[k].error));
  const failedWrites = writeErrors.get(supabase) || [];
  if (failedWrites.length > 0) problems.push(failedWrites.length + ' failed write(s), first: ' + failedWrites[0]);
  if (problems.length === 0) return res.status(200).json(body);
  const error = problems.join('; ');
  console.error('Finished with errors: ' + error);
  return res.status(500).json(Object.assign({}, body, { message: undefined, error }));
}

module.exports = { startCron, loadActiveSeason, loadMemberNames, picksReadFailed, noteWriteError, finishRun, isFieldLocked, assignRankPoints, isActive, updatePickScore, scoreDelta };
