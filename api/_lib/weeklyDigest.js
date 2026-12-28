// Monday-morning weekly digest push (roadmap item 8).
//
// One push per CLAIMED member (push_subscriptions rows with a member_id)
// with: their overall rank and its week-over-week change, the league's
// biggest mover over the same window, and the next scoring event(s) this week
// from calendar_events (the table Calendar.jsx reads). Unclaimed
// subscribers get nothing: there's no member to personalize for.
//
// Triggered by api/push.js?action=weekly-digest (CRON_SECRET-gated), which
// vercel.json's "weekly-digest" schedule hits every Monday morning US
// Eastern. Lives under api/_lib/ so it doesn't count against the Hobby
// plan's 12-function cap (see AGENTS.md).
//
// Sends nothing (and says why, in the returned `skipped`) when the week is
// inactive: no active season, today outside the season's fy_start..fy_end
// window, no score_history yet (or only one snapshot, so nothing to compare
// against), or a week where nobody's score moved at all (the offseason
// tail between the Oscars and the next draft looks exactly like that).

const { sendPushToMember } = require('./push');

// Mirrors CATEGORY_ORDER in src/constants/categories.js. Scoreboard.jsx's
// overallStandings only sums categories in that list, so this does too.
// (src/ is ES modules bundled by CRA; a Vercel function can't require it.)
const CATEGORY_ORDER = [
  'NFL', 'MLB', 'NBA', 'NHL', 'NCAAF', 'NCAAB', 'MLS',
  'Tennis', 'Golf', 'F1', 'Actor', 'Actress', 'Musician',
  'Country', 'Stock',
];

const DIGEST_TIME_ZONE = 'America/New_York';

// Exact mirror of withRanks() in src/components/Scoreboard.jsx:
// competition ranking, so tied scores share a rank and the next distinct
// score skips ahead (1, 2, 2, 4). `sortedArr` must already be sorted
// descending by scoreOf(). Keep the two in sync.
function withRanks(sortedArr, scoreOf) {
  const out = [];
  let rank = 0;
  let lastScore = null;
  for (let i = 0; i < sortedArr.length; i++) {
    const score = scoreOf(sortedArr[i]);
    if (lastScore === null || score !== lastScore) { rank = i + 1; lastScore = score; }
    out.push(Object.assign({}, sortedArr[i], { rank }));
  }
  return out;
}

// Same computation as Scoreboard.jsx's overallStandings.actual: for each
// season member, sum `total` over every CATEGORY_ORDER category they have
// a row in, sort descending, then competition-rank. `rows` is anything
// with { member_id, category, total } — live `picks` rows for "now", or
// one snapshot date's score_history rows for "a week ago".
function computeOverallStandings(members, rows) {
  const totals = {};
  members.forEach((m) => { totals[m.id] = 0; });
  (rows || []).forEach((r) => {
    if (!(r.member_id in totals)) return;
    if (!CATEGORY_ORDER.includes(r.category)) return;
    totals[r.member_id] += Number(r.total) || 0;
  });
  const sorted = members
    .map((m) => ({ id: m.id, name: m.name, totalPts: totals[m.id] }))
    .sort((a, b) => b.totalPts - a.totalPts);
  return withRanks(sorted, (m) => m.totalPts);
}

// Largest absolute weekly delta from [{ member_id, delta }] rows (the same
// shape the biggest_score_movers RPC returns). The app's strip shows a
// riser and a faller separately; a push has room for one, so this takes
// whichever moved more. Zero deltas never count.
function pickBiggestMover(movers) {
  let best = null;
  (movers || []).forEach((m) => {
    const delta = Number(m.delta) || 0;
    if (delta === 0) return;
    if (!best || Math.abs(delta) > Math.abs(best.delta)) best = { memberId: m.member_id, delta };
  });
  return best;
}

function ordinal(n) {
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
  switch (n % 10) {
    case 1: return `${n}st`;
    case 2: return `${n}nd`;
    case 3: return `${n}rd`;
    default: return `${n}th`;
  }
}

// One decimal at most, trailing ".0" dropped, explicit sign.
function signedPts(n) {
  const r = Math.round(n * 10) / 10;
  if (r === 0) return '±0';
  return `${r > 0 ? '+' : ''}${r}`;
}

function isPaywalled(paywalls, memberId) {
  return !!(memberId && paywalls && paywalls[memberId] && paywalls[memberId].enabled);
}

