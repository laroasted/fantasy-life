/**
 * Fantasy Life — Tennis, Golf, F1 Rankings Updater
 * Respects commissioner locks from seasons.locks column.
 *
 * Tiebreaker: players with the same metric split/average the base points
 * they collectively occupy.
 * e.g. 2-way tie for ranks 1–2 out of 12 = (12+11)/2 = 11.5 each
 *
 * CHANGELOG (2026-05-19):
 *   - FIX: Added normalizeStr() to strip diacritics (Å→A, ø→o, etc.)
 *     before name matching. Fixes Ludvig Åberg ranking as 201.
 *   - matchAthlete now uses normalizeStr for all comparisons.
 *
 * CHANGELOG (2026-03-17):
 *   - F1: Added Jolpica API (Ergast successor) as PRIMARY data source
 *   - F1: ESPN kept as fallback (currently returning empty for 2026)
 *   - F1: Added season year parameter to Jolpica request
 *
 * CHANGELOG (2026-11) — Automated F1 featured-GP + Tennis/Golf major bonus
 *   Bonus for these three used to be commissioner-only manual entry
 *   (Settings → Scores & Bonus). Now resolved from the same data vendors
 *   already trusted for base scoring (Jolpica for F1, ESPN for Tennis/Golf).
 *   Deliberately NOT date-driven: F1's 4 bonus-eligible Grands Prix are
 *   matched by raceName (FEATURED_GPS), and Tennis/Golf majors are matched
 *   by tournament NAME (MAJOR_NAMES) against whatever ESPN returns for the
 *   current calendar year — none of the three needs a yearly date edit
 *   when a race/major's exact week moves. See docs/bonus-automation.md for
 *   the full design and per-feature confidence notes. F1 and Golf majors
 *   are high/high-moderate confidence (stable, well-documented endpoint
 *   shapes); Tennis majors is the lowest confidence of the three — it
 *   classifies Final/semifinal exits from free-text match labels rather
 *   than a flat leaderboard, and that text shape wasn't verified live.
 *   Like every bonus write in this file: never overwrites a locked
 *   `bonus` field, and never guesses — an unresolved pick's existing
 *   bonus (including a manual commissioner entry) is left untouched.
 *
 * CHANGELOG (2026-11-22) — Breakdown rows
 *   The bonus total/note were automated but the per-event breakdown under
 *   an expanded Scoreboard row (event_majors) was still hand-entered, so
 *   the 2026 Las Vegas GP bonus landed with no matching row. All three
 *   leagues now upsert one event_majors row per finished bonus event per
 *   pick (syncEventRows), including while a league is frozen (rows only,
 *   base/bonus untouched). Tennis rows are coarser than Golf/F1: the
 *   source only lists semifinalists, so everyone else reads "Before SF".
 */
 
const { createClient } = require('@supabase/supabase-js');
const { writeScoreEventsAndNotify } = require('../_lib/push');
const { resolveFantasyYearEnd, fetchWikipediaWikitext } = require('../_lib/fantasyYear');
const { findEspnPlayer } = require('../_lib/athleteSearch');

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://cyojbvijcfbyprrlunyn.supabase.co';
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;
 
const EVENT_LEAGUES = {
  Tennis: { metricType: 'points', sortDirection: 'desc', activeStart: { month: 2, day: 1 }, freezeDate: { month: 1, day: 31 } },
  // Golf: league rule (commissioner, 2026-12) is that base freezes on Aug 31
  // and stays frozen until the next draft, not just until Jan 1. Handled by
  // isGolfActive() below; activeStart/freezeDate are kept for reference.
  Golf:   { metricType: 'position', sortDirection: 'asc',  activeStart: { month: 1, day: 1 }, freezeDate: { month: 8, day: 31 }, frozenUntilDraft: true },
  F1:     { metricType: 'points', sortDirection: 'desc', activeStart: { month: 3, day: 1 }, freezeDate: { month: 12, day: 15 } },
};
 
const NAME_ALIASES = { 'Ludvig Åberg': 'Aberg', 'Ludvig Aberg': 'Aberg' };
 
/**
 * Strips diacritics / accent marks and lowercases.
 * e.g. "Ludvig Åberg" → "ludvig aberg"
 *      "Nicolai Højgaard" → "nicolai hojgaard"
 */
function normalizeStr(s) {
  return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}
 
/**
 * Assigns base points with split/average tiebreaker logic.
 */
function assignBasePointsWithTiebreaker(matched, totalMembers) {
  var n = matched.length;
  var i = 0;
  while (i < n) {
    var j = i;
    while (j < n && matched[j].metric === matched[i].metric) j++;
    var pointSum = 0;
    for (var p = i; p < j; p++) pointSum += (totalMembers - p);
    var avgPoints = Math.round((pointSum / (j - i)) * 100) / 100;
    for (var p = i; p < j; p++) {
      matched[p].newBase = avgPoints;
      matched[p].rank = i + 1;
    }
    i = j;
  }
  return matched;
}
 
function isFieldLocked(locks, category, ownerName, field) { return locks ? !!locks[category + '|' + ownerName + '|' + field] : false; }

// ═══════════════════════════════════════════════════════════════════════
// F1 FEATURED-GP BONUS — matched by RACE NAME, never by calendar date.
// F1 moves its calendar by weeks every year; matching the 4 bonus-eligible
// Grands Prix by their stable raceName (not a hardcoded month/week) keeps
// this working without a yearly edit. High confidence: Jolpica's
// /races.json and /{round}/results.json shapes are long-documented,
// stable Ergast-compatible endpoints.
// ═══════════════════════════════════════════════════════════════════════
// `label` is the event_majors.event_name the Scoreboard breakdown shows;
// `rowMatch` recognizes an existing row for this GP however it was
// originally typed (the pre-automation rows were entered by hand, e.g.
// "US GP" or "US GP (Austin)"), so the cron updates that row in place
// instead of adding a duplicate next to it.
const FEATURED_GPS = [
  { tier: 'AUS', keywords: ['australian grand prix'], label: 'Australian GP', rowMatch: function (n) { return /austral|\baus\b/.test(n); } },
  { tier: 'MIA', keywords: ['miami grand prix'], label: 'Miami GP', rowMatch: function (n) { return n.includes('miami'); } },
  { tier: 'ATX', keywords: ['united states grand prix'], label: 'US GP', rowMatch: function (n) { return !n.includes('vegas') && /\bus gp\b|\bu\.s\. gp\b|united states|austin|\bcota\b/.test(n); } },
  { tier: 'LV', keywords: ['las vegas grand prix'], label: 'Las Vegas GP', rowMatch: function (n) { return n.includes('vegas'); } },
];
const PODIUM_LABEL = { 1: 'Winner', 2: '2nd', 3: '3rd' };
const FEATURED_GP_BONUS = { 1: 3, 2: 2, 3: 1 };
// ~2h race + time for Jolpica to publish the classification.
const RACE_RESULT_BUFFER_MS = 3 * 60 * 60 * 1000;

