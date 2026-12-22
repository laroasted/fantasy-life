/**
* Fantasy Life — NCAAF & NCAAB AP Rankings + Bowl/Tournament Bonus Updater
* Respects commissioner locks from seasons.locks column.
*
* Tiebreaker: players with the same AP points split/average the base
* points they collectively occupy.
* e.g. 3-way tie for ranks 2–4 out of 12 = (11+10+9)/3 = 10.0 each
*
* FIX (2026-11) — Automated bowl/tournament bonus
*   Bonus used to be commissioner-only manual entry (Settings → Scores &
*   Bonus). Now resolved from ESPN's own postseason schedule data for each
*   picked team, same vendor already trusted for base scoring — mirrors
*   update-sports.js's playoff-bracket bonus (PLAYOFF_ROUNDS/classifyRound/
*   fetchTeamPostseasonGames/computePlayoffTier), rewritten file-local per
*   this repo's no-shared-lib-between-crons convention, with two
*   differences specific to college:
*
*   1. NCAAB's bracket (Round of 32 → Sweet 16 → Elite 8 → Final Four →
*      National Championship) is a clean single-elimination tree, exactly
*      like the five sports in update-sports.js — same "furthest-round-
*      reached, same tier whether won or lost" semantics for every round
*      but the championship.
*
*   2. NCAAF's bonus rule — "10:Win Natl Champ | 7:Lose Natl Champ |
*      5:Lose Semi | 3:Lose QF | 2:Lose 1st Rd | 1:Win Other Bowl" — is the
*      CFP era version (12 teams as of 2026, evergreen to a future
*      expansion since this classifies by round NAME, not bracket size).
*      Unlike an earlier draft of this file, every CFP round now follows
*      the exact same "furthest-round-reached, same tier whether won or
*      lost" semantics as NCAAB and the five sports in update-sports.js —
*      there's no special-cased win/lose split on any one round anymore.
*      The "1:Win Other Bowl" tier is a team that missed the CFP bracket
*      entirely but won its assigned non-playoff bowl — detected as "last
*      postseason game's text isn't a CFP round at all" (no "College
*      Football Playoff" prefix), using the bowl's own name (ESPN's note
*      headline) as the label; a non-playoff bowl LOSS resolves to an
*      explicit 0, not left untouched — a known, classified outcome, not
*      an unclassifiable guess. An unclassified game that IS CFP-prefixed
*      (a round-name wording this file's keywords don't recognize) returns
*      null instead of guessing Other Bowl — see computeNCAAFTier.
*
*   Round-name keywords verified live via Firecrawl against the actual
*   completed 2025-26 CFP (Jan 2026) and 2025-26 NCAA tournament (Mar/Apr
*   2026) note-headline text — see docs/bonus-automation.md. Evergreen by
*   design: matched by what ESPN calls the round this year. Bonus
*   resolution is gated per PICK, by that team's own postseason schedule
*   (fetchTeamPostseasonGames) actually having a completed game — not by a
*   day-scoped scoreboard query. An earlier version gated on "does today's
*   seasontype=3 scoreboard slate return anything," which Codex's review on
*   this PR caught as a real bug: both sports' scoreboard endpoint rejects a
*   date-range query (confirmed live — both return 400), and NCAAB's
*   endpoint is day-granular (confirmed live, unlike NCAAF's), so a single
*   gap day between rounds — routine in both brackets — could make that
*   check report "no bracket" and skip an already-decided result for a run
*   or more. A per-team schedule lookup has no such gap: it just returns
*   whatever that team has actually played, any day it's called.
*
*   Team IDs (needed for the per-team schedule lookup) come from a
*   SEPARATE full-roster endpoint (fetchESPNTeams), not the AP rankings
*   endpoint used for base scoring — the AP poll only lists ranked teams,
*   and an unranked team can still win a bowl game. The two fetches are
*   independent on purpose: if the AP poll endpoint has no data yet (e.g.
*   preseason), base scoring is skipped but bonus resolution still runs.
*
*   Like update-sports.js's FIX 8, the old `isActive()` freeze-date early-
*   `continue` (Dec 9 for NCAAF, Mar 5 for NCAAB) has been replaced with a
*   `baseFrozen` flag that only gates base/metric/record writes — bowl
*   season and the NCAA tournament both run well past those dates, so
*   bonus resolution must not be skipped just because base is frozen.
*   Auto-lock is NOT added here — out of scope for this change.
*
* FIX (2026-12) — Automated breakdown rows (sport_rounds)
*   Scoreboard.jsx renders a round-by-round breakdown for every league in
*   SPORT_CATEGORIES — NCAAF/NCAAB included, same as the five sports in
*   update-sports.js — but this file only ever wrote the single aggregate
*   `picks.bonus`/`bonus_note`, never a row to `sport_rounds`. An unlocked
*   NCAAF/NCAAB pick therefore always showed the generic "Regular season
*   in progress" placeholder, no matter how far its team had advanced,
*   while any pick with rows the commissioner had typed in by hand before
*   this fix (back when bonus was manual-entry — see note above) just sat
*   there unchanged, which could look "live" purely by coincidence. See
*   buildCollegeRoundRows/syncCollegeRounds below — same shape and the
*   same per-pick bonus lock guardrail as update-sports.js's
*   buildPlayoffRoundRows/syncSportRounds, simplified for a single-
*   elimination bracket (every CFP/NCAA-tournament round is exactly one
*   game, never a best-of-N series).
*/

const { createClient } = require('@supabase/supabase-js');
const { writeScoreEventsAndNotify } = require('../_lib/push');
const { selectPicks, storedIdFor, namesAgree, normalizeName, createBackfiller } = require('../_lib/externalIds');

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://cyojbvijcfbyprrlunyn.supabase.co';
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;

const COLLEGE_LEAGUES = {
 NCAAF: {
  url: 'https://site.api.espn.com/apis/site/v2/sports/football/college-football/rankings',
  activeStart: { month: 8, day: 15 }, freezeDate: { month: 12, day: 9 },
  sport: 'football', league: 'college-football',
 },
 NCAAB: {
  url: 'https://site.api.espn.com/apis/site/v2/sports/basketball/mens-college-basketball/rankings',
  activeStart: { month: 11, day: 1 }, freezeDate: { month: 3, day: 5 },
  sport: 'basketball', league: 'mens-college-basketball',
 },
};