// "YYYY-MM-DD" for `date` as seen in `timeZone`.
function localDateString(date, timeZone = DIGEST_TIME_ZONE) {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

function addDays(dateStr, days) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function weekdayShort(dateStr) {
  return new Date(`${dateStr}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' });
}

// Pure text builder. Returns { title, body, url } or null if the member
// isn't in this season's standings.
//
// Paywall: Scoreboard.jsx blurs a paywalled member's numbers for every
// viewer, and AGENTS.md's rule is that a paywalled member's numbers never
// show unblurred anywhere. So a paywalled recipient gets no rank/points of
// their own, and a paywalled biggest mover is named without their delta.
function buildWeeklyDigest({ memberId, standings, lastWeekStandings, mover, memberNameById, upcomingEvents, paywalls }) {
  const me = (standings || []).find((s) => s.id === memberId);
  if (!me) return null;
  const leagueSize = standings.length;
  const parts = [];
  let title;

  if (isPaywalled(paywalls, memberId)) {
    title = 'Your weekly Fantasy Life digest';
    parts.push('Your standing is behind the paywall');
  } else {
    const prev = (lastWeekStandings || []).find((s) => s.id === memberId);
    const tied = standings.filter((s) => s.rank === me.rank).length > 1;
    const rankLabel = `${tied ? 'T-' : ''}${ordinal(me.rank)} of ${leagueSize}`;
    let movement = '';
    if (prev) {
      const change = prev.rank - me.rank; // positive = climbed
      if (change > 0) movement = ` (up ${change})`;
      else if (change < 0) movement = ` (down ${-change})`;
      else movement = ' (no change)';
      parts.push(`${signedPts(me.totalPts - prev.totalPts)} pts this week`);
    }
    title = `You're ${rankLabel}${movement}`;
  }

  if (mover) {
    const name = memberNameById[mover.memberId] || mover.memberId;
    const who = mover.memberId === memberId ? 'you' : name;
    parts.push(isPaywalled(paywalls, mover.memberId)
      ? `Biggest mover: ${who}`
      : `Biggest mover: ${who} ${signedPts(mover.delta)}`);
  }

  const events = upcomingEvents || [];
  if (events.length > 0) {
    const shown = events.slice(0, 2).map((e) => `${e.title} (${weekdayShort(e.event_date)})`);
    const more = events.length > 2 ? ` +${events.length - 2} more` : '';
    parts.push(`This week: ${shown.join(', ')}${more}`);
  }

  return { title, body: parts.join(' · ') || 'Tap to see the standings.', url: '/?tab=scoreboard' };
}

// Latest snapshot date, and the baseline the biggest_score_movers RPC
// (phase21) uses: latest date on or before latest - 7, else the season's
// earliest. The RPC itself isn't called: it can only diff two snapshots,
// and the latest snapshot (snapshot-scores, 08:00 UTC) predates Monday's
// update-events run (10:00 UTC), so its numbers could disagree with the
// live `picks` totals this digest ranks on. Instead every weekly number
// here (your points, the mover, the no-movement skip) is live picks minus
// this same baseline snapshot.
async function findSnapshotDates(supabase, seasonYear) {
  const { data: latestRows, error: lErr } = await supabase
    .from('score_history').select('snapshot_date')
    .eq('season_year', seasonYear).order('snapshot_date', { ascending: false }).limit(1);
  if (lErr) throw new Error(`score_history latest lookup failed: ${lErr.message}`);
  if (!latestRows || latestRows.length === 0) return null;
  const latest = latestRows[0].snapshot_date;

  const { data: weekAgo, error: wErr } = await supabase
    .from('score_history').select('snapshot_date')
    .eq('season_year', seasonYear).lte('snapshot_date', addDays(latest, -7))
    .order('snapshot_date', { ascending: false }).limit(1);
  if (wErr) throw new Error(`score_history baseline lookup failed: ${wErr.message}`);
  let baseline = weekAgo && weekAgo[0] && weekAgo[0].snapshot_date;
  if (!baseline) {
    const { data: earliest, error: eErr } = await supabase
      .from('score_history').select('snapshot_date')
      .eq('season_year', seasonYear).order('snapshot_date', { ascending: true }).limit(1);
    if (eErr) throw new Error(`score_history earliest lookup failed: ${eErr.message}`);
    baseline = earliest && earliest[0] && earliest[0].snapshot_date;
  }
  if (!baseline || baseline === latest) return null;
  return { latest, baseline };
}

// Orchestration. `options.memberId` limits recipients to one member (manual
// testing); `options.dryRun` builds the digests without sending; `now` is
// injectable for tests. Never throws for a skip; returns
// { ok, skipped?, sent, failed, digests }.
async function runWeeklyDigest(supabase, { memberId = null, dryRun = false, now = new Date(), send = sendPushToMember } = {}) {
  const result = (extra) => Object.assign({ ok: true, sent: 0, failed: 0, digests: [] }, extra);

  const { data: season, error: sErr } = await supabase
    .from('seasons').select('year, fy_start, fy_end, paywalls')
    .eq('status', 'active').maybeSingle();
  if (sErr) throw new Error(`season lookup failed: ${sErr.message}`);
  if (!season) return result({ skipped: 'no_active_season' });

  const today = localDateString(now);
  if ((season.fy_start && today < season.fy_start) || (season.fy_end && today > season.fy_end)) {
    return result({ skipped: 'offseason' });
  }

  const dates = await findSnapshotDates(supabase, season.year);
  if (!dates) return result({ skipped: 'no_history' });

  let subQuery = supabase.from('push_subscriptions').select('member_id').not('member_id', 'is', null);
  if (memberId) subQuery = subQuery.eq('member_id', memberId);
  const { data: subs, error: subErr } = await subQuery;
  if (subErr) throw new Error(`push_subscriptions lookup failed: ${subErr.message}`);
  const recipientIds = [...new Set((subs || []).map((s) => s.member_id))];
  if (recipientIds.length === 0) return result({ skipped: 'no_subscription' });

  const [{ data: picks, error: pErr }, { data: members, error: memErr }, { data: baselineRows, error: bErr }, { data: events, error: evErr }] = await Promise.all([
    supabase.from('picks').select('member_id, category, total').eq('season_year', season.year),
    supabase.from('members').select('id, name'),
    supabase.from('score_history').select('member_id, category, total')
      .eq('season_year', season.year).eq('snapshot_date', dates.baseline),
    supabase.from('calendar_events').select('*')
      .eq('season_year', season.year).gte('event_date', today).lte('event_date', addDays(today, 6))
      .order('event_date').order('sort_order').limit(20),
  ]);
  if (pErr) throw new Error(`picks lookup failed: ${pErr.message}`);
  if (memErr) throw new Error(`members lookup failed: ${memErr.message}`);
  if (bErr) throw new Error(`score_history baseline rows failed: ${bErr.message}`);
  if (evErr) console.warn('weekly-digest: calendar_events lookup failed, omitting events:', evErr.message);

  // Season members = whoever has a pick this season, same scoping as
  // fetchSeasonFromSupabase() (the members table is the all-time roster).
  const seasonMemberIds = new Set((picks || []).map((p) => p.member_id));
  const seasonMembers = (members || []).filter((m) => seasonMemberIds.has(m.id));
  const memberNameById = {};
  (members || []).forEach((m) => { memberNameById[m.id] = m.name; });

  const standings = computeOverallStandings(seasonMembers, picks);
  const lastWeekStandings = computeOverallStandings(seasonMembers, baselineRows);
  // Skip dates that are still estimates (calendarTemplate.js). A date changed
  // by hand no longer equals auto_date, so it counts as confirmed.
  const upcomingEvents = evErr ? [] : (events || []).filter((e) => !(e.is_date_tbd && e.event_date === e.auto_date));

  const lastWeekTotal = {};
  lastWeekStandings.forEach((s) => { lastWeekTotal[s.id] = s.totalPts; });
  const movers = standings.map((s) => ({
    member_id: s.id,
    delta: Math.round((s.totalPts - lastWeekTotal[s.id]) * 100) / 100,
  }));
  const mover = pickBiggestMover(movers);
  if (!mover) return result({ skipped: 'no_movement' });

  const out = result({});
  for (const id of recipientIds) {
    const digest = buildWeeklyDigest({
      memberId: id, standings, lastWeekStandings, mover, memberNameById, upcomingEvents, paywalls: season.paywalls || {},
    });
    if (!digest) continue; // subscribed member who isn't in this season
    out.digests.push(Object.assign({ memberId: id }, digest));
    if (dryRun) continue;
    try {
      const r = await send(supabase, id, digest);
      out.sent += (r && r.sent) || 0;
      out.failed += (r && r.failed) || 0;
      // The sender returns sent 0, failed 0 with a reason when it couldn't
      // try at all (VAPID keys missing or invalid, subscription read
      // failed). Count that member as failed so the run isn't logged as a
      // good one. 'no_subscriptions' stays a non-failure.
      if (r && (r.reason === 'not_configured' || r.reason === 'lookup_failed')) out.failed += 1;
    } catch (err) {
      console.error(`weekly-digest: send to ${id} failed:`, err.message);
      out.failed += 1;
    }
  }
  if (out.digests.length === 0) out.skipped = 'no_subscription';
  return out;
}

module.exports = {
  CATEGORY_ORDER,
  withRanks,
  computeOverallStandings,
  pickBiggestMover,
  buildWeeklyDigest,
  runWeeklyDigest,
  localDateString,
  ordinal,
  signedPts,
};