// Returns { podiums, races }: `podiums` feeds the bonus total exactly as
// before; `races` is every featured GP that has run, with its full
// classification, so the per-GP breakdown rows (event_majors) can be
// written for every pick — "Outside P3" included — not just podium
// finishers.
async function fetchFeaturedGPPodiums(seasonYear) {
  var podiums = [], races = [];
  try {
    var url = 'https://api.jolpi.ca/ergast/f1/' + seasonYear + '/races.json?limit=40';
    var res = await fetch(url, { headers: { 'User-Agent': 'FantasyLifeHub/1.0' }, signal: AbortSignal.timeout(10000) });
    if (!res.ok) return { podiums: podiums, races: races };
    var data = await res.json();
    var schedule = data?.MRData?.RaceTable?.Races || [];
    var now = Date.now();
    for (var race of schedule) {
      var raceName = (race.raceName || '').toLowerCase();
      var gp = FEATURED_GPS.find(function (g) { return g.keywords.some(function (k) { return raceName.includes(k); }); });
      if (!gp) continue;
      // Jolpica's `date` is the race's UTC calendar date and `time` its
      // UTC lights-out. Comparing the bare date (UTC midnight) treated a
      // night race as "already run" hours before it started — the Las
      // Vegas GP (Sat 8pm PT = 04:00Z Sunday) was checked mid-race and
      // came back with no results. Require lights-out + a buffer instead,
      // so "has happened" means "should have a classified result".
      var startMs = race.date ? Date.parse(race.date + 'T' + (race.time || '00:00:00Z')) : NaN;
      var hasHappened = !isNaN(startMs) && startMs + RACE_RESULT_BUFFER_MS <= now;
      if (!hasHappened) continue;
      try {
        var resultsUrl = 'https://api.jolpi.ca/ergast/f1/' + seasonYear + '/' + race.round + '/results.json';
        var rres = await fetch(resultsUrl, { headers: { 'User-Agent': 'FantasyLifeHub/1.0' }, signal: AbortSignal.timeout(10000) });
        if (!rres.ok) continue;
        var rdata = await rres.json();
        var raceResults = rdata?.MRData?.RaceTable?.Races?.[0]?.Results || [];
        if (raceResults.length === 0) console.log('  F1: ' + race.raceName + ' has no published results yet — bonus will resolve on a later run');
        if (raceResults.length > 0) {
          races.push({
            gp: gp,
            raceName: race.raceName,
            finishers: raceResults.map(function (r) {
              var d = r.Driver || {};
              return { name: ((d.givenName || '') + ' ' + (d.familyName || '')).trim(), position: parseInt(r.position, 10), positionText: r.positionText || '' };
            }).filter(function (f) { return f.name; }),
          });
        }
        for (var r of raceResults) {
          var pos = parseInt(r.position, 10);
          if (!FEATURED_GP_BONUS[pos]) continue;
          var driver = r.Driver || {};
          var fullName = ((driver.givenName || '') + ' ' + (driver.familyName || '')).trim();
          if (!fullName) continue;
          podiums.push({ gpTier: gp.tier, raceName: race.raceName, driverName: fullName, position: pos, bonus: FEATURED_GP_BONUS[pos] });
        }
      } catch (err) { console.error('  F1 featured GP results fetch failed for ' + race.raceName + ':', err.message); }
    }
  } catch (err) { console.error('  F1 featured GP schedule fetch failed:', err.message); }
  return { podiums: podiums, races: races };
}

// Jolpica positionText: a number when classified, otherwise R (retired),
// D (disqualified), W (withdrawn / did not start), N/E/F (not classified,
// excluded, failed to qualify).
function finishText(f) {
  if (!f) return 'Did not race';
  if (/^\d+$/.test(f.positionText)) return 'P' + f.positionText;
  return { R: 'DNF', D: 'DSQ', W: 'DNS', N: 'NC', E: 'EX', F: 'DNQ' }[f.positionText] || f.positionText || null;
}

// Writes the per-event breakdown shown under an expanded Scoreboard row
// (event_majors) for Tennis, Golf and F1. Before this, only
// picks.bonus/bonus_note were automated, so a bonus total could move while
// the breakdown table (hand-entered rows) never gained the new event.
//
// `events`: [{ label, rowMatch(lowerName) → bool, rowFor(pickName) →
// { result, score, pts } }], one per bonus event that has finished. Every
// pick gets a row per event ("Outside P3" / "Before SF" included), so the
// table reads the same for everyone and its total matches the bonus.
//
// Guardrails, same as the bonus write: skips a pick whose bonus is locked
// (the commissioner owns that pick's bonus, breakdown included) and any
// single row locked in Settings (`<League>|<owner>|row<idx>`, idx =
// position in event_order order, the index Scoreboard.jsx's rowLockIcon
// and SeasonSettings.jsx use). Existing rows are matched by name and
// updated in place, never duplicated; unchanged rows aren't rewritten.
// The Scoreboard reader shows a null text column as "—", and Settings
// writes "—" back as null, so treat the two as the same value here;
// otherwise a Settings save and the next cron run would keep flipping a
// row between them.
function blankDash(v) { return v === null || v === undefined || v === '' || v === '\u2014' ? null : v; }

// Two overlapping runs (the scheduled cron and a visitor's Refresh, which
// runs this same handler in-process, or a retried trigger) can both see a
// missing row and both insert it; there's no unique key on event_majors
// to stop that. After inserting, keep only the lowest-id copy of each
// row this run added. Both racing runs make the same choice, so they
// converge on one row instead of fighting.
async function dedupeInsertedRows(supabase, league, pickId, labels) {
  var { data: rows, error } = await supabase.from('event_majors').select('id, event_name').eq('pick_id', pickId).in('event_name', labels);
  if (error || !rows) return;
  var keep = {}, extra = [];
  rows.slice().sort(function (a, b) { return a.id < b.id ? -1 : 1; }).forEach(function (r) {
    if (keep[r.event_name]) extra.push(r.id); else keep[r.event_name] = r.id;
  });
  if (extra.length === 0) return;
  var { error: delErr } = await supabase.from('event_majors').delete().in('id', extra);
  if (delErr) console.error('  ' + league + ': duplicate row cleanup failed for pick ' + pickId + ':', delErr.message);
  else console.log('  ' + league + ': removed ' + extra.length + ' duplicate breakdown row(s) from a concurrent run');
}

async function syncEventRows(supabase, league, picks, events, locks, memberNameById) {
  // Display-only: a failure here is logged and must never stop the
  // base/bonus scoring that runs after it.
  try { await syncEventRowsInner(supabase, league, picks, events, locks, memberNameById); }
  catch (err) { console.error('  ' + league + ': breakdown row sync failed:', err.message); }
}

async function syncEventRowsInner(supabase, league, picks, events, locks, memberNameById) {
  if (!events.length || !picks.length) return;
  var pickIds = picks.map(function (p) { return p.id; });
  var { data: existing, error: exErr } = await supabase.from('event_majors')
    .select('id, pick_id, event_name, event_order, result, score, pts').in('pick_id', pickIds);
  if (exErr) { console.error('  ' + league + ': event_majors read failed, skipping breakdown sync:', exErr.message); return; }
  var byPick = {};
  (existing || []).forEach(function (row) { (byPick[row.pick_id] = byPick[row.pick_id] || []).push(row); });

  var inserted = 0, changed = 0;
  for (var pick of picks) {
    var ownerName = memberNameById[pick.member_id] || pick.member_id;
    if (isFieldLocked(locks, league, ownerName, 'bonus')) continue;
    var rows = (byPick[pick.id] || []).slice().sort(function (a, b) { return (Number(a.event_order) || 0) - (Number(b.event_order) || 0); });
    var maxOrder = rows.reduce(function (m, r) { return Math.max(m, Number(r.event_order) || 0); }, 0);

    // A row can belong to only one event: once claimed, no later event's
    // matcher can grab it (belt and braces on top of the word-boundary
    // matchers, so "AUS GP" can never be taken as the US GP row).
    var claimed = {};
    var insertedLabels = [];
    for (var ev of events) {
      var want = ev.rowFor(pick.pick);
      var idx = rows.findIndex(function (r, i) { return !claimed[i] && ev.rowMatch((r.event_name || '').toLowerCase()); });
      if (idx >= 0) {
        claimed[idx] = true;
        var row = rows[idx];
        if (locks[league + '|' + ownerName + '|row' + idx]) continue;
        // Field-level locks from Settings (`<League>|<owner>|d<idx>|<field>`)
        // protect just that field; the rest of the row still updates.
        var patch = {};
        ['result', 'score', 'pts'].forEach(function (f) {
          if (locks[league + '|' + ownerName + '|d' + idx + '|' + f]) return;
          var same = f === 'pts' ? Number(row.pts) === want.pts : blankDash(row[f]) === blankDash(want[f]);
          if (!same) patch[f] = want[f];
        });
        if (Object.keys(patch).length === 0) continue;
        var { error: upErr } = await supabase.from('event_majors').update(patch).eq('id', row.id);
        if (upErr) console.error('  ' + league + ': event_majors update failed for ' + ownerName + ' / ' + ev.label + ':', upErr.message);
        else changed++;
      } else {
        maxOrder += 1;
        var { error: insErr } = await supabase.from('event_majors').insert(Object.assign({ pick_id: pick.id, event_name: ev.label, event_order: maxOrder, note: null }, want));
        if (insErr) console.error('  ' + league + ': event_majors insert failed for ' + ownerName + ' / ' + ev.label + ':', insErr.message);
        else { inserted++; insertedLabels.push(ev.label); }
      }
    }
    if (insertedLabels.length > 0) await dedupeInsertedRows(supabase, league, pick.id, insertedLabels);
  }
  console.log('  ' + league + ': breakdown rows — ' + inserted + ' added, ' + changed + ' updated');
}