// ═══════════════════════════════════════════════════════════════════════
// BOWL / TOURNAMENT BONUS — matched by ROUND NAME, never by calendar date.
// `keywords` are matched case-insensitively against whatever free text
// ESPN attaches to a postseason game (event name/shortName + any
// `notes[].headline`). Verified live (see file header) against:
//   NCAAF: "College Football Playoff First Round Game" /
//          "College Football Playoff Quarterfinal at the <Bowl>" /
//          "College Football Playoff Semifinal at the <Bowl>" /
//          "College Football Playoff National Championship Presented by <Sponsor>"
//   NCAAB: "NCAA Men's Basketball Championship - <Region> - 1st Round" /
//          "... - 2nd Round" / "... - Sweet 16" / "... - Elite 8" /
//          "... - Final Four" / "... - National Championship"
// ═══════════════════════════════════════════════════════════════════════
const NCAAF_ROUNDS = [
 { label: 'CFP First Round', keywords: ['playoff first round'], loseTier: 2 },
 { label: 'CFP Quarterfinal', keywords: ['playoff quarterfinal'], loseTier: 3 },
 { label: 'CFP Semifinal', keywords: ['playoff semifinal'], loseTier: 5 },
 { label: 'National Championship', keywords: ['national championship'], winTier: 10, loseTier: 7 },
];

const NCAAB_ROUNDS = [
 { label: 'First Four', keywords: ['first four'], loseTier: 0 },
 { label: 'Round of 64', keywords: ['1st round'], loseTier: 0 },
 { label: 'Round of 32', keywords: ['2nd round'], loseTier: 1 },
 { label: 'Sweet 16', keywords: ['sweet 16'], loseTier: 2 },
 { label: 'Elite 8', keywords: ['elite 8'], loseTier: 3 },
 { label: 'Final Four', keywords: ['final four'], loseTier: 5 },
 { label: 'National Championship', keywords: ['national championship'], winTier: 10, loseTier: 7 },
];

// Finds the most-advanced round whose keywords appear in `text`. Checked
// from the championship round backwards — same as update-sports.js.
function classifyRound(text, rounds) {
 var lower = (text || '').toLowerCase();
 for (var i = rounds.length - 1; i >= 0; i--) {
  if (rounds[i].keywords.some(function(k) { return lower.indexOf(k) !== -1; })) return { index: i, round: rounds[i] };
 }
 return null;
}

// Every team in the league (not just AP-ranked ones) — needed to resolve
// an espnTeamId for the per-team schedule lookup below, since an unranked
// team can still win a bowl game. Independent of fetchAPRankings on
// purpose (see file header) — same {id, teamName, displayName,
// abbreviation, location} shape matchTeam() already expects, so it's
// reused as-is against this list.
async function fetchESPNTeams(sport, league) {
 try {
  var url = 'https://site.api.espn.com/apis/site/v2/sports/' + sport + '/' + league + '/teams?limit=1000';
  var res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(15000) });
  if (!res.ok) return null;
  var data = await res.json();
  var teams = data?.sports?.[0]?.leagues?.[0]?.teams || [];
  var out = [];
  for (var t of teams) {
   var team = t.team || {};
   if (!team.id) continue;
   out.push({ id: team.id, teamName: team.name || '', displayName: team.displayName || '', nickname: team.nickname || '', abbreviation: team.abbreviation || '', location: team.location || '' });
  }
  return out.length > 0 ? out : null;
 } catch (err) { console.error(' ' + league + ': team list fetch error — ' + err.message); return null; }
}

// One team's completed postseason games, oldest first. `noteHeadline` is
// kept separate from the broader `text` classification blob — it's the
// clean bowl-game name used for NCAAF's "Other Bowl" label when a game
// doesn't classify as a CFP round. `opponent`/`score`/`opponentScore` feed
// the sport_rounds breakdown row (see buildCollegeRoundRows below) —
// unused by the tier computation itself, so their absence (an unexpected
// ESPN shape) never blocks a bonus tier from resolving. Never throws.
// Pinned to ESPN's `season` = the fantasy season year, never "whatever
// ESPN considers current". League rule (commissioner, 2026-11): the 2026
// fantasy season's NCAAB bonus is the March 2026 tournament (ESPN season
// 2026 = 2025-26) and its NCAAF bonus is the 2026-27 CFP (ESPN season 2026
// = fall 2026); the March 2027 tournament belongs to the 2027 season.
// Unpinned, a 2026 season still active in mid-March 2027 (it runs to
// fy_end, and must still be active for the March 2027 Oscars) would have
// the 2027 tournament overwrite the 2026 tournament bonus — NCAAB has no
// auto-lock to stop it.
// `rounds` is optional and NCAAF-only (NCAAF_ROUNDS) — pass it to also get
// a `firstRoundBye` flag on the returned array (see its own comment
// below). NCAAB has no equivalent scoring gap (every NCAAB_ROUNDS tier a
// team could skip into already pays the same as the round before it), so
// no caller needs to pass NCAAB_ROUNDS here.
async function fetchTeamPostseasonGames(sport, league, teamId, seasonYear, rounds) {
 try {
  var url = 'https://site.api.espn.com/apis/site/v2/sports/' + sport + '/' + league + '/teams/' + teamId + '/schedule?seasontype=3' + (seasonYear ? '&season=' + seasonYear : '');
  var res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(10000) });
  if (!res.ok) return [];
  var data = await res.json();
  var events = data?.events || [];
  var mapped = events.map(function(e) {
   var comp = e?.competitions?.[0];
   var statusObj = comp?.status || e?.status;
   var completed = !!statusObj?.type?.completed;
   var competitor = (comp?.competitors || []).find(function(c) { return String(c?.team?.id ?? c?.id) === String(teamId); });
   var opponentCompetitor = (comp?.competitors || []).find(function(c) { return String(c?.team?.id ?? c?.id) !== String(teamId); });
   var won = !!competitor?.winner;
   var opponent = opponentCompetitor?.team?.displayName || opponentCompetitor?.team?.name || null;
   var score = competitor?.score?.displayValue ?? (competitor?.score?.value != null ? String(competitor.score.value) : null);
   var opponentScore = opponentCompetitor?.score?.displayValue ?? (opponentCompetitor?.score?.value != null ? String(opponentCompetitor.score.value) : null);
   var notes = comp?.notes || [];
   var noteHeadline = notes[0]?.headline || '';
   var textParts = [e?.name, e?.shortName, e?.week?.text].concat(notes.map(function(n) { return n?.headline; })).filter(Boolean);
   var dateMs = e?.date ? new Date(e.date).getTime() : 0;
   return { completed: completed, won: won, opponent: opponent, score: score, opponentScore: opponentScore, text: textParts.join(' | '), noteHeadline: noteHeadline, dateMs: dateMs };
  });
  var completedGames = mapped.filter(function(g) { return g.completed; }).sort(function(a, b) { return a.dateMs - b.dateMs; });
  // Bye detection (see computeNCAAFTier/buildCollegeRoundRows) — a team
  // that skipped the CFP's First Round outright (a top-4 seed's bye)
  // never generates a "CFP First Round" event at all, so `completedGames`
  // alone looks identical whether this team has a bye or simply hasn't
  // played yet: empty either way, until its own first game is completed.
  // The tell is in the FULL schedule, completed or not — look at every
  // event ESPN returned for this team this postseason; if the earliest
  // one by date classifies to a later round than the first, this team
  // skipped straight past it.
  if (rounds && mapped.length > 0) {
   var earliest = mapped.slice().sort(function(a, b) { return a.dateMs - b.dateMs; })[0];
   var classified = classifyRound(earliest.text, rounds);
   if (classified && classified.index > 0) completedGames.firstRoundBye = true;
  }
  return completedGames;
 } catch (err) { console.error('  Team schedule fetch failed for team ' + teamId + ':', err.message); return []; }
}