function f1BreakdownEvents(races) {
  return races.map(function (race) {
    return {
      label: race.gp.label,
      rowMatch: race.gp.rowMatch,
      rowFor: function (pickName) {
        var f = matchAthleteStrict(pickName, race.finishers);
        var pos = f && /^\d+$/.test(f.positionText) ? f.position : null;
        return {
          result: pos && PODIUM_LABEL[pos] ? PODIUM_LABEL[pos] : 'Outside P3',
          score: finishText(f),
          pts: pos && FEATURED_GP_BONUS[pos] ? FEATURED_GP_BONUS[pos] : 0,
        };
      },
    };
  });
}

// Sums podium bonus per driver across every featured GP already run this
// season (a driver can podium at more than one of the 4) and keyed by the
// driver's own full name so matchAthlete() can resolve it the same way it
// resolves base-scoring driver names.
function aggregateF1Bonus(podiums) {
  var byDriver = {};
  for (var p of podiums) {
    if (!byDriver[p.driverName]) byDriver[p.driverName] = { total: 0, notes: [] };
    byDriver[p.driverName].total += p.bonus;
    byDriver[p.driverName].notes.push(p.gpTier + ' P' + p.position + ' (+' + p.bonus + ')');
  }
  return byDriver;
}

// ═══════════════════════════════════════════════════════════════════════
// TENNIS / GOLF MAJOR BONUS — matched by TOURNAMENT NAME, never by
// calendar date. Majors drift by a week or two year to year; scanning the
// whole current calendar year for an event whose name contains one of
// these (rather than assuming e.g. "Wimbledon is always late June") keeps
// this working without a yearly edit.
// Golf: high-moderate confidence — flat per-tournament leaderboard.
// Tennis: lowest confidence of everything in this file — classifies
// Final/semifinal exits from free-text match-event labels rather than a
// single leaderboard call, and that exact label shape wasn't verified
// live from this build environment (network-policy blocked). Watch its
// first live run's logs (classification misses are logged, never guessed).
// ═══════════════════════════════════════════════════════════════════════
const MAJOR_NAMES = {
  Tennis: ['australian open', 'french open', 'roland garros', 'wimbledon', 'us open'],
  Golf: ['masters tournament', 'the masters', 'pga championship', 'u.s. open', 'us open', 'the open championship', 'british open'],
};
const TENNIS_MAJOR_BONUS = { win: 5, final: 3, semifinal: 2 };
const GOLF_MAJOR_BONUS = { win: 5, runnerup: 3, top10: 2 };