// Shared furthest-round-reached resolution for both brackets — every round
// but the championship uses the same tier whether the team won or lost
// that specific game (the number represents "survived to this depth");
// only the final round distinguishes a win from a loss. Returns null (no
// change) if the last completed game's round can't be confidently
// classified against the given `rounds` table.
function computeBracketTier(games, rounds) {
 if (!games || games.length === 0) return null;
 var last = games[games.length - 1];
 var classified = classifyRound(last.text, rounds);
 if (!classified) return null;
 var index = classified.index, round = classified.round;
 var isFinalRound = index === rounds.length - 1;
 var tier = (last.won && isFinalRound) ? round.winTier : round.loseTier;
 var label = isFinalRound ? ((last.won ? 'Won ' : 'Lost ') + round.label) : ((last.won ? 'Advanced past ' : 'Lost ') + round.label);
 return { tier: tier, label: label };
}

function computeNCAABTier(games) {
 return computeBracketTier(games, NCAAB_ROUNDS);
}

// NCAAF: the same bracket resolution as NCAAB, plus a fallback for a team
// that missed the CFP bracket entirely — won → 1 point (the "Other Bowl"
// tier), lost → 0 — both confidently resolved, not left as "no signal".
// This fires only when BOTH hold: the note headline has no "College
// Football Playoff" prefix (rules out a real CFP game whose round wording
// these keywords don't recognize — every CFP quarterfinal/semifinal is
// itself hosted AT a bowl venue, e.g. "College Football Playoff
// Quarterfinal at the Rose Bowl Presented by Prudential", so checking for
// "Bowl" alone would wrongly let an unrecognized CFP round through just
// because its venue name contains the word) AND the headline contains
// "Bowl" (rules out an FCS playoff game via a custom/manual pick resolving
// to an FCS program — fetchESPNTeams isn't division-filtered — whose note,
// e.g. "FCS Championship - Quarterfinals", has neither signal). Getting
// both of these right took three rounds of Codex review on this PR: first
// using "not matched to any round" alone (too broad — guessed Other Bowl
// for any unrecognized CFP round), then "no CFP prefix" alone (missed the
// FCS case), then "contains Bowl" alone (missed the CFP-venue-name case
// this fixes). Only the combination of both is a positive, non-guessing
// identification of an actual non-playoff bowl game.
function computeNCAAFTier(games) {
 var bracketResult = computeBracketTier(games, NCAAF_ROUNDS);
 if (bracketResult) return bracketResult;
 if (!games || games.length === 0) {
  // A top-4 CFP seed's bye skips the First Round outright — there's no
  // completed game yet to resolve a tier from, but the bye itself
  // already earned that round's own credit by seeding merit, so this
  // shouldn't sit at "no signal" (null) the way a team that genuinely
  // hasn't played anything yet correctly does. `firstRoundBye` (set by
  // fetchTeamPostseasonGames from the team's full schedule, completed or
  // not) is the only way to tell the two apart — the completed-only
  // `games` list looks identical either way until the bye team's own
  // first game is played. Superseded automatically once it is: that game
  // becomes `last` above and resolves its own, necessarily-higher tier
  // through computeBracketTier.
  if (games && games.firstRoundBye) return { tier: NCAAF_ROUNDS[0].loseTier, label: 'Bye Week' };
  return null;
 }
 var last = games[games.length - 1];
 var headline = (last.noteHeadline || '').toLowerCase();
 if (headline.indexOf('college football playoff') !== -1) return null;
 if (headline.indexOf('bowl') === -1) return null;
 var bowlName = last.noteHeadline;
 return last.won ? { tier: 1, label: 'Won ' + bowlName } : { tier: 0, label: 'Lost ' + bowlName };
}

// FIX (2026-12) — Automated breakdown rows (sport_rounds)
//   The frontend's expanded Scoreboard row already renders a round-by-round
//   breakdown for every league in SPORT_CATEGORIES (NFL/MLB/NBA/NHL/MLS
//   *and* NCAAF/NCAAB — categories.js makes no distinction), reading rows
//   from the `sport_rounds` table. update-sports.js writes those rows for
//   its five leagues (buildPlayoffRoundRows/syncSportRounds), but this file
//   only ever wrote the single aggregate `picks.bonus`/`bonus_note` — never
//   a row. So an unlocked NCAAF/NCAAB pick fell through Scoreboard.jsx's
//   `d.rounds.length > 0` check and showed the generic "Regular season in
//   progress" placeholder no matter how far the team had actually advanced,
//   while a pick with manually-entered (commissioner, pre-automation) rows
//   looked like it was "keeping up" purely because nothing was overwriting
//   those old rows — not because anything was keeping them current.
//   buildCollegeRoundRows below is the same shape update-sports.js's
//   buildPlayoffRoundRows produces, simplified for a single-elimination
//   bracket: every CFP/NCAA-tournament round here is exactly one game, never
//   a best-of-N series, so there's no winsToAdvance/roundClearedStatus tally
//   to resolve — a completed game's own win/loss result IS the round's
//   result. `pts` always lives on the LAST completed game — the same one
//   computeNCAAFTier/computeNCAABTier (bonusResult) resolved its tier from —
//   never an earlier, already-cleared round; an earlier round showing "Won"
//   is informational only (0 pts), matching update-sports.js's own
//   reasoning. For NCAAF, a last game that doesn't classify against
//   NCAAF_ROUNDS at all is the "Other Bowl" case computeNCAAFTier itself
//   already resolved — shown as its own row using bonusResult's own label
//   rather than silently dropped.
// Unlike update-sports.js's best-of-N series (where a "1-0"/"2-0" win
// tally is the only thing that makes sense across multiple games), every
// college round here is exactly one game — so the real final score is
// both available (ESPN's schedule endpoint carries each competitor's own
// `score`) and far more informative than a tally that's always "1-0" or
// "0-1" anyway. Falls back to the win/loss tally only if ESPN didn't
// return a score for either side (defensive — never seen live, but never
// worth guessing a number).
function collegeGameSeries(g) {
 if (g.score != null && g.opponentScore != null) return g.score + '-' + g.opponentScore;
 return g.won ? '1-0' : '0-1';
}

function buildCollegeRoundRows(games, rounds, bonusResult, isNCAAF) {
 if (!bonusResult) return [];
 var rows = [];
 // Surface the bye itself as its own row — see computeNCAAFTier's own
 // comment on `firstRoundBye`. Without this, a bye team's breakdown sat
 // empty (no row at all) while a team that actually played — and maybe
 // lost — an actual First Round game already had its own line and
 // points; the bye team looked stalled even though reaching the
 // tournament as a top-4 seed is no worse. `pts` only lands here while
 // it's still the only credit this pick has (no completed game yet) —
 // once the bye team's own first game completes, that row's result and
 // points take over and this one goes to 0, informational only, same
 // convention as every other already-cleared round below.
 if (isNCAAF && games && games.firstRoundBye) {
  rows.push({
   round_name: rounds[0].label,
   opponent: null,
   result: 'Bye',
   series: '\u2014',
   pts: games.length === 0 ? bonusResult.tier : 0,
   note: 'Bye Week',
  });
 }
 if (!games || games.length === 0) return rows;
 for (var i = 0; i < games.length; i++) {
  var g = games[i];
  var isLast = i === games.length - 1;
  var classified = classifyRound(g.text, rounds);
  if (classified) {
   var isFinalBracketRound = classified.index === rounds.length - 1;
   rows.push({
    round_name: classified.round.label,
    opponent: g.opponent ? (g.won ? 'd. ' : 'vs ') + g.opponent : null,
    result: g.won ? 'Won' : 'Lost',
    series: collegeGameSeries(g),
    pts: isLast ? bonusResult.tier : 0,
    note: g.won && isFinalBracketRound ? ('Won ' + classified.round.label + '!') : null,
   });
  } else if (isNCAAF && isLast) {
   rows.push({
    round_name: 'Bowl Game',
    opponent: g.opponent ? (g.won ? 'd. ' : 'vs ') + g.opponent : null,
    result: g.won ? 'Won' : 'Lost',
    series: collegeGameSeries(g),
    pts: bonusResult.tier,
    note: bonusResult.label,
   });
  }
 }
 return rows;
}

// Settings' "—" placeholder and a blank/null value are the same thing for
// comparison purposes (same reasoning as blankDashSport in
// update-sports.js) — otherwise a Settings save and the next cron run
// would keep flipping a field between them.
function blankDashCollege(v) { return v === null || v === undefined || v === '' || v === '\u2014' ? null : v; }

// `sport_rounds` has no unique key, so two overlapping runs (the scheduled
// cron and a visitor's manual Refresh) can both see a missing row and both
// insert it — same race update-sports.js's own dedupeInsertedSportRows
// handles for its five leagues. After inserting, keep only the lowest-id
// copy per round name; both racing runs make the same choice, so they
// converge.
async function dedupeInsertedCollegeRounds(supabase, league, pickId, roundNames) {
 var { data: rows, error } = await supabase.from('sport_rounds').select('id, round_name').eq('pick_id', pickId).in('round_name', roundNames);
 if (error || !rows) return;
 var keep = {}, extra = [];
 rows.slice().sort(function(a, b) { return a.id < b.id ? -1 : 1; }).forEach(function(r) {
  if (keep[r.round_name]) extra.push(r.id); else keep[r.round_name] = r.id;
 });
 if (extra.length === 0) return;
 var { error: delErr } = await supabase.from('sport_rounds').delete().in('id', extra);
 if (delErr) console.error(' ' + league + ': duplicate round row cleanup failed for pick ' + pickId + ':', delErr.message);
 else console.log(' ' + league + ': removed ' + extra.length + ' duplicate round row(s) from a concurrent run');
}

// Display-only, same guardrail as update-sports.js's syncSportRounds: a
// failure here is logged and must never stop the base/bonus scoring above.
async function syncCollegeRounds(supabase, league, picks, rowsByPickId, locks, memberNameById) {
 try { await syncCollegeRoundsInner(supabase, league, picks, rowsByPickId, locks, memberNameById); }
 catch (err) { console.error(' ' + league + ': breakdown row sync failed:', err.message); }
}