// Canonical display name + breakdown-row matcher per major. `rowMatch`
// recognizes an existing event_majors row however it was originally typed
// (rows were hand-entered before this automation), so the cron updates it
// in place rather than adding a duplicate. Ordered so the more specific
// name is checked first ("U.S. Open" before "The Open").
const GOLF_MAJORS = [
  { label: 'Masters', match: function (n) { return n.includes('masters'); } },
  { label: 'PGA Championship', match: function (n) { return n.includes('pga'); } },
  { label: 'U.S. Open', match: function (n) { return /\bu\.s\. open\b|\bus open\b/.test(n); } },
  { label: 'The Open Championship', match: function (n) { return !/\bu\.s\.|\bus open\b/.test(n) && (n.includes('open championship') || n.includes('british open') || n.trim() === 'the open' || n.trim() === 'open'); } },
];
const TENNIS_MAJORS = [
  { label: 'Australian Open', match: function (n) { return n.includes('australian open') || /\baus open\b/.test(n); } },
  { label: 'French Open', match: function (n) { return n.includes('french open') || n.includes('roland garros') || n.includes('roland-garros'); } },
  { label: 'Wimbledon', match: function (n) { return n.includes('wimbledon'); } },
  { label: 'US Open', match: function (n) { return /\bus open\b|\bu\.s\. open\b/.test(n); } },
];
// Tennis and Golf majors count toward the fantasy season they fall in:
// draft (seasons.fy_start) through Oscar night (resolveFantasyYearEnd). For
// Tennis that's French Open → Wimbledon → US Open → the NEXT January's
// Australian Open; the AO played just before a season's draft belongs to
// the previous season. ESPN's scoreboard is queried per calendar year, so
// fetch every year the window touches and keep events dated inside it.
// With no window (fy_start missing), fall back to the current calendar
// year, the old behavior.
function windowYears(win) {
  if (!win) return [new Date().getFullYear()];
  var a = parseInt(win.start.slice(0, 4), 10), b = parseInt(win.end.slice(0, 4), 10), out = [];
  for (var y = a; y <= b; y++) out.push(y);
  return out;
}
function inWindow(win, e) {
  if (!win) return true;
  var d = (e && (e.date || e.competitions?.[0]?.date || e.endDate)) || '';
  if (!d) return false;
  var day = d.slice(0, 10);
  return day >= win.start && day <= win.end;
}
async function fetchEspnYears(base, win) {
  var all = [], thisYear = new Date().getFullYear();
  for (var year of windowYears(win)) {
    var res = await fetch(base + '?dates=' + year + '0101-' + year + '1231', { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error('HTTP ' + res.status + ' for ' + year);
    var data = await res.json();
    var yearEvents = data?.events || [];
    // A year that has started always has events on ESPN's calendar, so an
    // empty list is a bad read, not an empty season. Read as "no majors
    // played", it would reset every major row and clear real bonuses.
    // Next year's calendar may legitimately not be published yet.
    if (yearEvents.length === 0 && year <= thisYear) throw new Error('no events returned for ' + year);
    yearEvents.forEach(function (e) { if (inWindow(win, e)) all.push(e); });
  }
  return all;
}

// A breakdown entry for a major that hasn't been played yet this season.
// Inserted or updated the same as any other event: inserting is what
// makes sure the row exists at all (e.g. the very first Australian Open
// row of a new season, before it's been played even once), and updating
// is what stops a row carried over from the previous window, e.g. last
// January's Australian Open, from going on showing last season's result
// and points.
function pendingMajorEvent(def) {
  return { label: def.label, rowMatch: def.match, rowFor: function () { return { result: 'Not yet played', score: null, pts: 0 }; } };
}

function findMajor(list, lowerName) { return list.find(function (m) { return m.match(lowerName); }) || null; }

// Golf: returns { byAthlete, events }. byAthlete feeds the bonus exactly as
// before. events has one breakdown entry per completed major with the
// whole field, so every pick gets a row (Winner / Runner-up / Top 10 /
// Outside top 10 / Missed cut / Did not play).
async function fetchGolfMajorBonus(win) {
  var byGolfer = {}, events = [], ok = false;
  try {
    var allEvents = await fetchEspnYears('https://site.api.espn.com/apis/site/v2/sports/golf/pga/scoreboard', win);
    ok = true;
    var majors = allEvents.filter(function (e) {
      var name = (e.name || e.shortName || '').toLowerCase();
      var completed = !!e?.status?.type?.completed;
      return completed && MAJOR_NAMES.Golf.some(function (m) { return name.includes(m); });
    });
    for (var major of majors) {
      try {
        var lbUrl = 'https://site.api.espn.com/apis/site/v2/sports/golf/pga/leaderboard?tournamentId=' + major.id;
        var lres = await fetch(lbUrl, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(10000) });
        // A major ESPN lists as finished but whose leaderboard can't be read
        // would otherwise look "not yet played", and the stale-bonus cleanup
        // could clear a real result during an outage. Treat the whole read
        // as failed instead.
        if (!lres.ok) { ok = false; console.error('  Golf major leaderboard HTTP ' + lres.status + ' for ' + major.name); continue; }
        var ldata = await lres.json();
        var competitors = ldata?.events?.[0]?.competitions?.[0]?.competitors || [];
        var field = [];
        for (var c of competitors) {
          var name = c?.athlete?.displayName || c?.athlete?.name;
          var posRaw = String(c?.status?.position?.displayValue ?? c?.status?.position?.id ?? '');
          var posMatch = posRaw.match(/\d+/);
          var pos = posMatch ? parseInt(posMatch[0], 10) : null;
          if (name) field.push({ name: name, position: pos, positionText: posRaw });
          if (!pos || !name) continue;
          var tier = 0, label = '';
          if (pos === 1) { tier = GOLF_MAJOR_BONUS.win; label = 'Won ' + major.name; }
          else if (pos === 2) { tier = GOLF_MAJOR_BONUS.runnerup; label = 'Runner-up ' + major.name; }
          else if (pos <= 10) { tier = GOLF_MAJOR_BONUS.top10; label = 'Top 10 ' + major.name; }
          if (tier === 0) continue;
          if (!byGolfer[name]) byGolfer[name] = { total: 0, notes: [] };
          byGolfer[name].total += tier;
          byGolfer[name].notes.push(label);
        }
        // A finished major always has a winner. A 200 response with no
        // players, or none in 1st (an empty or reshaped body), is a failed
        // read for the same reason as an HTTP error above.
        if (!field.some(function (f) { return f.position === 1; })) { ok = false; console.error('  Golf major leaderboard for ' + major.name + ' has no winner (' + field.length + ' players read)'); continue; }
        var def = findMajor(GOLF_MAJORS, (major.name || '').toLowerCase());
        if (def) events.push(golfBreakdownEvent(def, field));
        else console.log('  Golf: completed major "' + major.name + '" has no breakdown-row mapping, skipping its row');
      } catch (err) { ok = false; console.error('  Golf major leaderboard fetch failed for ' + major.name + ':', err.message); }
    }
  } catch (err) { console.error('  Golf major scoreboard fetch failed:', err.message); }
  // An incomplete read (any year or any leaderboard failed) writes nothing:
  // partial totals would lower the bonus of someone whose major didn't
  // load, so leave every stored bonus and row as it is until a full read.
  if (!ok) return { byAthlete: {}, events: [], ok: false };
  var played = events.map(function (e) { return e.label; });
  GOLF_MAJORS.forEach(function (def) { if (played.indexOf(def.label) === -1) events.push(pendingMajorEvent(def)); });
  return { byAthlete: byGolfer, events: events, ok: ok };
}

function golfBreakdownEvent(def, field) {
  return {
    label: def.label,
    rowMatch: def.match,
    rowFor: function (pickName) {
      var g = matchAthleteStrict(pickName, field);
      if (!g) return { result: 'Did not play', score: null, pts: 0 };
      var pos = g.position, text = g.positionText || null;
      if (pos === 1) return { result: 'Winner', score: text, pts: GOLF_MAJOR_BONUS.win };
      if (pos === 2) return { result: 'Runner-up', score: text, pts: GOLF_MAJOR_BONUS.runnerup };
      if (pos && pos <= 10) return { result: 'Top 10', score: text, pts: GOLF_MAJOR_BONUS.top10 };
      if (pos) return { result: 'Outside top 10', score: text, pts: 0 };
      if (/wd/i.test(text)) return { result: 'Withdrew', score: text, pts: 0 };
      if (/dq/i.test(text)) return { result: 'DQ', score: text, pts: 0 };
      return { result: 'Missed cut', score: text || 'CUT', pts: 0 };
    },
  };
}

// Tennis: returns { byAthlete, events }. Unlike Golf, this source only
// shows who reached the semifinals and final of each major, not the whole
// draw. So a pick who isn't among the last four gets "Before SF" with no
// finer detail: it can't tell an early loss from not entering. A
// breakdown row is only written for a major once its final has been seen
// (i.e. the major is over), so a mid-tournament run never labels anyone.
// ESPN's tennis scoreboard returns one event per TOURNAMENT, not per
// match: e.name/e.shortName is just the tournament's own name (e.g.
// "Roland Garros", "US Open") and carries no round info, and there is no
// e.competitions at all on that event — confirmed live; this file's
// original guess at the shape was wrong. The real match-by-match data is
// nested under e.groupings[], one entry per draw (mens-singles,
// womens-singles, mens-doubles, ...); each grouping's own competitions[]
// is the actual match list, and each match carries a numeric round.id
// (Final = "7", Semifinal = "6", confirmed the same across majors) — a
// reliable signal, unlike matching "final" as a substring of free text
// (which also collides with "Quarterfinal"/"Semifinal", and never had
// anything to match against here anyway since no such text exists on
// these tournament-level events).
const TENNIS_SINGLES_GROUPING = 'mens-singles';
const TENNIS_ROUND_ID = { SEMIFINAL: '6', FINAL: '7' };
async function fetchTennisMajorBonus(win) {
  var byPlayer = {}, finalists = {}, ok = false;
  try {
    var allEvents = await fetchEspnYears('https://site.api.espn.com/apis/site/v2/sports/tennis/atp/scoreboard', win);
    ok = true;
    for (var e of allEvents) {
      if (!e?.status?.type?.completed) continue;
      var lowerName = (e.name || '').toLowerCase();
      var majorName = MAJOR_NAMES.Tennis.find(function (m) { return lowerName.includes(m); });
      if (!majorName) continue;
      var def = findMajor(TENNIS_MAJORS, majorName);
      if (!def) continue;
      var grouping = (e.groupings || []).find(function (g) { return g?.grouping?.slug === TENNIS_SINGLES_GROUPING; });
      // A finished major always has a singles draw. Without one this is a
      // bad read, and skipping it would make the major look unplayed (same
      // reasoning as Golf's winner check).
      if (!grouping) { ok = false; console.error('  Tennis: finished major ' + def.label + ' has no ' + TENNIS_SINGLES_GROUPING + ' draw'); continue; }
      var bucket = finalists[def.label] = finalists[def.label] || { def: def, finalSeen: false, players: [] };

      for (var c of grouping.competitions || []) {
        if (!c?.status?.type?.completed) continue;
        var roundId = c?.round?.id;
        var isFinal = roundId === TENNIS_ROUND_ID.FINAL;
        var isSemi = roundId === TENNIS_ROUND_ID.SEMIFINAL;
        if (!isFinal && !isSemi) continue;
        // A completed final or semifinal names both players and one winner.
        // Without that, scoring it would drop or lower those players'
        // bonuses, so it's a bad read like a missing final.
        var named = (c.competitors || []).filter(function (ct) { return ct?.athlete?.displayName || ct?.athlete?.name; });
        if (named.length !== 2 || named.filter(function (ct) { return !!ct?.winner; }).length !== 1) {
          ok = false;
          console.error('  Tennis: finished major ' + def.label + ' has a ' + (isFinal ? 'final' : 'semifinal') + ' without both players and one winner');
          continue;
        }
        if (isFinal) bucket.finalSeen = true;

        for (var ct of c.competitors || []) {
          var name = ct?.athlete?.displayName || ct?.athlete?.name;
          if (!name) continue;
          var won = !!ct?.winner;
          var tier = 0, label = '', rowResult = '';
          if (isFinal && won) { tier = TENNIS_MAJOR_BONUS.win; label = 'Won ' + def.label; rowResult = 'Winner'; }
          else if (isFinal && !won) { tier = TENNIS_MAJOR_BONUS.final; label = 'Runner-up ' + def.label; rowResult = 'Runner-up'; }
          else if (isSemi && !won) { tier = TENNIS_MAJOR_BONUS.semifinal; label = 'Lost ' + def.label + ' SF'; rowResult = 'Semifinal'; }
          if (tier === 0) continue;
          if (!byPlayer[name]) byPlayer[name] = { total: 0, notes: [] };
          byPlayer[name].total += tier;
          byPlayer[name].notes.push(label);
          bucket.players.push({ name: name, result: rowResult, pts: tier });
        }
      }
    }
  } catch (err) { console.error('  Tennis major fetch failed:', err.message); }
  // Every bucket is a major ESPN lists as finished, so one with no
  // completed final is an incomplete read, not a major still to come.
  Object.keys(finalists).forEach(function (k) {
    if (!finalists[k].finalSeen) { ok = false; console.error('  Tennis: finished major ' + k + ' has no completed final'); }
  });
  var events = Object.keys(finalists).map(function (k) { return finalists[k]; })
    .filter(function (b) { return b.finalSeen; })
    .map(tennisBreakdownEvent);
  // Same rule as Golf: if either calendar year failed to load, write nothing.
  if (!ok) return { byAthlete: {}, events: [], ok: false };
  var played = events.map(function (e) { return e.label; });
  TENNIS_MAJORS.forEach(function (def) { if (played.indexOf(def.label) === -1) events.push(pendingMajorEvent(def)); });
  return { byAthlete: byPlayer, events: events, ok: ok };
}

function tennisBreakdownEvent(bucket) {
  return {
    label: bucket.def.label,
    rowMatch: bucket.def.match,
    rowFor: function (pickName) {
      var p = matchAthleteStrict(pickName, bucket.players);
      if (!p) return { result: 'Before SF', score: null, pts: 0 };
      return { result: p.result, score: null, pts: p.pts };
    },
  };
}

// Golf scores from the season's draft (seasons.fy_start; Jan 1 of the season
// year if that's missing) through Aug 31 of the season year. After that it
// stays frozen until the next draft starts a new season. A plain month/day
// window can't express that: the old Jan 1 restart rescored the still-active
// season from the new year's world ranking every January.
function isGolfActive(seasonYear, majorWindow, now) {
  var today = (now || new Date()).toISOString().slice(0, 10);
  var start = (majorWindow && majorWindow.start) || (seasonYear + '-01-01');
  return today >= start && today <= seasonYear + '-08-31';
}

function isActive(config) {
  var now = new Date(), month = now.getMonth() + 1, day = now.getDate(), today = month * 100 + day;
  var start = config.activeStart.month * 100 + config.activeStart.day, freeze = config.freezeDate.month * 100 + config.freezeDate.day;
  return start <= freeze ? (today >= start && today <= freeze) : (today >= start || today <= freeze);
}
 
async function fetchTennisRankings() {
  try {
    var res = await fetch('https://site.api.espn.com/apis/site/v2/sports/tennis/atp/rankings', { headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (!res.ok) return null;
    var data = await res.json();
    var rankings = data?.rankings || [];
    var sr = rankings.find(function(r) { return (r.name || '').toLowerCase().includes('singles') || (r.name || '').toLowerCase().includes('atp') || rankings.length === 1; }) || rankings[0];
    if (!sr?.ranks) return null;
    return sr.ranks.map(function(e) { return { name: e.athlete?.displayName || e.athlete?.name || '', shortName: e.athlete?.shortName || '', points: e.points || e.stat || 0, rank: e.current || e.rank || 0 }; });
  } catch (err) { console.error(' Tennis fetch error:', err.message); return null; }
}
 
async function fetchGolfRankings() {
  try {
    var res = await fetch('https://www.espn.com/golf/rankings', { headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (!res.ok) return null;
    var html = await res.text();
    var golfers = [], regex = /golf\/player\/_\/id\/\d+\/([^"]+)"[^>]*>([^<]+)/g, match, rank = 1;
    while ((match = regex.exec(html)) !== null) {
      var name = match[2].trim();
      if (name && !golfers.find(function(g) { return g.name === name; })) { golfers.push({ name: name, position: rank, shortName: '' }); rank++; }
    }
    return golfers.length > 0 ? golfers : null;
  } catch (err) { console.error(' Golf fetch error:', err.message); return null; }
}
 
// ═══════════════════════════════════════════════════════════
// F1 STANDINGS — ESPN HTML scrape (primary) + Jolpica (fallback)
// ═══════════════════════════════════════════════════════════
 
/**
 * PRIMARY: ESPN Racing standings page (server-rendered HTML)
 * URL: https://www.espn.com/racing/standings/_/series/f1/year/{season}
 * This is the OLD racing section — it renders standings as HTML table,
 * unlike espn.com/f1/standings which uses client-side JS.
 * Same pattern used by fetchGolfRankings() in this cron.
 */
async function fetchF1FromESPNHtml(seasonYear) {
  try {
    var url = 'https://www.espn.com/racing/standings/_/series/f1/year/' + seasonYear;
    console.log('  F1: Trying ESPN HTML scrape → ' + url);
    var res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (!res.ok) {
      console.log('  F1: ESPN HTML returned HTTP ' + res.status);
      return null;
    }
    var html = await res.text();
 
    // Parse driver rows from the standings table
    // Each row has: racing/driver/_/id/{id}/{slug}  and then the driver name + points
    var drivers = [];
    var regex = /racing\/driver\/_\/id\/\d+\/[^"]*"[^>]*>([^<]+)<[\s\S]*?<td[^>]*>([\d.]+)<\/td>/g;
    var match;
    while ((match = regex.exec(html)) !== null) {
      var name = match[1].trim();
      var points = parseFloat(match[2]) || 0;
      if (name && !drivers.find(function(d) { return d.name === name; })) {
        drivers.push({ name: name, shortName: '', points: points });
      }
    }
 
    // Fallback regex if the table structure is slightly different
    if (drivers.length === 0) {
      // Try a simpler approach: find all driver links followed by point values
      var simpleRegex = /racing\/driver\/_\/id\/\d+\/[^"]+">([^<]+)/g;
      var pointRegex = /<td[^>]*class="[^"]*"[^>]*>(\d+)<\/td>/g;
      var names = [], pts = [];
      while ((match = simpleRegex.exec(html)) !== null) names.push(match[1].trim());
      while ((match = pointRegex.exec(html)) !== null) pts.push(parseFloat(match[1]) || 0);
      // The first set of numbers after driver names should be points
      for (var i = 0; i < names.length && i < pts.length; i++) {
        drivers.push({ name: names[i], shortName: '', points: pts[i] });
      }
    }
 
    if (drivers.length > 0) {
      console.log('  F1: ESPN HTML returned ' + drivers.length + ' drivers');
    } else {
      console.log('  F1: ESPN HTML — could not parse driver data');
    }
    return drivers.length > 0 ? drivers : null;
  } catch (err) {
    console.error('  F1: ESPN HTML fetch error:', err.message);
    return null;
  }
}
 
/**
 * FALLBACK 1: Jolpica API (Ergast successor)
 * Endpoint: https://api.jolpi.ca/ergast/f1/{season}/driverStandings.json
 * Updates on Mondays after each race weekend.
 * Rate limit: 200 requests/hour (unauthenticated)
 */
async function fetchF1FromJolpica(seasonYear) {
  try {
    var url = 'https://api.jolpi.ca/ergast/f1/' + seasonYear + '/driverStandings.json';
    console.log('  F1: Trying Jolpica API → ' + url);
    var res = await fetch(url, {
      headers: { 'User-Agent': 'FantasyLifeHub/1.0' },
      signal: AbortSignal.timeout(10000)
    });
    if (!res.ok) {
      console.log('  F1: Jolpica returned HTTP ' + res.status);
      return null;
    }
    var data = await res.json();
 
    var standingsTable = data?.MRData?.StandingsTable;
    var standingsLists = standingsTable?.StandingsLists;
    if (!standingsLists || standingsLists.length === 0) {
      console.log('  F1: Jolpica returned empty StandingsLists');
      return null;
    }
 
    var driverStandings = standingsLists[0]?.DriverStandings;
    if (!driverStandings || driverStandings.length === 0) {
      console.log('  F1: Jolpica returned empty DriverStandings');
      return null;
    }
 
    var drivers = driverStandings.map(function(entry) {
      var driver = entry.Driver || {};
      var firstName = driver.givenName || '';
      var lastName = driver.familyName || '';
      var fullName = (firstName + ' ' + lastName).trim();
      var points = parseFloat(entry.points) || 0;
      return { name: fullName, shortName: (driver.code || '').toUpperCase(), points: points };
    });
 
    console.log('  F1: Jolpica returned ' + drivers.length + ' drivers');
    return drivers.length > 0 ? drivers : null;
  } catch (err) {
    console.error('  F1: Jolpica fetch error:', err.message);
    return null;
  }
}
 
/**
 * FALLBACK 2: ESPN hidden JSON API
 * Known issue: Returns empty/zero data for 2026 F1 season.
 * Kept as last resort in case it starts working again.
 */
async function fetchF1FromESPNApi() {
  try {
    console.log('  F1: Trying ESPN JSON API fallback...');
    var res = await fetch('https://site.api.espn.com/apis/site/v2/sports/racing/f1/standings', {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(10000)
    });
    if (!res.ok) return null;
    var data = await res.json();
    var drivers = [];
 
    for (var group of (data?.children || [])) {
      for (var entry of (group?.standings?.entries || [])) {
        var ath = entry?.athlete || entry?.team; if (!ath) continue;
        var stats = entry?.stats || [];
        var pt = stats.find(function(s) { return s.name === 'points' || s.abbreviation === 'PTS'; });
        drivers.push({ name: ath.displayName || ath.name || '', shortName: ath.shortName || '', points: pt ? parseFloat(pt.value || pt.displayValue) : 0 });
      }
    }
    if (drivers.length === 0) {
      for (var entry2 of (data?.standings?.entries || [])) {
        var ath2 = entry2?.athlete || entry2?.team; if (!ath2) continue;
        var stats2 = entry2?.stats || [];
        var pt2 = stats2.find(function(s) { return s.name === 'points' || s.abbreviation === 'PTS'; });
        drivers.push({ name: ath2.displayName || ath2.name || '', shortName: ath2.shortName || '', points: pt2 ? parseFloat(pt2.value || pt2.displayValue) : 0 });
      }
    }
 
    console.log('  F1: ESPN API returned ' + drivers.length + ' drivers');
    return drivers.length > 0 ? drivers : null;
  } catch (err) {
    console.error('  F1: ESPN API fetch error:', err.message);
    return null;
  }
}
 
/**
 * Combined F1 fetch — tries 3 sources in order:
 *   1. ESPN HTML scrape (most reliable for 2026)
 *   2. Jolpica API (Ergast successor)
 *   3. ESPN JSON API (currently broken for F1 2026)
 * Also validates total points > 0 to avoid resetting with stale data.
 */
async function fetchF1Standings(seasonYear) {
  var drivers = await fetchF1FromESPNHtml(seasonYear);
 
  if (!drivers) {
    drivers = await fetchF1FromJolpica(seasonYear);
  }
 
  if (!drivers) {
    drivers = await fetchF1FromESPNApi();
  }
 
  if (!drivers || drivers.length === 0) {
    console.log('  F1: All 3 sources failed — no data available');
    return null;
  }
 
  // Safety check: don't return all-zero standings mid-season
  var totalPoints = drivers.reduce(function(sum, d) { return sum + d.points; }, 0);
  if (totalPoints === 0) {
    console.log('  F1: All drivers have 0 points — likely stale data, skipping');
    return null;
  }
 
  return drivers;
}
 
/**
 * Matches a pick name against ESPN athlete data.
 * Uses normalizeStr() to strip diacritics before comparing,
 * so "Åberg" matches "Aberg", "Højgaard" matches "Hojgaard", etc.
 */
// Stricter name match for bonus and breakdown rows. matchAthlete below
// falls back to "same last name" and then substring matching, which is
// fine for base standings (every pick IS in the standings) but wrong
// against a field the pick may not be in: a Golf major's ~150-player
// leaderboard would hand "Tom Kim" Si Woo Kim's finish when Tom Kim
// didn't play. Here a last-name match also requires the pick's other
// name parts to agree (as a prefix either way, so "Alex Albon" still
// finds "Alexander Albon" and "Kimi Antonelli" finds "Andrea Kimi
// Antonelli"); a one-word pick ("Lindblad") matches only if exactly one
// athlete has that last name.
function matchAthleteStrict(pickName, athletes) {
  var pick = pickName.trim(), alias = NAME_ALIASES[pick], terms = alias ? [alias, pick] : [pick];
  for (var term of terms) {
    var lower = normalizeStr(term).replace(/[.]/g, '').trim();
    var norm = function (a) { return normalizeStr(a.name).replace(/[.]/g, '').trim(); };
    var exact = athletes.find(function (a) { return norm(a) === lower; }); if (exact) return exact;
    var tokens = lower.split(/\s+/), last = tokens.pop();
    var sameLast = athletes.filter(function (a) { return norm(a).split(/\s+/).pop() === last; });
    if (tokens.length === 0) { if (sameLast.length === 1) return sameLast[0]; continue; }
    var hit = sameLast.find(function (a) {
      var given = norm(a).split(/\s+/).slice(0, -1);
      return tokens.every(function (t) { return given.some(function (g) { return g.startsWith(t) || t.startsWith(g); }); });
    });
    if (hit) return hit;
  }
  return null;
}

function matchAthlete(pickName, espnAthletes) {
  var pick = pickName.trim(), alias = NAME_ALIASES[pick], terms = alias ? [alias, pick] : [pick];
  for (var term of terms) {
    var lower = normalizeStr(term);
    var exact = espnAthletes.find(function(a) { return normalizeStr(a.name) === lower; }); if (exact) return exact;
    var lastName = lower.split(' ').pop();
    var lnm = espnAthletes.find(function(a) { return normalizeStr(a.name).split(' ').pop() === lastName; }); if (lnm) return lnm;
    var con = espnAthletes.find(function(a) { return normalizeStr(a.name).includes(lower) || lower.includes(normalizeStr(a.name)); }); if (con) return con;
  }
  return null;
}
 
// One place that knows each league's bonus source. Returns { byAthlete,
// events }: byAthlete drives picks.bonus/bonus_note, events drives the
// event_majors breakdown rows (see syncEventRows).
async function fetchBonusData(league, seasonYear, win) {
  if (league === 'F1') {
    var gpData = await fetchFeaturedGPPodiums(seasonYear);
    return { byAthlete: aggregateF1Bonus(gpData.podiums), events: f1BreakdownEvents(gpData.races), ok: false };
  }
  if (league === 'Golf') return fetchGolfMajorBonus(win);
  if (league === 'Tennis') return fetchTennisMajorBonus(win);
  return { byAthlete: {}, events: [], ok: false };
}

// True when every part of a bonus note is one this cron writes for a
// Tennis/Golf major ("Won wimbledon", "Runner-up ...", "Lost ... SF",
// "Top 10 ..."). Used to clear a bonus that only came from majors outside
// this season's window, without ever touching a hand-written note.
function isAutoMajorNote(note) {
  if (!note) return false;
  return String(note).split(' | ').every(function (part) { return /^(Won|Runner-up|Top 10) .+/.test(part) || /^Lost .+ SF$/.test(part); });
}

module.exports = async function handler(req, res) {
  var authHeader = req.headers['authorization'], cronSecret = process.env.CRON_SECRET;
  if (!cronSecret || authHeader !== 'Bearer ' + cronSecret) return res.status(401).json({ error: 'Unauthorized' });
  if (!SUPABASE_SERVICE_KEY) return res.status(500).json({ error: 'Missing SUPABASE_SERVICE_KEY env var' });
 
  var supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);
  console.log(' Fantasy Life — Updating Event Rankings...\n');
 
  var { data: season } = await supabase.from('seasons').select('year, locks, fy_start, fy_end').eq('status', 'active').single();
  if (!season) return res.status(200).json({ message: 'No active season found, skipping' });

  // Draft → Oscar night window for Tennis/Golf majors (see windowYears).
  var majorWindow = null;
  if (season.fy_start && season.fy_end) {
    var fyEnd = await resolveFantasyYearEnd(season.year, season.fy_end, fetchWikipediaWikitext);
    majorWindow = { start: String(season.fy_start).slice(0, 10), end: String(fyEnd).slice(0, 10) };
    console.log(' Major window: ' + majorWindow.start + ' → ' + majorWindow.end);
  } else {
    console.log(' Active season has no fy_start/fy_end; Tennis/Golf majors fall back to the calendar year');
  }
 
  var seasonYear = season.year, locks = season.locks || {};
  var { data: membersArr } = await supabase.from('members').select('id, name');
  var memberNameById = {};
  (membersArr || []).forEach(function(m) { memberNameById[m.id] = m.name; });
 
  var results = {};
  // Collected across all three leagues, then batch-written once at the
  // end via writeScoreEventsAndNotify (api/_lib/push.js) — same pattern
  // update-sports.js established first.
  var scoreEvents = [];

  for (var [league, config] of Object.entries(EVENT_LEAGUES)) {
    console.log('Processing ' + league + '...');
    // Golf's start is the draft (fy_start) even when fy_end is missing and
    // majorWindow couldn't be built.
    var golfWindow = majorWindow || (season.fy_start ? { start: String(season.fy_start).slice(0, 10) } : null);
    var leagueActive = config.frozenUntilDraft ? isGolfActive(seasonYear, golfWindow) : isActive(config);
    if (!leagueActive) {
      // Frozen: base and bonus stay exactly as they are. Breakdown rows are
      // still synced, since they're display-only and their points come
      // from the same data that set the (now frozen) bonus. Without this,
      // a league that froze before this sync existed (Golf, Aug 31) would
      // never get rows for the majors it already scored.
      var { data: frozenPicks } = await supabase.from('picks').select('id, member_id, pick').eq('season_year', seasonYear).eq('category', league);
      if (frozenPicks && frozenPicks.length > 0) {
        var frozenBonus = await fetchBonusData(league, seasonYear, majorWindow);
        await syncEventRows(supabase, league, frozenPicks, frozenBonus.events, locks, memberNameById);
      }
      results[league] = { status: 'frozen', reason: 'Past freeze date (breakdown rows synced only)' };
      continue;
    }
 
    var { data: picks, error: pickErr } = await supabase.from('picks').select('id, member_id, pick, base, bonus, bonus_note').eq('season_year', seasonYear).eq('category', league);
    if (pickErr || !picks || picks.length === 0) { results[league] = { status: 'skipped', reason: 'no picks' }; continue; }
 
    var espnData = null;
    if (league === 'Tennis') espnData = await fetchTennisRankings();
    else if (league === 'Golf') espnData = await fetchGolfRankings();
    else if (league === 'F1') espnData = await fetchF1Standings(seasonYear);
    // No rankings at all is a source outage: report every pick and flag it
    // (noneMatched) so Health and the cron_runs alert see it, rather than a
    // quiet 200 that looks healthy.
    if (!espnData || espnData.length === 0) {
      results[league] = { status: 'skipped', reason: 'no data from any source', noneMatched: true,
        unmatched: picks.map(function(p) { return { member: p.member_id, pick: p.pick }; }) };
      continue;
    }
 
    console.log(' ' + league + ': Found ' + espnData.length + ' athletes/drivers');
 
    var matched = [];
    for (var pick of picks) {
      // Strict matching here too (see matchAthleteStrict): a pick who drops
      // out of the ESPN rankings list must read "Not found", not score a
      // same-surname player's ranking.
      var athlete = matchAthleteStrict(pick.pick, espnData);
      if (!athlete && matchAthlete(pick.pick, espnData)) {
        console.log('  ' + league + ': "' + pick.pick + '" only loosely matches "' + matchAthlete(pick.pick, espnData).name + '"; not counting it. Check the pick spelling if that is the same player.');
      }
      // Golf ranks ascending (lower world position is better), so an
      // unmatched golfer must rank last (999, as for a matched golfer with
      // no position), not at 0, which would hand them first place. Tennis
      // and F1 rank descending, where 0 already means last.
      var metric = config.sortDirection === 'asc' ? 999 : 0, record = 'Not found';
      if (athlete) {
        if (league === 'Golf') { metric = athlete.position || 999; record = '#' + metric; }
        else { metric = athlete.points || 0; record = metric.toLocaleString() + ' pts'; }
      }
      matched.push({ ...pick, espnName: athlete ? athlete.name : null, metric: metric, record: record });
    }

    // Tennis/Golf rankings stop at a fixed depth (ATP JSON: 150, golf page:
    // 200), so a correctly spelled player ranked below it is otherwise
    // indistinguishable from a typo. Ask ESPN's player search whether each
    // missing pick exists (api/_lib/athleteSearch.js). A confirmed player
    // keeps the same last-place metric (no free source has their points),
    // but is reported as below_ranking_list, not unmatched, so Health and
    // the stale-unmatched alert don't call it a spelling problem. The lookup
    // never changes a metric, so a failed one can't move anyone's score: it
    // just leaves the pick unmatched, as before.
    // Skipped when nothing matched the list at all: that's a source outage
    // (noneMatched below), and searching would only hide it.
    var anyInList = matched.some(function(m) { return !!m.espnName; });
    var searchSport = league === 'Tennis' ? 'tennis' : league === 'Golf' ? 'golf' : null;
    if (searchSport && anyInList) {
      await Promise.all(matched.filter(function(m) { return !m.espnName; }).map(async function(m) {
        var found = await findEspnPlayer(m.pick, { sport: searchSport, league: league === 'Tennis' ? 'atp' : null, match: matchAthleteStrict });
        if (found.status === 'found') {
          m.espnName = found.name;
          m.belowList = true;
          m.record = 'Outside ESPN top ' + espnData.length;
          console.log('  ' + league + ': "' + m.pick + '" is a real player (' + found.name + ') ranked below ESPN\'s top ' + espnData.length + '; last place, not a spelling problem.');
        } else if (found.status === 'error') {
          console.warn('  ' + league + ': player search for "' + m.pick + '" failed (' + found.error + '); leaving it unmatched.');
        }
      }));
    }

    // Unmatched picks are reported even when the league is skipped below,
    // so Settings → Health and the cron_runs alerts see them
    // (api/_lib/cronRuns.js). noneMatched flags "every pick failed at
    // once", which usually means the source is down, not misspellings.
    var unmatchedPicks = matched.filter(function(m) { return !m.espnName; }).map(function(m) { return { member: m.member_id, pick: m.pick }; });
    var noneMatched = unmatchedPicks.length === matched.length;
    var totalMetric = matched.reduce(function(sum, m) { return sum + m.metric; }, 0);
    if (totalMetric === 0) { results[league] = { status: 'skipped', reason: noneMatched ? 'no pick matched the rankings' : 'all metrics zero', unmatched: unmatchedPicks, noneMatched: noneMatched }; continue; }
    // Nobody matched (e.g. a bad ESPN response): don't rescore everyone as
    // tied. For Golf, unmatched picks no longer read 0, so the check above
    // wouldn't catch this on its own.
    if (noneMatched) { results[league] = { status: 'skipped', reason: 'no pick matched the rankings', unmatched: unmatchedPicks, noneMatched: true }; continue; }

    if (config.sortDirection === 'asc') matched.sort(function(a, b) { return a.metric - b.metric; });
    else matched.sort(function(a, b) { return b.metric - a.metric; });

    matched = assignBasePointsWithTiebreaker(matched, picks.length);

    // ── Bonus resolution (F1 featured GPs / Tennis+Golf majors) ──
    // See FEATURED_GPS/MAJOR_NAMES + the 2026-11 changelog at the top of
    // this file. Keyed by athlete display name so matchAthlete() resolves
    // a pick against it exactly the same way it resolves base-score names.
    var bonusData = await fetchBonusData(league, seasonYear, majorWindow);
    var bonusByAthlete = bonusData.byAthlete;
    await syncEventRows(supabase, league, picks, bonusData.events, locks, memberNameById);
    var bonusAthleteList = Object.keys(bonusByAthlete).map(function (name) { return { name: name }; });

    var updated = 0, rankings = [];

    for (var m of matched) {
      var ownerName = memberNameById[m.member_id] || m.member_id;
      var baseLocked = isFieldLocked(locks, league, ownerName, 'base');
      var metricLocked = isFieldLocked(locks, league, ownerName, 'metric');
      var recordLocked = isFieldLocked(locks, league, ownerName, 'record');
      var bonusLocked = isFieldLocked(locks, league, ownerName, 'bonus');

      var bonusMatch = bonusAthleteList.length > 0 ? matchAthleteStrict(m.pick, bonusAthleteList) : null;
      var bonusEntry = bonusMatch ? bonusByAthlete[bonusMatch.name] : null;
      // No major in this season's window for this pick, but it still
      // carries a bonus this cron wrote earlier (e.g. from the Australian
      // Open just before the draft, which belongs to the previous season):
      // clear it. Only when the source was read successfully, and never a
      // hand-written note or a locked bonus.
      if (!bonusEntry && bonusData.ok && (Number(m.bonus) || 0) !== 0 && isAutoMajorNote(m.bonus_note)) {
        bonusEntry = { total: 0, notes: [] };
        console.log('  ' + (memberNameById[m.member_id] || m.member_id) + ': clearing bonus from majors outside this season (' + m.bonus_note + ')');
      }
      var bonusWritable = !!bonusEntry && !bonusLocked;
      var newBonusVal = bonusWritable ? bonusEntry.total : (Number(m.bonus) || 0);

      var updateObj = { updated_at: new Date().toISOString() };
      if (!baseLocked) updateObj.base = m.newBase;
      if (!metricLocked) updateObj.metric = m.metric;
      if (!recordLocked) updateObj.record = m.record;
      if (bonusWritable) { updateObj.bonus = bonusEntry.total; updateObj.bonus_note = bonusEntry.notes.length ? bonusEntry.notes.join(' | ') : null; }

      var skipped = [];
      if (baseLocked) skipped.push('base');
      if (metricLocked) skipped.push('metric');
      if (recordLocked) skipped.push('record');
      if (bonusEntry && bonusLocked) skipped.push('bonus');
      if (skipped.length > 0) console.log('  ' + ownerName + ': skipped locked: ' + skipped.join(', '));

      // Optimistic concurrency on whichever of base/bonus this cycle
      // writes — same fix, same reasoning as update-sports.js's
      // identical comment: without conditioning on the pre-update value
      // just read (m.base/m.bonus), two near-simultaneous invocations of
      // this cron (the scheduled run and a visitor's manual Refresh via
      // api/refresh-all.js, or a retried Vercel cron trigger) both push
      // their own score_events row for the same real change. Whichever
      // commits first moves base/bonus away from what this one read, so
      // a second invocation's conditional UPDATE matches zero rows.
      var updateQuery = supabase.from('picks').update(updateObj).eq('id', m.id);
      if (!baseLocked) updateQuery = updateQuery.eq('base', m.base);
      if (bonusWritable) updateQuery = updateQuery.eq('bonus', m.bonus);
      var { data: updatedRows, error: updateErr } = await updateQuery.select('id');
      if (updateErr) { console.error(' Failed to update ' + m.member_id + ':', updateErr.message); continue; }
      if (!updatedRows || updatedRows.length === 0) {
        console.log('  ' + m.member_id + ': base/bonus changed under us (a concurrent run already applied this) — skipping duplicate score event');
        continue;
      }
      updated++;

      // Diff against the pre-update row (m.base, m.bonus) to log what
      // actually moved — same pattern as update-sports.js, now also
      // accounting for a bonus change (F1/Tennis/Golf bonus resolved
      // above), not just base. A locked field's "new" value was never
      // set, so it stays equal to the pre-update value and contributes 0
      // to delta — no special case needed to skip locked no-ops.
      var newBaseVal = baseLocked ? (Number(m.base) || 0) : (Number(m.newBase) || 0);
      var oldTotal = (Number(m.base) || 0) + (Number(m.bonus) || 0);
      var newTotal = newBaseVal + newBonusVal;
      var delta = Math.round((newTotal - oldTotal) * 10) / 10;
      if (delta !== 0) {
        var causeParts = [];
        if (!baseLocked) causeParts.push(m.espnName ? (m.espnName + ' (' + m.record + ')') : 'Not found');
        if (bonusWritable && bonusEntry.notes.length) causeParts.push(bonusEntry.notes.join(' | '));
        else if (bonusWritable) causeParts.push('bonus cleared: majors outside this season');
        scoreEvents.push({
          season_year: seasonYear,
          member_id: m.member_id,
          category: league,
          delta: delta,
          cause: causeParts.join(' — ') || (m.espnName || 'Not found'),
          source: 'update-events',
        });
      }

      rankings.push({ rank: m.rank, member: m.member_id, pick: m.pick, espnMatch: m.espnName || 'Not found', status: m.belowList ? 'below_ranking_list' : undefined, metric: m.metric, record: m.record, base: newBaseVal, bonus: newBonusVal, total: newBaseVal + newBonusVal, bonusDetected: bonusEntry ? bonusEntry.notes.join(' | ') : undefined, lockedFields: skipped.length > 0 ? skipped : undefined });
    }

    console.log(' ' + league + ': Updated ' + updated + '/' + matched.length + ' picks');
    results[league] = { status: 'updated', updated: updated, total: picks.length, rankings: rankings };
  }

  await writeScoreEventsAndNotify(supabase, scoreEvents, memberNameById);

  console.log('\n Done!');
  return res.status(200).json({ message: 'Event rankings update complete', season: seasonYear, timestamp: new Date().toISOString(), results: results });
};

// For src/cron/majorReads.test.js.
module.exports.__testing = { fetchGolfMajorBonus, fetchTennisMajorBonus };

// Run log + Health panel + failure alerts (api/_lib/cronRuns.js). Keep last:
// it wraps the export and keeps every helper attached to it above.
module.exports = require('../_lib/cronRuns').withRunLog('update-events', module.exports);