async function syncCollegeRoundsInner(supabase, league, picks, rowsByPickId, locks, memberNameById) {
 var picksWithRows = picks.filter(function(p) { return rowsByPickId[p.id] && rowsByPickId[p.id].length > 0; });
 if (picksWithRows.length === 0) return;
 var pickIds = picksWithRows.map(function(p) { return p.id; });
 var { data: existing, error: exErr } = await supabase.from('sport_rounds')
  .select('id, pick_id, round_name, round_order, opponent, result, series, pts, note').in('pick_id', pickIds);
 if (exErr) { console.error(' ' + league + ': sport_rounds read failed, skipping breakdown sync:', exErr.message); return; }
 var byPick = {};
 (existing || []).forEach(function(row) { (byPick[row.pick_id] = byPick[row.pick_id] || []).push(row); });

 var inserted = 0, changed = 0;
 for (var pick of picksWithRows) {
  var ownerName = memberNameById[pick.member_id] || pick.member_id;
  // Same guardrail as update-sports.js: the commissioner owns this pick's
  // bonus, breakdown included, once they've locked it.
  if (isFieldLocked(locks, league, ownerName, 'bonus')) continue;
  var rows = (byPick[pick.id] || []).slice().sort(function(a, b) { return (Number(a.round_order) || 0) - (Number(b.round_order) || 0); });
  var claimed = {};
  var insertedNames = [];
  var wanted = rowsByPickId[pick.id];
  for (var w = 0; w < wanted.length; w++) {
   var want = wanted[w];
   // Bracket position (1-based index within `wanted`, already in
   // chronological/bracket order — see buildCollegeRoundRows) — not an
   // append-after-existing-max counter. A pre-existing row set (manual
   // entry predating this fix, or a round whose name didn't match on an
   // earlier run) can hold only a LATER round; appending an earlier
   // round after it would sort the breakdown out of bracket order
   // forever, since nothing here ever revisits an already-matched row's
   // order. Recomputed every run for every row, matched or new — only an
   // unlocked pick's rows ever reach this loop, and round_order has no
   // meaning beyond sort order.
   var desiredOrder = w + 1;
   var idx = rows.findIndex(function(r, i) { return !claimed[i] && r.round_name === want.round_name; });
   if (idx >= 0) {
    claimed[idx] = true;
    var row = rows[idx];
    if (locks[league + '|' + ownerName + '|row' + idx]) continue;
    // Field-level locks (`<League>|<owner>|d<idx>|<field>`), same
    // convention Settings/Scoreboard already use for sport_rounds.
    var patch = {};
    ['opponent', 'result', 'series', 'note'].forEach(function(f) {
     if (locks[league + '|' + ownerName + '|d' + idx + '|' + f]) return;
     if (blankDashCollege(row[f]) !== blankDashCollege(want[f])) patch[f] = want[f];
    });
    if (!locks[league + '|' + ownerName + '|d' + idx + '|pts'] && Number(row.pts) !== Number(want.pts)) patch.pts = want.pts;
    if (Number(row.round_order) !== desiredOrder) patch.round_order = desiredOrder;
    if (Object.keys(patch).length === 0) continue;
    var { error: upErr } = await supabase.from('sport_rounds').update(patch).eq('id', row.id);
    if (upErr) console.error(' ' + league + ': sport_rounds update failed for ' + ownerName + ' / ' + want.round_name + ':', upErr.message);
    else changed++;
   } else {
    var { error: insErr } = await supabase.from('sport_rounds').insert({ pick_id: pick.id, round_order: desiredOrder, ...want });
    if (insErr) console.error(' ' + league + ': sport_rounds insert failed for ' + ownerName + ' / ' + want.round_name + ':', insErr.message);
    else { inserted++; insertedNames.push(want.round_name); }
   }
  }
  if (insertedNames.length > 0) await dedupeInsertedCollegeRounds(supabase, league, pick.id, insertedNames);
 }
 if (inserted > 0 || changed > 0) console.log(' ' + league + ': breakdown rows — ' + inserted + ' added, ' + changed + ' updated');
}

// Pick name → ESPN's own naming. ESPN calls Connecticut "UConn" in every
// field (location, nickname, abbreviation "CONN"), so the dropdown's
// "Connecticut" never matched anything and scored as Unranked even while
// UConn sat at #3 in the AP poll. update-projections.js already carried
// this same alias for its Kalshi/Polymarket lookups.
const NAME_ALIASES = { 'Connecticut': 'UConn', 'Ole Miss': 'Mississippi', 'SMU': 'SMU Mustangs', 'LSU': 'LSU Tigers', 'UCLA': 'UCLA Bruins', 'USC': 'USC Trojans', 'BYU': 'BYU Cougars', 'TCU': 'TCU Horned Frogs' };

/**
* Assigns base points with split/average tiebreaker logic.
* Input array must already be sorted descending by apPoints before calling.
*/
function assignBasePointsWithTiebreaker(matched, totalMembers) {
 var n = matched.length;
 var i = 0;
 while (i < n) {
  var j = i;
  while (j < n && matched[j].apPoints === matched[i].apPoints) j++;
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

function isFieldLocked(locks, category, ownerName, field) {
 if (!locks) return false;
 return !!locks[category + '|' + ownerName + '|' + field];
}

function isActive(config) {
 var now = new Date(), month = now.getMonth() + 1, day = now.getDate(), today = month * 100 + day;
 var start = config.activeStart.month * 100 + config.activeStart.day, freeze = config.freezeDate.month * 100 + config.freezeDate.day;
 return start <= freeze ? (today >= start && today <= freeze) : (today >= start || today <= freeze);
}

async function fetchAPRankings(league, config) {
 try {
  var res = await fetch(config.url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!res.ok) { console.log(' ' + league + ': ESPN returned ' + res.status); return null; }
  var data = await res.json();
  var rankings = data?.rankings || [];
  var apPoll = rankings.find(r => r.name === 'AP Top 25' || r.shortName === 'AP Top 25' || r.type === 'ap' || (r.name || '').toLowerCase().includes('ap'));
  if (!apPoll) { if (rankings.length > 0 && rankings[0].ranks) return parseRanks(rankings[0].ranks); return null; }
  return parseRanks(apPoll.ranks || []);
 } catch (err) { console.error(' ' + league + ': Fetch error — ' + err.message); return null; }
}

// ESPN's rankings feed carries NO displayName on its team objects (only
// location / name / nickname / abbreviation — e.g. UConn is
// {location:"UConn", name:"Huskies", nickname:"UConn", abbreviation:"CONN"}),
// so the old `displayName || name` fallback silently turned every ranked
// team's displayName into just its mascot. Rebuild the full
// "Location Mascot" form here so it matches fetchESPNTeams()'s shape and
// a pick stored as a full ESPN displayName (which is exactly what
// api/draft-lookup.js submits for a confirmed autocomplete suggestion,
// e.g. "UConn Huskies") still resolves.
function parseRanks(ranks) {
 return ranks.filter(e => e?.team).map(e => {
  var location = e.team.location || e.team.nickname || '', name = e.team.name || e.team.shortDisplayName || '';
  return {
   id: e.team.id ? String(e.team.id) : '',
   rank: e.current || e.rank || 0, teamName: name,
   displayName: e.team.displayName || (location + ' ' + name).trim(), location: location,
   nickname: e.team.nickname || '', abbreviation: e.team.abbreviation || '', apPoints: e.points || 0,
  };
 });
}

// Exact matches on every name field for every term first, THEN a
// mascot-substring fallback. Order matters because the rankings list holds
// only ~25 teams: a substring check against the full displayName would let
// an unranked "Texas" or "Michigan" pick grab "Texas Tech Red Raiders" /
// "Michigan State Spartans", and running it before trying the alias'
// sibling term let "Ole Miss" → "Mississippi" grab "Mississippi State".
function matchTeam(pickName, espnTeams) {
 var pick = pickName.trim(), alias = NAME_ALIASES[pick], terms = alias ? [alias, pick] : [pick];
 var eq = function (a, b) { return (a || '').toLowerCase() === b; };
 for (var term of terms) {
  var lower = term.toLowerCase();
  var exact = espnTeams.find(t => eq(t.location, lower) || eq(t.displayName, lower) || eq(t.nickname, lower) || eq(t.abbreviation, lower));
  if (exact) return exact;
 }
 for (var term2 of terms) {
  var lower2 = term2.toLowerCase();
  var mascot = espnTeams.find(t => (t.teamName || '').toLowerCase().includes(lower2)); if (mascot) return mascot;
 }
 return null;
}

// A team found by a pick's stored espn_team id (roadmap 6b), checked
// against the pick name because the id is member-supplied and survives a
// pick rename in Settings. Looks in the league's full team list when it
// loaded, else in the AP list (where a missing id can't be told apart
// from "unranked", so that case falls back to name matching too).
// Returns the team or null; null means "match by name as before".
function resolveCollegeTeamById(pick, fullTeams, rankedTeams, league) {
 var storedId = storedIdFor(pick, 'espn_team');
 if (!storedId) return null;
 var list = fullTeams || rankedTeams || [];
 var team = list.find(function (t) { return String(t.id) === storedId; });
 // Equal names, or name matching against the whole list lands on this same
 // team; matching against [team] alone would let a mascot substring pass.
 if (team && (namesAgree(pick.pick, [team.displayName, team.location, team.nickname]) || matchTeam(pick.pick, list) === team)) return team;
 console.warn(' ' + league + ': stored espn_team ' + storedId + ' for "' + pick.pick + '" ' +
  (team ? 'is "' + team.displayName + '", which doesn\'t match the pick' : (fullTeams ? 'is not in this league\'s team list' : 'could not be checked (team list unavailable)')) +
  ' — matching by name instead');
 return null;
}

// True when a name match against the full team list is safe to record as
// the pick's id: the pick (or its alias) equals the team's full name or
// school name exactly, and no other team shares that name.
function isExactCollegeMatch(pickName, team, teams) {
 if (!team) return false;
 var pick = pickName.trim(), terms = NAME_ALIASES[pick] ? [NAME_ALIASES[pick], pick] : [pick];
 return terms.some(function (term) {
  var n = normalizeName(term);
  var field = ['displayName', 'location'].find(function (f) { return normalizeName(team[f]) === n; });
  if (!field) return false;
  return teams.filter(function (t) { return normalizeName(t[field]) === n; }).length === 1;
 });
}

module.exports = async function handler(req, res) {
 var authHeader = req.headers['authorization'], cronSecret = process.env.CRON_SECRET;
 if (!cronSecret || authHeader !== 'Bearer ' + cronSecret) return res.status(401).json({ error: 'Unauthorized' });
 if (!SUPABASE_SERVICE_KEY) return res.status(500).json({ error: 'Missing SUPABASE_SERVICE_KEY env var' });

 var supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);
 console.log(' Fantasy Life — Updating College AP Rankings...\n');

 var { data: season } = await supabase.from('seasons').select('year, locks').eq('status', 'active').single();
 if (!season) return res.status(200).json({ message: 'No active season found, skipping' });

 var seasonYear = season.year, locks = season.locks || {};

 var { data: members } = await supabase.from('members').select('id, name');
 var memberNameById = {};
 (members || []).forEach(function(m) { memberNameById[m.id] = m.name; });

 var results = {};
 // Collected across both leagues, then batch-written once at the end via
 // writeScoreEventsAndNotify (api/_lib/push.js) — same pattern
 // update-sports.js established first. A failure writing these must
 // never block or roll back the picks.update() calls above; the
 // activity feed is a nice-to-have view on top of real scoring, not
 // part of it.
 var scoreEvents = [];

 for (var [league, config] of Object.entries(COLLEGE_LEAGUES)) {
  console.log('Processing ' + league + '...');

  // Base scoring can be frozen for the season (offseason / past the
  // freeze date) while the bowl/tournament bracket that bonus depends on
  // is still live weeks later — so a frozen base no longer skips the
  // league entirely; it only skips the base/metric/record writes below.
  // Bonus resolution always runs. See file header.
  var baseFrozen = !isActive(config);
  if (baseFrozen) {
   var freezeStr = config.freezeDate.month + '/' + config.freezeDate.day;
   console.log(' ' + league + ': Past ' + freezeStr + ' — base frozen, bonus still evaluated');
  }

  var pickRead = await selectPicks(supabase, 'id, member_id, pick, base, bonus', function (q) { return q.eq('season_year', seasonYear).eq('category', league); });
  var picks = pickRead.data, pickErr = pickRead.error;
  if (pickErr || !picks || picks.length === 0) { results[league] = { status: 'skipped', reason: 'no picks' }; continue; }

  // Independent of bonus resolution below — the AP poll can have no data
  // yet (preseason) without that blocking bowl/tournament bonus.
  var espnTeams = await fetchAPRankings(league, config);
  // Every team in the league: resolves stored ids and the bonus lookups.
  var fullTeams = await fetchESPNTeams(config.sport, config.league);

  // Stored external ids (roadmap 6b). A pick resolved by id finds its AP
  // entry by id (absent = unranked); every other pick matches by name
  // exactly as before. An exact, unambiguous name match against the full
  // team list records its id for later runs (only when the pick has none).
  var teamById = {};
  var backfiller = createBackfiller(supabase, { enabled: pickRead.hasExternalColumns, job: 'update-college' });
  for (var p0 of picks) {
   var idTeam = resolveCollegeTeamById(p0, fullTeams, espnTeams, league);
   if (idTeam) { teamById[p0.id] = idTeam; continue; }
   if (fullTeams && !storedIdFor(p0, 'espn_team')) {
    var nameTeam = matchTeam(p0.pick, fullTeams);
    if (nameTeam && nameTeam.id && isExactCollegeMatch(p0.pick, nameTeam, fullTeams)) await backfiller.backfill(p0, nameTeam.id, 'espn_team');
   }
  }

  var matched;
  if (espnTeams) {
   console.log(' ' + league + ': Found ' + espnTeams.length + ' ranked teams');
   matched = [];
   for (var pick of picks) {
    var byId = teamById[pick.id];
    var espnTeam = byId
     ? (espnTeams.find(function (t) { return t.id && String(t.id) === String(byId.id); }) || null)
     : matchTeam(pick.pick, espnTeams);
    matched.push({ ...pick, espnTeam: espnTeam ? espnTeam.displayName : null, apRank: espnTeam ? espnTeam.rank : 'Unranked', apPoints: espnTeam ? espnTeam.apPoints : 0 });
   }
   matched.sort(function(a, b) { return b.apPoints - a.apPoints; });
   matched = assignBasePointsWithTiebreaker(matched, picks.length);
  } else {
   console.log(' ' + league + ': No AP data — base unchanged, bonus still evaluated');
   matched = picks.map(function(p) { return { ...p, espnTeam: null, apRank: 'Unranked', apPoints: 0, newBase: p.base, rank: 0 }; });
  }

  // ── Bowl/tournament bonus resolution (see NCAAF_ROUNDS/NCAAB_ROUNDS above) ──
  // Gated per pick by that team's own postseason schedule actually having a
  // completed game — not by a day-scoped scoreboard slate (see file header
  // for why; Codex review finding on this PR). The extra per-team calls run
  // every day, not just in-season — each resolves to an empty game list in
  // well under a second during the offseason, same cost class as the base
  // AP-rankings fetch already does unconditionally above.
  var bonusByPickId = {};
  // Breakdown rows (sport_rounds) built alongside the aggregate tier —
  // see buildCollegeRoundRows above. Keyed the same as bonusByPickId so
  // both read off the exact same per-team `games` fetch, never a second
  // independent ESPN call.
  var roundRowsByPickId = {};
  // Picks not in the league's full team list at all (and not resolved by
  // a stored id): a name problem, since an unranked team is still in this
  // list. Only known when the list loaded (fetched above).
  var unmatchedPicks = [];
  if (fullTeams) {
   var rounds = league === 'NCAAF' ? NCAAF_ROUNDS : NCAAB_ROUNDS;
   for (var m of matched) {
    var teamMatch = teamById[m.id] || matchTeam(m.pick, fullTeams);
    if (!teamMatch) { unmatchedPicks.push({ member: m.member_id, pick: m.pick }); console.warn(' ' + league + ': could not match "' + m.pick + '" to any team'); }
    if (!teamMatch || !teamMatch.id) continue;
    var games = await fetchTeamPostseasonGames(config.sport, config.league, teamMatch.id, seasonYear, league === 'NCAAF' ? rounds : undefined);
    var result = league === 'NCAAF' ? computeNCAAFTier(games) : computeNCAABTier(games);
    if (result) bonusByPickId[m.id] = result;
    var rows = buildCollegeRoundRows(games, rounds, result, league === 'NCAAF');
    if (rows.length > 0) roundRowsByPickId[m.id] = rows;
   }
   if (Object.keys(bonusByPickId).length === 0) console.log(' ' + league + ': No bonus changes resolved this run');
   // Runs regardless of whether bonusByPickId gained anything new this run
   // — a pick whose tier was already correct from a prior run can still be
   // missing its rows (e.g. the first run after this fix ships), and this
   // diffs against what's already stored either way. Never gates on
   // `espnTeams`/base data — same reasoning as the bonus tier resolution
   // above: this is independent of base scoring.
   await syncCollegeRounds(supabase, league, picks, roundRowsByPickId, locks, memberNameById);
  } else {
   console.log(' ' + league + ': Could not fetch team list — bonus unchanged');
  }

  var updated = 0, rankings = [];

  for (var m of matched) {
   var ownerName = memberNameById[m.member_id] || m.member_id;
   var baseLocked = isFieldLocked(locks, league, ownerName, 'base');
   var metricLocked = isFieldLocked(locks, league, ownerName, 'metric');
   var recordLocked = isFieldLocked(locks, league, ownerName, 'record');
   var bonusLocked = isFieldLocked(locks, league, ownerName, 'bonus');

   var bonusResult = bonusByPickId[m.id];
   var bonusWritable = !!bonusResult && !bonusLocked;
   var baseWritable = !baseFrozen && !!espnTeams && !baseLocked;
   var rankingsWritable = !baseFrozen && !!espnTeams;

   var updateObj = { updated_at: new Date().toISOString() };
   if (baseWritable) updateObj.base = m.newBase;
   if (rankingsWritable && !metricLocked) updateObj.metric = m.apPoints;
   if (rankingsWritable && !recordLocked) updateObj.record = m.apPoints > 0 ? m.apPoints + ' AP pts (' + m.apRank + ')' : 'Unranked';
   if (bonusWritable) { updateObj.bonus = bonusResult.tier; updateObj.bonus_note = bonusResult.label; }

   var skipped = [];
   if (rankingsWritable && baseLocked) skipped.push('base');
   if (rankingsWritable && metricLocked) skipped.push('metric');
   if (rankingsWritable && recordLocked) skipped.push('record');
   if (bonusResult && bonusLocked) skipped.push('bonus');
   if (skipped.length > 0) console.log(' ' + ownerName + ': skipped locked/frozen fields: ' + skipped.join(', '));

   // Optimistic concurrency on whichever of base/bonus this cycle writes
   // — same fix, same reasoning as update-sports.js's identical comment:
   // without conditioning on the pre-update value just read (m.base/
   // m.bonus), two near-simultaneous invocations of this cron (the
   // scheduled run and a visitor's manual Refresh via
   // api/refresh-all.js, or a retried Vercel cron trigger) both push
   // their own score_events row for the same real change. Whichever
   // commits first moves base/bonus away from what this one read, so a
   // second invocation's conditional UPDATE matches zero rows.
   var updateQuery = supabase.from('picks').update(updateObj).eq('id', m.id);
   if (baseWritable) updateQuery = updateQuery.eq('base', m.base);
   if (bonusWritable) updateQuery = updateQuery.eq('bonus', m.bonus);
   var { data: updatedRows, error: updateErr } = await updateQuery.select('id');
   if (updateErr) { console.error(' Failed to update ' + m.member_id + ':', updateErr.message); continue; }
   if (!updatedRows || updatedRows.length === 0) {
    console.log(' ' + m.member_id + ': base/bonus changed under us (a concurrent run already applied this) — skipping duplicate score event');
    continue;
   }

   updated++;

   // Diff against the pre-update row (m.base, m.bonus) to log what
   // actually moved — same pattern as update-sports.js, now accounting
   // for a bonus change same as base.
   var newBaseVal = baseWritable ? (Number(m.newBase) || 0) : (Number(m.base) || 0);
   var newBonusVal = bonusWritable ? bonusResult.tier : (Number(m.bonus) || 0);
   var oldTotal = (Number(m.base) || 0) + (Number(m.bonus) || 0);
   var newTotal = newBaseVal + newBonusVal;
   var delta = Math.round((newTotal - oldTotal) * 10) / 10;
   if (delta !== 0) {
    var causeParts = [];
    if (baseWritable) causeParts.push((m.espnTeam || 'Unranked') + (m.apPoints > 0 ? ' (#' + m.apRank + ' AP, ' + m.apPoints + ' pts)' : ''));
    if (bonusWritable) causeParts.push(bonusResult.label);
    scoreEvents.push({
     season_year: seasonYear,
     member_id: m.member_id,
     category: league,
     delta: delta,
     cause: causeParts.join(' — ') || (m.espnTeam || 'Unranked'),
     source: 'update-college',
    });
   }

   rankings.push({
    rank: m.rank, member: m.member_id, pick: m.pick, espnMatch: m.espnTeam || 'Unranked', apRank: m.apRank, apPoints: m.apPoints,
    base: newBaseVal, bonus: newBonusVal, total: newBaseVal + newBonusVal,
    ...(bonusResult && { bonusDetected: bonusResult.label }),
    ...(skipped.length > 0 && { lockedFields: skipped }),
   });
  }

  console.log(' ' + league + ': Updated ' + updated + '/' + matched.length + ' picks');
  // unmatched/noneMatched feed Settings → Health and the cron_runs alerts
  // (api/_lib/cronRuns.js); every pick missing at once means the team list
  // came back wrong, not that every name is misspelled.
  results[league] = { status: baseFrozen ? 'bonus_only' : 'updated', updated: updated, total: picks.length, rankings: rankings,
   unmatched: unmatchedPicks, noneMatched: !!fullTeams && unmatchedPicks.length > 0 && unmatchedPicks.length === picks.length };
 }

 await writeScoreEventsAndNotify(supabase, scoreEvents, memberNameById);

 console.log('\n Done!');
 return res.status(200).json({ message: 'College AP rankings update complete', season: seasonYear, timestamp: new Date().toISOString(), results: results });
};

// Attached to the handler export so api/draft-lookup.js can require() this
// file's own fetchESPNTeams()/COLLEGE_LEAGUES — same reasoning as
// update-sports.js's equivalent export: one live-fetch source of truth for
// both scoring and the draft-time NCAAF/NCAAB "did you mean" lookup,
// instead of a second copy of the ESPN URL/parsing that could drift. This
// file's own matchTeam() is not used by draft-lookup.js for the same
// reason noted there (it is exported further down only for tests).
module.exports.fetchESPNTeams = fetchESPNTeams;
module.exports.COLLEGE_LEAGUES = COLLEGE_LEAGUES;

// Pure scoring helpers, attached for the Jest tests in src/cron/ (no
// network). The default export above stays the cron handler.
module.exports.matchTeam = matchTeam;
module.exports.resolveCollegeTeamById = resolveCollegeTeamById;
module.exports.isExactCollegeMatch = isExactCollegeMatch;
module.exports.NAME_ALIASES = NAME_ALIASES;
module.exports.parseRanks = parseRanks;
module.exports.assignBasePointsWithTiebreaker = assignBasePointsWithTiebreaker;
module.exports.NCAAF_ROUNDS = NCAAF_ROUNDS;
module.exports.NCAAB_ROUNDS = NCAAB_ROUNDS;
module.exports.classifyRound = classifyRound;
module.exports.computeNCAABTier = computeNCAABTier;
module.exports.computeNCAAFTier = computeNCAAFTier;
module.exports.fetchTeamPostseasonGames = fetchTeamPostseasonGames;
module.exports.buildCollegeRoundRows = buildCollegeRoundRows;

// Run log + Health panel + failure alerts (api/_lib/cronRuns.js). Keep last:
// it wraps the export and keeps every helper attached to it above.
module.exports = require('../_lib/cronRuns').withRunLog('update-college', module.exports);
