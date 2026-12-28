/**
 * Fantasy Life — Daily Sports Standings Updater
 *
 * Updates base points for NFL, NBA, NHL, MLB, MLS from ESPN standings.
 * Bonus points are NEVER touched (locked from previous season playoffs).
 * Respects commissioner locks from the seasons.locks column.
 *
 * FIXES vs original:
 * FIX 1 — Strip abbreviation prefix before matching
 *      All 2026 picks are stored as e.g. "LAL Lakers", "BOS Celtics",
 *      "TB Lightning", "KC Chiefs" etc. The original matchTeam()
 *      searched for the full string "LAL Lakers" in ESPN data which
 *      returns "Los Angeles Lakers" — so ALL 48 NBA/NHL/NFL/MLB picks
 *      would have failed to match and never updated.
 *      Fix: strip leading 2-4 char uppercase prefix before matching.
 *
 * FIX 2 — Added NYCFC and SD FC to NAME_ALIASES
 *      These two MLS picks fail contains/exact/abbr checks without aliases.
 *
 * FIX 3 — Tie averaging for base points
 *      Original used simple array index rank: totalMembers - i
 *      If two picks tie in metric, the first-sorted one unfairly gets
 *      more points. Fix: average the tied positions (e.g. 3-way tie
 *      for 2nd–4th = (11+10+9)/3 = 10.0 each out of 12 players).
 *
 * FIX 4 — NBA/NHL activeMonths updated for 2026 Fantasy Year
 *      Base scoring for NBA/NHL uses the 2026-27 season, NOT the current
 *      2025-26 season (which is bonus points only via playoffs).
 *      Mar–Sep excluded to prevent current season from overwriting base scores.
 *      Resumes Oct 2026 when the 2026-27 seasons begin.
 *
 * FIX 5 — MLS ESPN stat lookup now checks lowercase 'pts' abbreviation
 *      ESPN soccer API returns abbreviation as 'pts' (lowercase), not
 *      'PTS' or 'Pts', causing metric to silently return 0 for every
 *      MLS team — all base points end up wrong/equal as a result.
 *
 * FIX 6 — MLS record now shows "W-D-L · X pts" instead of just "X pts"
 *      Pulls wins, draws, losses from ESPN stats array when available.
 *
 * FIX 7 — Added missing MLS team name aliases for 2026 picks
 *      "Seattle Sounders" → "Sounders FC"
 *      "Cincinnati"       → "FC Cincinnati"  (stored without "FC" prefix)
 *      "NY Red Bulls"     → "New York Red Bulls"
 *      "St. Louis City"   → "St. Louis City SC"
 *      "Chicago Fire"     → "Chicago Fire FC"
 *      "Orlando City"     → "Orlando City SC"
 *
 * FIX 8 (2026-11) — Automated playoff-bracket bonus
 *      Bonus used to be commissioner-only manual entry (Settings → Scores
 *      & Bonus). Now resolved from ESPN's own postseason schedule data for
 *      each picked team, same vendor already trusted for base scoring.
 *      Deliberately NOT date-driven: a team's furthest round is read from
 *      the round NAME ESPN attaches to each game (PLAYOFF_ROUNDS keyword
 *      match below), and the gate for "is there a bracket to check yet" is
 *      "does ESPN return any seasontype=3 games right now" — not a
 *      hardcoded month/day window — so this doesn't need a yearly edit
 *      when a league's postseason start date moves. See
 *      docs/bonus-automation.md for the full design + per-sport
 *      confidence notes (NBA/NHL round-label and MLS postseason-via-
 *      seasontype are the two least-verified parts — watch their first
 *      live run's logs).
 *      Runs independent of the activeMonths base-score freeze: NBA/NHL's
 *      Mar–Sep freeze (FIX 4) exists for BASE scoring, but that's exactly
 *      when last season's playoffs are live and bonus-relevant, so bonus
 *      resolution must not be skipped just because base is frozen.
 *      Never overwrites a locked `bonus` field, and never writes a guess —
 *      if a team's round can't be confidently classified from the text
 *      ESPN returns, the existing bonus value (including a manual
 *      commissioner entry) is left untouched.
 */

const { createClient } = require('@supabase/supabase-js');
const { writeScoreEventsAndNotify } = require('../_lib/push');
const { resolveOscarNight, fetchWikipediaWikitext } = require('../_lib/fantasyYear');
const { mlsSeason } = require('../_lib/mlsSeason');
const { selectPicks, storedIdFor, namesAgree, createBackfiller } = require('../_lib/externalIds');

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://cyojbvijcfbyprrlunyn.supabase.co';
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;

const ESPN_LEAGUES = {
  NFL: {
    url: 'https://site.api.espn.com/apis/v2/sports/football/nfl/standings',
    metricType: 'winpct',
    activeMonths: [9, 10, 11, 12, 1],
    sport: 'football', league: 'nfl',
  },
  NBA: {
    url: 'https://site.api.espn.com/apis/v2/sports/basketball/nba/standings',
    metricType: 'winpct',
    // Base scoring uses the 2026-27 season (starts Oct 2026).
    // Mar–Sep excluded: 2025-26 season is bonus points only + offseason gap.
    activeMonths: [10, 11, 12, 1, 2],
    // ...plus March up to Oscar night, for the season that's ending only
    // (see oscarNightExtension in the handler).
    extendBaseToOscarNight: true,
    sport: 'basketball', league: 'nba',
  },
  NHL: {
    url: 'https://site.api.espn.com/apis/v2/sports/hockey/nhl/standings',
    metricType: 'points',
    // Base scoring uses the 2026-27 season (starts Oct 2026).
    // Mar–Sep excluded: 2025-26 season is bonus points only + offseason gap.
    activeMonths: [10, 11, 12, 1, 2],
    extendBaseToOscarNight: true,
    sport: 'hockey', league: 'nhl',
  },
  MLB: {
    url: 'https://site.api.espn.com/apis/v2/sports/baseball/mlb/standings',
    metricType: 'winpct',
    activeMonths: [4, 5, 6, 7, 8, 9],
    sport: 'baseball', league: 'mlb',
  },
  MLS: {
    url: 'https://site.api.espn.com/apis/v2/sports/soccer/usa.1/standings',
    metricType: 'points',
    // Apr–Dec: through Decision Day (early Nov) so the final matchday counts
    // (Oct used to be the last month, freezing base on Oct 31 standings).
    // Standings don't move after Decision Day, and base auto-locks once MLS
    // Cup is decided (AUTO_LOCK_RULES). Jan–Mar stay frozen so the next
    // season's opening weeks can't overwrite end-of-year scores.
    // This is the 2026 schedule; api/_lib/mlsSeason.js replaces it by year.
    activeMonths: [4, 5, 6, 7, 8, 9, 10, 11, 12],
    sport: 'soccer', league: 'usa.1',
  },
};

// ═══════════════════════════════════════════════════════════════════════
// PLAYOFF BONUS — matched by ROUND NAME, never by calendar date.
// Each league's bracket is a fixed, ordered sequence of named rounds
// (earliest → championship). `keywords` are matched case-insensitively
// against whatever free text ESPN attaches to a given postseason game
// (event name/shortName + any `notes[].headline`), so a round is
// identified by what ESPN calls it this year, not by which week number
// or calendar date it happens to fall on — the schedule can shift by
// weeks (or the league can add/remove a round) without this breaking.
// `loseTier`/`winTier` are exactly CATEGORY_BONUS_RULES in categories.js.
// Lowest confidence: NBA "second round"/"semifinals" wording and whether
// MLS's postseason is queryable the same seasontype=3 way as the other
// four — both unverified against a live response as of this writing.
// ═══════════════════════════════════════════════════════════════════════
// `winsToAdvance` (added FIX 11, 2026-12): only read by buildPlayoffRoundRows
// below, never by classifyRound/computePlayoffTier — it's how many of a
// round's own games the picked team needs to win to have definitely
// cleared it, so a breakdown row can say "Won" the moment a round is
// actually decided (e.g. a 2-0 sweep) instead of waiting on next round's
// first game to exist. Single-elimination rounds need 1; a best-of-N
// series needs ceil(N/2) (3→2, 5→3, 7→4). MLS Round One is the one
// 2-leg/aggregate-score exception (not strictly "first to win 2
// individual legs" — a team can also advance 1-1 on aggregate goals) —
// 2 is used as a reasonable approximation and errs safe either way: if a
// real aggregate-goals edge case doesn't hit either threshold below, the
// round is simply left "undecided" and falls back to the same tier
// bonusResult already settled on, same as before this field existed.
const PLAYOFF_ROUNDS = {
  NFL: [
    { label: 'Wild Card', keywords: ['wild card'], loseTier: 2, winsToAdvance: 1 },
    { label: 'Divisional', keywords: ['divisional'], loseTier: 3, winsToAdvance: 1 },
    { label: 'Conference Championship', keywords: ['conference championship'], loseTier: 5, winsToAdvance: 1 },
    { label: 'Super Bowl', keywords: ['super bowl'], loseTier: 7, winTier: 10, winsToAdvance: 1 },
  ],
  MLB: [
    { label: 'Wild Card', keywords: ['wild card'], loseTier: 2, winsToAdvance: 2 },
    { label: 'Division Series', keywords: ['division series', ' lds'], loseTier: 3, winsToAdvance: 3 },
    { label: 'League Championship Series', keywords: ['league championship series', ' lcs'], loseTier: 5, winsToAdvance: 4 },
    { label: 'World Series', keywords: ['world series'], loseTier: 7, winTier: 10, winsToAdvance: 4 },
  ],
  NBA: [
    { label: 'First Round', keywords: ['first round'], loseTier: 2, winsToAdvance: 4 },
    { label: 'Conference Semifinals', keywords: ['conference semifinal', 'semifinals', 'second round'], loseTier: 3, winsToAdvance: 4 },
    { label: 'Conference Finals', keywords: ['conference final'], loseTier: 5, winsToAdvance: 4 },
    { label: 'NBA Finals', keywords: ['nba finals'], loseTier: 7, winTier: 10, winsToAdvance: 4 },
  ],
  NHL: [
    { label: 'First Round', keywords: ['first round'], loseTier: 2, winsToAdvance: 4 },
    { label: 'Second Round', keywords: ['second round'], loseTier: 3, winsToAdvance: 4 },
    { label: 'Conference Final', keywords: ['conference final', 'semifinal'], loseTier: 5, winsToAdvance: 4 },
    { label: 'Stanley Cup Final', keywords: ['stanley cup final'], loseTier: 7, winTier: 10, winsToAdvance: 4 },
  ],
  MLS: [
    { label: 'Round One', keywords: ['round one', 'first round', 'wild card'], loseTier: 2, winsToAdvance: 2 },
    // FIX 10 (2026-12) — live-verified against ESPN's own `seasonType.name`
    // for a real 2026 Round One game ("Eastern Conference Playoffs - Round
    // One"): MLS's round name doesn't repeat "Conference" next to the round
    // word the way 'conference semifinal' assumed, so the bare 'semifinal'
    // keyword is what actually matches "...Playoffs - Semifinals" text.
    { label: 'Conference Semifinals', keywords: ['conference semifinal', 'semifinal'], loseTier: 3, winsToAdvance: 1 },
    { label: 'Conference Final', keywords: ['conference final'], loseTier: 5, winsToAdvance: 1 },
    { label: 'MLS Cup', keywords: ['mls cup'], loseTier: 7, winTier: 10, winsToAdvance: 1 },
  ],
};

// FIX 13 (2026-12) — a reserved round_name written when a league's
// postseason has definitely started (hasPostseason === true, a real
// league-level signal — see fetchPostseasonExists) but THIS pick's team
// has neither a completed nor a scheduled postseason game: it genuinely
// missed the bracket. Caught by Codex's review on the PR that added
// FIX 12's "qualified, not started yet" placeholder: that fix told
// "missed" apart from "not started" by checking whether any OTHER member
// in the category already had rows, which breaks whenever every one of
// the 12 drafted teams in a category misses the playoffs (entirely
// possible — a fantasy category covers only a subset of a real league) —
// then NO pick would have rows, "missed" would look identical to
// "hasn't started" again, for everyone at once. This sentinel instead
// writes the real per-pick verdict straight from the one place that
// actually knows it (this file's own `hasPostseason` check), so
// Scoreboard never has to infer a league-wide state from sibling picks.
const MISSED_PLAYOFFS_ROUND_NAME = '__MISSED_PLAYOFFS__';

// Finds the most-advanced round whose keywords appear in `text`. Checked
// from the championship round backwards so a label containing more than
// one keyword-ish word resolves to the more specific/later round.
function classifyRound(text, rounds) {
  const lower = (text || '').toLowerCase();
  for (let i = rounds.length - 1; i >= 0; i--) {
    if (rounds[i].keywords.some((k) => lower.includes(k))) return { index: i, round: rounds[i] };
  }
  return null;
}

// Gate for the expensive per-team schedule calls below. No `season` param
// on purpose — see docs/bonus-automation.md: this app's internal
// seasonYear is already known (FIX 4 above) to NOT line up with every
// sport's native season-year labeling, and getting that offset wrong
// would silently query the wrong year. Omitting it lets ESPN resolve
// "current" itself, which is what "is a bracket live right now" means.
//
// FIX 9 (2026-11) — `seasontype=3` is silently ignored once there's no
// live bracket: ESPN falls back to the current REGULAR-season slate
// instead of returning an empty `events` array, so `events.length > 0`
// alone was never "a bracket exists" — it was "this league plays games,"
// true essentially every day of the year. Live-verified: in November,
// with no NFL/NBA/NHL postseason anywhere close, this URL still returned
// a normal week's upcoming regular-season games. Confirmed live that this
// incorrectly fired NBA/NHL's `onRegularSeasonEnd` auto-lock on `base` on
// the very first run after the auto-lock migration went live — `base`
// then stayed locked indefinitely (auto-lock fires once per season and
// never re-fires), while `record`/`metric` kept updating fine since they
// aren't gated by this check at all. Each event's own `season.type` field
// reliably reports `3` for a genuine postseason game and `2` for this
// fallback (verified against both the current false-positive response and
// a real historical Finals game), so that's the actual signal to check —
// not the plain presence of events.
// Returns true/false once the live check actually resolves, or `null` when
// it couldn't be determined at all (request failed or came back non-OK) —
// callers that would otherwise treat "false" as license to clear stale
// state (see FIX 14's clearStaleMissedPlayoffsSentinels) need to tell a
// confirmed "no bracket" apart from "couldn't check this run"; a transient
// ESPN outage must never read as the former.
async function fetchPostseasonExists(sport, league) {
  try {
    const url = `https://site.api.espn.com/apis/site/v2/sports/${sport}/${league}/scoreboard?seasontype=3`;
    const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(10000) });
    if (!res.ok) return null;
    const data = await res.json();
    const events = data?.events || [];
    // FIX 10 (2026-12) — soccer's `season.type` is NOT the pre/regular/post
    // 1/2/3 enum the other four leagues use: live-verified against MLS
    // mid-playoffs, every event (including real Round One/Semifinal games)
    // carries an arbitrary per-competition id (e.g. 13834), never literally
    // `3`, so the check below silently never matched and MLS bonus never
    // computed regardless of what actually happened on the field. Soccer's
    // own reliable "what stage are we in" signal is the league-level
    // `season.type.name` ESPN attaches to this same response (e.g. "Eastern
    // Conference Playoffs - Round One") — still guarded by `events.length`
    // so a response with no games can't false-positive.
    if (sport === 'soccer') {
      const stageName = data?.leagues?.[0]?.season?.type?.name || '';
      return events.length > 0 && /playoff|championship|final|cup/i.test(stageName);
    }
    return events.some((e) => e?.season?.type === 3);
  } catch (err) {
    console.error(`  Postseason existence check failed for ${league}:`, err.message);
    return null;
  }
}

// One team's postseason games (completed AND still-scheduled), oldest
// first, each reduced to just what classifyRound() + win/loss needs.
// Pulls text from every field that plausibly carries a round name (event
// name/shortName, week.text, competition notes headlines) rather than
// betting on one — unverified live, intentionally defensive. Never
// throws; a fetch or parse problem just means "no bonus signal yet" for
// that team.
//
// Scheduled-but-not-yet-played games are deliberately kept in (not
// filtered out here) — callers that only care about the bonus tier filter
// to `g.completed` themselves, but buildPlayoffRoundRows also needs the
// unfiltered list: a team that qualified for the bracket but hasn't played
// its first game yet has zero completed games (nothing for the tier
// logic to work with) while still having a real scheduled game sitting
// right here, which is exactly the signal that distinguishes "alive,
// hasn't started" from "actually missed the playoffs" (see that
// function's own comment).
async function fetchTeamPostseasonGames(sport, league, teamId) {
  try {
    // FIX 10 (2026-12) — `?seasontype=3` on THIS endpoint (team schedule,
    // as opposed to the scoreboard one above) is live-verified broken for
    // soccer: it returns an empty `events` array even for a team with
    // completed playoff games sitting right there in its full schedule —
    // confirmed against Columbus Crew's real 2026 MLS Round One games,
    // which only appear when the param is omitted entirely. So for soccer
    // this fetches the whole schedule and separates postseason games itself
    // using each event's own `seasonType.id` (soccer's actual per-stage
    // code — "1" is Regular Season, every playoff round is a higher id;
    // verified live: Round One games carry `seasonType.id: "6"`), which is
    // a different, unrelated field from the `season.type` the other four
    // leagues' events use.
    const isSoccer = sport === 'soccer';
    const url = `https://site.api.espn.com/apis/site/v2/sports/${sport}/${league}/teams/${teamId}/schedule${isSoccer ? '' : '?seasontype=3'}`;
    const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(10000) });
    // null, not [], on a failed read: [] means "no postseason games", which
    // during a live bracket writes the "missed playoffs" sentinel for a
    // team that may well be alive. The caller skips the pick on null.
    if (!res.ok) return null;
    const data = await res.json();
    const events = data?.events || [];
    return events
      .filter((e) => !isSoccer || String(e?.seasonType?.id) !== '1')
      .map((e) => {
        const comp = e?.competitions?.[0];
        const statusObj = comp?.status || e?.status;
        const completed = !!statusObj?.type?.completed;
        const competitor = (comp?.competitors || []).find((c) => String(c?.team?.id ?? c?.id) === String(teamId));
        const won = !!competitor?.winner;
        const opponentCompetitor = (comp?.competitors || []).find((c) => String(c?.team?.id ?? c?.id) !== String(teamId));
        const opponent = opponentCompetitor?.team?.displayName || opponentCompetitor?.team?.name || null;
        const textParts = [e?.name, e?.shortName, e?.week?.text, e?.seasonType?.name, ...((comp?.notes || []).map((n) => n?.headline))].filter(Boolean);
        const dateMs = e?.date ? new Date(e.date).getTime() : 0;
        return { completed, won, opponent, text: textParts.join(' | '), dateMs };
      })
      .sort((a, b) => a.dateMs - b.dateMs);
  } catch (err) {
    console.error(`  Team schedule fetch failed for team ${teamId}:`, err.message);
    return null;
  }
}

// Groups a team's completed postseason games by round (reusing
// classifyRound). Shared by computePlayoffTier and buildPlayoffRoundRows so
// both settle on the same round boundaries from the same game list.
function groupGamesByRound(games, rounds) {
  const byRoundIndex = new Map();
  for (const g of games) {
    const classified = classifyRound(g.text, rounds);
    if (!classified) continue;
    if (!byRoundIndex.has(classified.index)) byRoundIndex.set(classified.index, []);
    byRoundIndex.get(classified.index).push(g);
  }
  return byRoundIndex;
}

// true = the team's win/loss tally in this round has definitely cleared it,
// false = definitely eliminated here, undefined = the round's tally hasn't
// reached either threshold yet (series still live). Caught by Codex's
// review on this PR: an earlier version collapsed "still live" into a
// `wonItAll` (literally-won-the-championship) flag, which is false for
// every ordinary round in progress — so a team very much alive at, say,
// 3-1 in a best-of-7 got mislabeled "Lost" until it actually reached 4 wins
// or 4 losses.
function roundClearedStatus(roundGames, round) {
  const wins = roundGames.filter((g) => g.won).length;
  const losses = roundGames.length - wins;
  const winsToAdvance = round.winsToAdvance || 1;
  let cleared;
  if (wins >= winsToAdvance) cleared = true;
  else if (losses >= winsToAdvance) cleared = false;
  return { cleared, wins, losses };
}

// Furthest-round-reached semantics: a team still alive gets credit for the
// round it has already survived; a team eliminated gets the tier for the
// round it lost; only winning the FINAL round earns winTier. Returns null
// (no change) if the last game's round can't be confidently classified —
// never guesses.
//
// FIX 11 (2026-12) — the label used to read `last.won ? 'Won' : 'Lost'`
// gated only on the FINAL round, so a team that won its round outright
// (e.g. a 2-0 sweep) but hadn't yet played the next round showed
// `bonus_note: "Lost Round One"` — visibly contradictory next to a 2-0
// result in the sport_rounds breakdown. The label now reuses the same
// `roundClearedStatus` verdict buildPlayoffRoundRows renders from, so the
// two never disagree: a cleared, not-yet-final round reads "Won … —
// advancing", a round whose tally hasn't resolved yet reads "series live"
// (never "Lost" while a team could still come back), and "Lost" is
// reserved for an actual elimination.
function computePlayoffTier(games, rounds) {
  if (!games || games.length === 0) return null;
  const last = games[games.length - 1];
  const classified = classifyRound(last.text, rounds);
  if (!classified) {
    console.warn(`  Could not classify playoff round from text: "${last.text}"`);
    return null;
  }
  const { index, round } = classified;
  const isFinalRound = index === rounds.length - 1;
  const tier = last.won && isFinalRound ? round.winTier : round.loseTier;

  const roundGames = groupGamesByRound(games, rounds).get(index) || [last];
  const { cleared } = roundClearedStatus(roundGames, round);
  let label;
  if (isFinalRound && cleared === true) label = `Won ${round.label}`;
  else if (cleared === false) label = `Lost ${round.label}`;
  else if (cleared === true) label = `Won ${round.label} — advancing`;
  else label = `${round.label} — series live`;

  return { tier, label };
}

// Builds the per-round breakdown rows (sport_rounds) shown under an
// expanded Scoreboard row — mirrors what syncEventRows (update-events.js)
// does for Tennis/Golf/F1's event_majors, but for the furthest-round-
// reached sports here. Groups every completed game into its round (reusing
// the same classifyRound() the bonus tier itself is built from) rather
// than assuming one game = one round: NBA/NHL/MLB/MLS rounds are a best-of-N
// series, so a round can have 2+ games before it's decided.
// Each round's OWN win/loss tally (vs. `round.winsToAdvance`) decides
// whether the team has actually cleared it — not just "is there a later
// round's game yet," which lags ESPN publishing the next round's fixture
// by anywhere from hours to a few days after a series/leg ends. Without
// this, a team that just won its round outright (e.g. a 2-0 sweep) would
// show "Lost" with a 2-0 record sitting right next to it until ESPN's
// schedule feed caught up — a visibly self-contradictory row. A round
// whose win/loss tally hasn't reached either threshold yet (series still
// live) falls back to the SAME tier bonusResult already settled on for
// picks.bonus.
// `pts` always lives on the LAST round the team has any game in — never
// an earlier, already-cleared one — because that's the single round
// bonusResult.tier was computed from; summing it across rows (or
// crediting it to the wrong row) would let this table's total silently
// drift from what the Bonus column shows. An earlier round being shown
// "Won" is informational only (0 pts): the furthest-round-reached bonus
// rule means a cleared round never scores on its own.
//
// FIX 12 (2026-12) — `allGames` (completed AND scheduled; see
// fetchTeamPostseasonGames) lets this tell "qualified, hasn't played its
// first game yet" apart from "actually missed the playoffs." With zero
// completed games, `bonusResult` is always null (computePlayoffTier has
// nothing to classify), and this used to just return `[]` either way —
// Scoreboard's `d.rounds.length > 0 ? ... : "Missed Playoffs"` fallback
// then showed "Missed Playoffs" for BOTH cases, which is wrong for a team
// that's alive and simply waiting on its bracket to start. If ESPN's
// schedule already lists a scheduled (not yet played) postseason game for
// this team, that alone is proof they qualified, so this returns one
// neutral placeholder row (0 pts — nothing earned yet) naming that round
// instead of falling through to the generic fallback.
function buildPlayoffRoundRows(games, rounds, bonusResult, allGames) {
  if (!bonusResult) {
    const upcoming = (allGames || [])
      .filter((g) => !g.completed)
      .slice()
      .sort((a, b) => a.dateMs - b.dateMs)
      .map((g) => ({ g, classified: classifyRound(g.text, rounds) }))
      .find((x) => x.classified);
    if (!upcoming) return [];
    return [{
      round_name: upcoming.classified.round.label,
      opponent: upcoming.g.opponent || null,
      result: '—',
      series: '0-0',
      pts: 0,
      note: null,
    }];
  }
  if (!games || games.length === 0) return [];
  const byRoundIndex = groupGamesByRound(games, rounds);
  const roundIndices = [...byRoundIndex.keys()].sort((a, b) => a - b);
  if (roundIndices.length === 0) return [];
  const lastRoundIndex = roundIndices[roundIndices.length - 1];
  return roundIndices.map((idx) => {
    const roundGames = byRoundIndex.get(idx);
    const round = rounds[idx];
    const isFinalBracketRound = idx === rounds.length - 1;
    const isLastRound = idx === lastRoundIndex;
    const opponent = roundGames[0].opponent || '';
    let { cleared, wins, losses } = roundClearedStatus(roundGames, round);
    if (cleared === undefined && !isLastRound) cleared = true; // not their last round ⇒ they must have cleared it to get here
    // else, on their last round: still undecided — leave `cleared` undefined.
    if (cleared === undefined) {
      return {
        round_name: round.label,
        opponent: opponent || null,
        result: '—',
        series: `${wins}-${losses}`,
        pts: bonusResult.tier,
        note: null,
      };
    }
    return {
      round_name: round.label,
      opponent: opponent ? `${cleared ? 'd.' : 'vs'} ${opponent}` : null,
      result: cleared ? 'Won' : 'Lost',
      series: `${wins}-${losses}`,
      pts: isLastRound ? bonusResult.tier : 0,
      note: cleared && isFinalBracketRound ? `Won ${round.label}!` : null,
    };
  });
}

// `sport_rounds` has no unique key, so two overlapping runs (the scheduled
// cron and a visitor's manual Refresh) can both see a missing row and both
// insert it — same race event_majors has (see dedupeInsertedRows in
// update-events.js). After inserting, keep only the lowest-id copy per
// round name; both racing runs make the same choice, so they converge.
async function dedupeInsertedSportRows(supabase, league, pickId, roundNames) {
  const { data: rows, error } = await supabase.from('sport_rounds').select('id, round_name').eq('pick_id', pickId).in('round_name', roundNames);
  if (error || !rows) return;
  const keep = {}, extra = [];
  rows.slice().sort((a, b) => (a.id < b.id ? -1 : 1)).forEach((r) => {
    if (keep[r.round_name]) extra.push(r.id); else keep[r.round_name] = r.id;
  });
  if (extra.length === 0) return;
  const { error: delErr } = await supabase.from('sport_rounds').delete().in('id', extra);
  if (delErr) console.error(`  ${league}: duplicate round row cleanup failed for pick ${pickId}:`, delErr.message);
  else console.log(`  ${league}: removed ${extra.length} duplicate round row(s) from a concurrent run`);
}

// Settings' "—" placeholder and a blank/null value are the same thing for
// comparison purposes (same reasoning as blankDash in update-events.js) —
// otherwise a Settings save and the next cron run would keep flipping a
// field between them.
function blankDashSport(v) { return v === null || v === undefined || v === '' || v === '—' ? null : v; }

// Display-only, same guardrail as syncEventRows: a failure here is logged
// and must never stop the base/bonus scoring that runs before it.
async function syncSportRounds(supabase, league, picks, rowsByPickId, locks, memberNameById) {
  try { await syncSportRoundsInner(supabase, league, picks, rowsByPickId, locks, memberNameById); }
  catch (err) { console.error(`  ${league}: breakdown row sync failed:`, err.message); }
}

// FIX 14 (2026-12) — a "missed playoffs" sentinel (MISSED_PLAYOFFS_ROUND_NAME
// above) only ever gets cleared by syncSportRoundsInner's own per-pick
// cleanup, which runs inside the `if (hasPostseason)` branch alongside real
// round data for that SAME pick. If hasPostseason briefly evaluated true on
// an earlier run (ESPN's scoreboard occasionally includes a stray or
// placeholder postseason-tagged event well before a bracket is genuinely
// set, the exact failure mode FIX 9 already documented for the
// seasontype=3 query param) and has since reverted to false, nothing else
// ever runs that per-pick cleanup again — the entire per-team loop that
// would normally overwrite or clear it is skipped whenever hasPostseason
// is false.
//
// NOT unconditional, caught by Codex on this fix's own PR: NBA/NHL's bonus
// (see AUTO_LOCK_RULES — they lock only `bonus` onFinal, never `base`,
// unlike every other league here) comes from last season's
// ALREADY-FINISHED postseason, not the live bracket fetchPostseasonExists
// checks — per AGENTS.md's fantasy-year rules, base runs the new season
// while bonus stays settled from the one before it. For those two leagues
// hasPostseason reads false for virtually this entire multi-month fantasy
// season regardless of how correct an already-resolved "missed it"
// sentinel is, so the caller only runs this for leagues whose bonus
// shares the SAME current bracket this check is actually looking at
// (`!config.extendBaseToOscarNight` — that flag already marks NBA/NHL's
// different season-boundary handling), and only once hasPostseason has
// actually resolved to a confirmed `false`, never on a failed check
// (fetchPostseasonExists returns `null`, not `false`, when it couldn't
// tell — a transient ESPN outage must never look like a confirmed "no
// bracket" and sweep away a real verdict).
async function clearStaleMissedPlayoffsSentinels(supabase, league, picks) {
  try {
    const pickIds = picks.map((p) => p.id);
    if (pickIds.length === 0) return;
    const { error } = await supabase.from('sport_rounds').delete()
      .in('pick_id', pickIds).eq('round_name', MISSED_PLAYOFFS_ROUND_NAME);
    if (error) console.error(`  ${league}: failed to clear stale "missed playoffs" sentinels:`, error.message);
  } catch (err) {
    console.error(`  ${league}: clearStaleMissedPlayoffsSentinels failed:`, err.message);
  }
}

async function syncSportRoundsInner(supabase, league, picks, rowsByPickId, locks, memberNameById) {
  const picksWithRows = picks.filter((p) => rowsByPickId[p.id] && rowsByPickId[p.id].length > 0);
  if (picksWithRows.length === 0) return;
  const pickIds = picksWithRows.map((p) => p.id);
  const { data: existing, error: exErr } = await supabase.from('sport_rounds')
    .select('id, pick_id, round_name, round_order, opponent, result, series, pts, note').in('pick_id', pickIds);
  if (exErr) { console.error(`  ${league}: sport_rounds read failed, skipping breakdown sync:`, exErr.message); return; }
  const byPick = {};
  (existing || []).forEach((row) => { (byPick[row.pick_id] = byPick[row.pick_id] || []).push(row); });

  let inserted = 0, changed = 0;
  for (const pick of picksWithRows) {
    const ownerName = memberNameById[pick.member_id] || pick.member_id;
    // Same guardrail as event_majors: the commissioner owns this pick's
    // bonus, breakdown included, once they've locked it.
    if (isFieldLocked(locks, league, ownerName, 'bonus')) continue;
    const rows = (byPick[pick.id] || []).slice().sort((a, b) => (Number(a.round_order) || 0) - (Number(b.round_order) || 0));
    let nextOrder = rows.reduce((m, r) => Math.max(m, Number(r.round_order) || 0), 0);
    const claimed = {};
    const insertedNames = [];
    for (const want of rowsByPickId[pick.id]) {
      const idx = rows.findIndex((r, i) => !claimed[i] && r.round_name === want.round_name);
      if (idx >= 0) {
        claimed[idx] = true;
        const row = rows[idx];
        if (locks[`${league}|${ownerName}|row${idx}`]) continue;
        // Field-level locks (`<League>|<owner>|d<idx>|<field>`), same
        // convention Settings/Scoreboard already use for event_majors.
        const patch = {};
        ['opponent', 'result', 'series', 'note'].forEach((f) => {
          if (locks[`${league}|${ownerName}|d${idx}|${f}`]) return;
          if (blankDashSport(row[f]) !== blankDashSport(want[f])) patch[f] = want[f];
        });
        if (!locks[`${league}|${ownerName}|d${idx}|pts`] && Number(row.pts) !== Number(want.pts)) patch.pts = want.pts;
        if (Object.keys(patch).length === 0) continue;
        const { error: upErr } = await supabase.from('sport_rounds').update(patch).eq('id', row.id);
        if (upErr) console.error(`  ${league}: sport_rounds update failed for ${ownerName} / ${want.round_name}:`, upErr.message);
        else changed++;
      } else {
        nextOrder += 1;
        const { error: insErr } = await supabase.from('sport_rounds').insert({ pick_id: pick.id, round_order: nextOrder, ...want });
        if (insErr) console.error(`  ${league}: sport_rounds insert failed for ${ownerName} / ${want.round_name}:`, insErr.message);
        else { inserted++; insertedNames.push(want.round_name); }
      }
    }
    if (insertedNames.length > 0) await dedupeInsertedSportRows(supabase, league, pick.id, insertedNames);
    // If a previously-written "missed playoffs" sentinel (see
    // MISSED_PLAYOFFS_ROUND_NAME above) is no longer in this run's wanted
    // rows, ESPN has since published a real game for this team — clear the
    // stale sentinel so it doesn't sit alongside the real round data.
    if (!rowsByPickId[pick.id].some((w) => w.round_name === MISSED_PLAYOFFS_ROUND_NAME)) {
      const stale = rows.find((r) => r.round_name === MISSED_PLAYOFFS_ROUND_NAME);
      if (stale) {
        const { error: delErr } = await supabase.from('sport_rounds').delete().eq('id', stale.id);
        if (delErr) console.error(`  ${league}: failed to clear stale "missed playoffs" sentinel for ${ownerName}:`, delErr.message);
      }
    }
  }
  if (inserted > 0 || changed > 0) console.log(`  ${league}: breakdown rows — ${inserted} added, ${changed} updated`);
}

// ═══════════════════════════════════════════════════════════════════════
// AUTO-LOCK — fields a league locks itself once a trigger condition is
// true, instead of waiting on the commissioner to click the lock icon.
// `onFinal`: fields to lock once the championship game is complete.
// `onRegularSeasonEnd`: fields to lock once the regular season is over.
// NOT used for NBA/NHL base (removed 2026-11): per FIX 4 / league rule, the
// {Y} fantasy year scores the Y-(Y+1) regular season as base and the
// spring-Y playoffs as bonus. The playoffs that would trip this rule (e.g.
// April 2027) arrive after the season switch at the next draft, so it
// locked the NEW season's base months before that season's own NBA/NHL
// games even start, and base would never update again. NBA/NHL base is
// already frozen Mar–Sep by activeMonths, and nothing scores a season
// after the switch, so no base lock is needed.
// ═══════════════════════════════════════════════════════════════════════
const AUTO_LOCK_RULES = {
  NFL: { onFinal: ['base', 'bonus'] },
  MLB: { onFinal: ['base', 'bonus'] },
  MLS: { onFinal: ['base', 'bonus'] },
  NBA: { onFinal: ['bonus'] },
  NHL: { onFinal: ['bonus'] },
};

// "Regular season over" reuses hasPostseason (a bracket existing at all
// is definitionally the regular season having ended) — no extra fetch.
// "Championship decided" is its own check: any seasontype=3 game whose
// round-name text matches the FINAL round's keywords and is completed.
// League-wide (not per-picked-team), so it doesn't depend on any of this
// league's 12 teams having actually made the championship game.
async function isChampionshipDecided(sport, league, rounds) {
  try {
    const url = `https://site.api.espn.com/apis/site/v2/sports/${sport}/${league}/scoreboard?seasontype=3`;
    const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(10000) });
    if (!res.ok) return false;
    const data = await res.json();
    const events = data?.events || [];
    const finalRound = rounds[rounds.length - 1];
    const isSoccer = sport === 'soccer';
    // FIX 9 — same `season.type === 3` requirement as fetchPostseasonExists,
    // for the same reason: a regular-season fallback event could otherwise
    // coincidentally satisfy "completed" + keyword text.
    // FIX 10 (2026-12) — soccer doesn't have that field (see
    // fetchPostseasonExists above: its `season.type` is an arbitrary
    // per-competition id, never `3`), so this skips that gate for soccer
    // and instead widens the matched text to `season.slug` and
    // `altGameNote` (soccer-only fields, live-verified to carry the real
    // round name, e.g. "eastern-conference-playoffs---semifinals" /
    // "MLS, Eastern Conference - Semifinals") — hyphens are turned into
    // spaces so a slug still matches a space-separated keyword like
    // "mls cup".
    return events.some((e) => {
      if (!isSoccer && e?.season?.type !== 3) return false;
      const comp = e?.competitions?.[0];
      const completed = !!(comp?.status || e?.status)?.type?.completed;
      if (!completed) return false;
      const text = [e?.name, e?.shortName, e?.week?.text, e?.season?.slug, comp?.altGameNote, ...((comp?.notes || []).map((n) => n?.headline))]
        .filter(Boolean).join(' | ').toLowerCase().replace(/-/g, ' ');
      return finalRound.keywords.some((k) => text.includes(k));
    });
  } catch (err) {
    console.error(`  Championship-decided check failed for ${league}:`, err.message);
    return false;
  }
}
 
const NAME_ALIASES = {
  // NBA
  'T-Wolves': 'Timberwolves',
  'Wolves': 'Timberwolves',
  // MLS — FIX 2: NYCFC and SD FC fail contains matching without aliases
  'NYCFC': 'New York City',
  'SD FC': 'San Diego',
  // MLS — FIX 7: 2026 draft pick names that don't match ESPN directly
  'Seattle Sounders': 'Sounders FC',
  'Cincinnati': 'FC Cincinnati',        // pick stored as "Cincinnati", ESPN has "FC Cincinnati"
  'NY Red Bulls': 'New York Red Bulls', // strip prefix gives "Red Bulls", not "NY Red Bulls"
  'St. Louis City': 'St. Louis City SC',
  'Chicago Fire': 'Chicago Fire FC',
  'Orlando City': 'Orlando City SC',
  // MLS — other aliases kept from original
  'Red Bull': 'Red Bulls',
  'Atlanta': 'Atlanta United',
  'Columbus Crew': 'Columbus',
  'Vancouver': 'Vancouver Whitecaps',
  'Philadelphia Union': 'Philadelphia',
  // Draft dropdown names ESPN spells differently (roadmap 6b; were
  // test.todo in src/cron/updateSports.test.js). "Montreal" needs no alias:
  // matchTeam folds accents, so it matches "CF Montréal".
  'Sporting KC': 'Sporting Kansas City',
  'D-backs': 'Diamondbacks',            // MLB "ARI D-backs" strips to "D-backs"
};
 
// ── Lock helper ──
function isFieldLocked(locks, category, ownerName, field) {
  if (!locks) return false;
  return !!locks[`${category}|${ownerName}|${field}`];
}
 
// FIX 1: Strip leading abbreviation prefix from pick names.
// Picks are stored as e.g. "LAL Lakers", "BOS Celtics", "TB Lightning", "KC Chiefs".
// ESPN returns team names without the prefix, so "LAL Lakers" must become "Lakers"
// before the contains/exact match can work.
function stripPickPrefix(pickName) {
  // Remove leading 2–4 uppercase letters followed by a space: "LAL ", "BOS ", "TB ", "KC "
  return pickName.trim().replace(/^[A-Z]{2,4}\s+/, '');
}
 
// Lowercase with accents folded, so "Montreal" matches ESPN's "CF Montréal".
function foldName(s) {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

// Search terms for a pick, most specific first: alias of the original,
// alias of the stripped name, stripped, original.
function matchTerms(pickName) {
  const pick = pickName.trim();
  const stripped = stripPickPrefix(pick); // FIX 1
  const terms = [];
  if (NAME_ALIASES[pick])     terms.push(NAME_ALIASES[pick]);
  if (NAME_ALIASES[stripped]) terms.push(NAME_ALIASES[stripped]);
  if (stripped !== pick)      terms.push(stripped);
  terms.push(pick);
  return terms;
}

function matchTeam(pickName, espnTeams) {
  for (const term of matchTerms(pickName)) {
    const lower = foldName(term);
    // 1. Exact teamName match
    const exact = espnTeams.find(t => foldName(t.teamName) === lower);
    if (exact) return exact;
    // 2. displayName/teamName contains, or location exact
    const contains = espnTeams.find(t =>
      foldName(t.displayName).includes(lower) ||
      foldName(t.teamName).includes(lower) ||
      foldName(t.location) === lower
    );
    if (contains) return contains;
    // 3. Abbreviation match
    const abbr = espnTeams.find(t => foldName(t.abbreviation) === lower);
    if (abbr) return abbr;
  }
  return null;
}

// True when a name match is safe to record as the pick's external id: one
// of the pick's terms equals the team's full or short name exactly, and no
// other team in the list shares that name. Substring, location and
// abbreviation matches don't count.
function isExactTeamMatch(pickName, team, espnTeams) {
  if (!team) return false;
  return matchTerms(pickName).some((term) => {
    const lower = foldName(term);
    const field = ['displayName', 'teamName'].find((f) => foldName(team[f]) === lower);
    if (!field) return false;
    return espnTeams.filter((t) => foldName(t[field]) === lower).length === 1;
  });
}

// The stored id is member-supplied and survives a pick rename in Settings,
// so a team found by id must still agree with the pick's text: either the
// names are equal, or name matching against the WHOLE league list lands on
// this same team. (Matching against [team] alone would let a substring
// pass: a pick renamed to "New York" would keep a Red Bulls id even though
// the league list resolves it to NYCFC.)
function teamAgreesWithPick(pickName, team, espnTeams) {
  return namesAgree(pickName, [team.displayName, team.teamName, team.location + ' ' + team.teamName])
    || matchTeam(pickName, espnTeams) === team;
}

// Resolve one pick row to an ESPN team: by its stored espn_team id when it
// has one that is in this league's list and agrees with the pick name,
// otherwise by name. espn_team ids are only unique within a league, and
// `espnTeams` is the pick's own league, so the id lookup is scoped by
// category. Returns { team, via: 'id' | 'name' | null, exact }.
function resolveTeamForPick(pick, espnTeams, league) {
  const storedId = storedIdFor(pick, 'espn_team');
  if (storedId) {
    const byId = espnTeams.find((t) => String(t.id) === storedId);
    if (byId && teamAgreesWithPick(pick.pick, byId, espnTeams)) return { team: byId, via: 'id', exact: true };
    console.warn(` ${league}: stored espn_team ${storedId} for "${pick.pick}" ` +
      (byId ? `is "${byId.displayName}", which doesn't match the pick` : 'is not in this league\'s standings') +
      ' — matching by name instead');
  }
  const team = matchTeam(pick.pick, espnTeams);
  return { team, via: team ? 'name' : null, exact: isExactTeamMatch(pick.pick, team, espnTeams) };
}

async function fetchESPNStandings(league, config) {
  try {
    const res = await fetch(config.url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (!res.ok) { console.log(` ${league}: ESPN returned ${res.status}`); return null; }
    const data = await res.json();
    const teams = [];
    const children = data?.children || [];
    if (children.length === 0) {
      const entries = data?.standings?.entries || [];
      if (entries.length === 0) { console.log(` ${league}: No standings data`); return null; }
      for (const entry of entries) { const t = parseEntry(entry, config); if (t) teams.push(t); }
    } else {
      for (const group of children) {
        for (const entry of (group?.standings?.entries || [])) { const t = parseEntry(entry, config); if (t) teams.push(t); }
        for (const sub of (group?.children || [])) {
          for (const entry of (sub?.standings?.entries || [])) { const t = parseEntry(entry, config); if (t) teams.push(t); }
        }
      }
    }
    if (teams.length === 0) { console.log(` ${league}: Parsed 0 teams`); return null; }
    console.log(` ${league}: Found ${teams.length} teams`);
    return teams;
  } catch (err) { console.error(` ${league}: Fetch error — ${err.message}`); return null; }
}
 
function parseEntry(entry, config) {
  try {
    const team = entry?.team; if (!team) return null;
    const stats = entry?.stats || [];
    let metric = 0, record = '';
 
    if (config.metricType === 'winpct') {
      const wp = stats.find(s => s.name === 'winPercent' || s.abbreviation === 'PCT');
      metric = wp ? parseFloat(wp.value ?? wp.displayValue) : 0;
      const ov = stats.find(s => s.name === 'overall' || s.type === 'total');
      record = ov?.displayValue || '';
      if (!record) {
        const w = stats.find(s => s.name === 'wins')?.value || 0;
        const l = stats.find(s => s.name === 'losses')?.value || 0;
        record = `${w}-${l}`;
      }
    } else if (config.metricType === 'points') {
      // FIX 5: ESPN soccer API returns abbreviation as lowercase 'pts' — check case-insensitively
      const pt = stats.find(s =>
        s.name === 'points' ||
        (s.abbreviation && s.abbreviation.toLowerCase() === 'pts')
      );
      metric = pt ? parseFloat(pt.value ?? pt.displayValue) : 0;
 
      // FIX 6: Build "W-D-L · X pts" for soccer; keep "X pts" for NHL
      if (config.url.includes('soccer')) {
        const w = stats.find(s => s.name === 'wins' || s.abbreviation === 'W')?.value ?? '';
        const d = stats.find(s =>
          s.name === 'ties' || s.name === 'draws' ||
          s.abbreviation === 'D' || s.abbreviation === 'T'
        )?.value ?? '';
        const l = stats.find(s => s.name === 'losses' || s.abbreviation === 'L')?.value ?? '';
        if (w !== '' && d !== '' && l !== '') {
          record = `${w}-${d}-${l} · ${Math.round(metric)} pts`;
        } else {
          record = `${Math.round(metric)} pts`;
        }
      } else {
        record = `${Math.round(metric)} pts`;
      }
    }
 
    return {
      id: team.id || '',
      teamName: team.name || '',
      displayName: team.displayName || '',
      abbreviation: team.abbreviation || '',
      location: team.location || '',
      record,
      metric,
    };
  } catch { return null; }
}
 
/**
 * FIX 3: Assign base points with proper tie averaging.
 * Players tied at the same metric share the average of their tied positions.
 * e.g. 3-way tie for positions 2–4 out of 12 = (11+10+9)/3 = 10.0 each
 */
function assignBasePointsWithTies(matched, totalMembers) {
  matched.sort((a, b) => b.metric - a.metric);
  const result = [];
  let i = 0;
  while (i < matched.length) {
    let j = i;
    while (j < matched.length && matched[j].metric === matched[i].metric) j++;
    const posSum = Array.from({ length: j - i }, (_, k) => totalMembers - i - k)
      .reduce((a, b) => a + b, 0);
    const avgBase = posSum / (j - i);
    for (let k = i; k < j; k++) result.push({ ...matched[k], newBase: avgBase });
    i = j;
  }
  return result;
}

module.exports = async function handler(req, res) {
  const authHeader = req.headers['authorization'];
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret || authHeader !== `Bearer ${cronSecret}`) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  if (!SUPABASE_SERVICE_KEY) {
    return res.status(500).json({ error: 'Missing SUPABASE_SERVICE_KEY env var' });
  }
 
  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);
  console.log('Fantasy Life — Updating Sports Standings...\n');
 
  const { data: season } = await supabase
    .from('seasons').select('id, year, locks, auto_lock_fired').eq('status', 'active').single();
  if (!season) return res.status(200).json({ message: 'No active season found, skipping' });

  const seasonYear = season.year;
  const locks = season.locks || {};
  // autoLockFired (separate seasons.auto_lock_fired column — see
  // supabase/phase20_auto_lock_tracking.sql) tracks "has this league+field's
  // auto-lock already fired this season" independent of locks.jsonb itself.
  // Keeping it out of `locks` matters: SeasonSettings.jsx's Locks tab counts
  // and lists every raw key in that object, so a bookkeeping marker stuffed
  // in there would show up as a phantom lock to the commissioner.
  // Both accumulate here across every league this run, then get written
  // ONCE at the end — after every league's own base/bonus picks.update()
  // calls, never before, so a just-decided championship's correct final
  // bonus/base gets written this same run before its own lock takes effect
  // (locking first would have this run skip writing the value the lock
  // exists to protect).
  const autoLockFired = season.auto_lock_fired || {};
  const autoLockWrites = {};
  const autoLockFiredWrites = {};
 
  const { data: members } = await supabase.from('members').select('id, name');
  const memberNameById = {};
  (members || []).forEach(m => { memberNameById[m.id] = m.name; });
 
  const results = {};
  const currentMonth = new Date().getMonth() + 1;
  // Collected across every league, then batch-inserted once at the end —
  // same shape as snapshot-scores.js's single upsert. A failure writing
  // these must never block or roll back the picks.update() calls above;
  // the activity feed is a nice-to-have view on top of real scoring, not
  // part of it.
  const scoreEvents = [];

  // Oscar-night extension for NBA/NHL base (league rule: the fantasy year
  // ends on Oscar night; see api/_lib/fantasyYear.js). activeMonths stops
  // at February, which used to drop the last ~2 weeks of the year. Applies
  // ONLY while the active season is the one ending this spring (season Y
  // during calendar year Y+1, i.e. before the next draft switches it);
  // once the new season is active, March stays frozen so its picks don't
  // show the old season's standings until October. Through Oscar night +1
  // day UTC so the run after that night's games still counts; off entirely
  // if the ceremony date can't be resolved.
  const todayUTC = new Date().toISOString().slice(0, 10);
  let oscarNightExtension = false;
  if (seasonYear === new Date().getUTCFullYear() - 1) {
    const oscarNight = await resolveOscarNight(seasonYear, fetchWikipediaWikitext);
    if (oscarNight) {
      const graceEnd = new Date(Date.parse(oscarNight) + 864e5).toISOString().slice(0, 10);
      oscarNightExtension = todayUTC <= graceEnd;
      console.log(`Oscar night ${oscarNight}: NBA/NHL base extension ${oscarNightExtension ? 'ON' : 'off'} (today ${todayUTC})`);
    }
  }
 
  for (const [league, leagueConfig] of Object.entries(ESPN_LEAGUES)) {
    console.log(`Processing ${league}...`);
    const config = league === 'MLS' ? { ...leagueConfig, ...mlsSeason(seasonYear) } : leagueConfig;
    const rounds = config.rounds || PLAYOFF_ROUNDS[league];

    // Base scoring can be frozen for the month (offseason / deliberate
    // cross-season gap, FIX 4) while the bonus-relevant postseason from
    // the OTHER side of that gap is still live — so a frozen base no
    // longer skips the league entirely; it only skips the base/metric/
    // record writes below. Bonus resolution always runs.
    const wrongYear = !!config.activeYear && new Date().getFullYear() !== config.activeYear;
    const baseFrozen = (wrongYear || !!(config.activeMonths && !config.activeMonths.includes(currentMonth)))
      && !(config.extendBaseToOscarNight && oscarNightExtension);
    if (baseFrozen) console.log(` ${league}: Offseason — base frozen, bonus still evaluated`);

    const { data: picks, error: pickErr, hasExternalColumns } = await selectPicks(
      supabase, 'id, member_id, pick, base, bonus',
      (q) => q.eq('season_year', seasonYear).eq('category', league),
    );

    if (pickErr || !picks || picks.length === 0) {
      results[league] = { status: 'skipped', reason: 'no picks' };
      continue;
    }

    const espnTeams = await fetchESPNStandings(league, config);
    // No standings at all is a source outage, reported the same way as "no
    // pick matched" so Health and the cron_runs alert see it.
    if (!espnTeams) { results[league] = { status: 'skipped', reason: 'no ESPN data', noneMatched: true, unmatched: picks.map((p) => p.pick) }; continue; }

    // Stored external ids first (roadmap 6b), name matching as the
    // fallback; an exact, unambiguous name match records its id for later
    // runs (only when the pick has none — see api/_lib/externalIds.js).
    const backfiller = createBackfiller(supabase, { enabled: hasExternalColumns, job: 'update-sports' });
    const matched = [], unmatched = [];
    for (const pick of picks) {
      const { team: espnTeam, via, exact } = resolveTeamForPick(pick, espnTeams, league);
      if (espnTeam) {
        if (via === 'name' && exact && espnTeam.id) await backfiller.backfill(pick, espnTeam.id, 'espn_team');
        matched.push({ ...pick, espnTeam: espnTeam.displayName, espnTeamId: espnTeam.id, record: espnTeam.record, metric: espnTeam.metric });
      } else {
        unmatched.push(pick.pick);
        console.warn(` Could not match "${pick.pick}"`);
      }
    }

    if (matched.length === 0) {
      results[league] = { status: 'skipped', reason: 'no matches', unmatched, noneMatched: true };
      continue;
    }

    // FIX 3: tie-aware base point assignment (skipped while base is frozen —
    // nothing downstream reads newBase in that case since baseFrozen gates
    // every write of it, but keep the shape consistent either way).
    const ranked = baseFrozen
      ? matched.map((m) => ({ ...m, newBase: m.base }))
      : assignBasePointsWithTies(matched, picks.length);

    // ── Playoff bonus resolution (see PLAYOFF_ROUNDS + FIX 8 above) ──
    const bonusByPickId = {};
    // Breakdown rows (see buildPlayoffRoundRows/syncSportRounds above) — a
    // separate map because a pick can have a classifiable round history
    // (rows to show) even on a run where its tier doesn't change, and vice
    // versa; keyed the same as bonusByPickId so both read off the exact
    // same `games` fetch, never a second independent ESPN call.
    const roundRowsByPickId = {};
    let hasPostseason = false;
    if (rounds) {
      hasPostseason = await fetchPostseasonExists(config.sport, config.league);
      if (hasPostseason) {
        for (const m of ranked) {
          if (!m.espnTeamId) continue;
          const allGames = await fetchTeamPostseasonGames(config.sport, config.league, m.espnTeamId);
          // Failed read: leave this pick's bonus and breakdown rows exactly
          // as stored this run (no tier, no rows, no sentinel).
          if (allGames === null) {
            console.warn(`  ${league}: schedule read failed for ${m.pick} — bonus and breakdown unchanged`);
            continue;
          }
          const completedGames = allGames.filter((g) => g.completed);
          const result = computePlayoffTier(completedGames, rounds);
          if (result) bonusByPickId[m.id] = result;
          const rows = buildPlayoffRoundRows(completedGames, rounds, result, allGames);
          // hasPostseason (this branch) + zero rows here (no completed AND
          // no scheduled game for this team) together mean this pick
          // genuinely missed the bracket — write that verdict explicitly
          // (see MISSED_PLAYOFFS_ROUND_NAME above) rather than leaving it
          // for the frontend to infer.
          roundRowsByPickId[m.id] = rows.length > 0 ? rows : [
            { round_name: MISSED_PLAYOFFS_ROUND_NAME, opponent: null, result: 'Missed', series: '', pts: 0, note: null },
          ];
        }
      } else if (hasPostseason === false) {
        console.log(` ${league}: No postseason bracket live yet — bonus unchanged`);
        // activeYear + frozen base: the 2027 MLS playoffs ended in May.
        if (!config.extendBaseToOscarNight && !(config.activeYear && baseFrozen)) {
          await clearStaleMissedPlayoffsSentinels(supabase, league, picks);
        } else {
          console.log(` ${league}: bonus comes from an earlier, already-settled postseason — leaving any "missed playoffs" sentinel as is`);
        }
      } else {
        console.log(` ${league}: Postseason existence check failed this run — leaving bonus and any sentinel unchanged`);
      }
      // Runs regardless of whether bonusByPickId gained anything new this
      // run — a pick whose tier was already correct from a prior run can
      // still be missing its rows (e.g. the first run after this feature
      // shipped), and this diffs against what's already stored either way.
      await syncSportRounds(supabase, league, picks, roundRowsByPickId, locks, memberNameById);
    }

    let updated = 0;
    const rankings = [];

    for (const m of ranked) {
      const ownerName = memberNameById[m.member_id] || m.member_id;
      const baseLocked   = isFieldLocked(locks, league, ownerName, 'base');
      const metricLocked = isFieldLocked(locks, league, ownerName, 'metric');
      const recordLocked = isFieldLocked(locks, league, ownerName, 'record');
      const bonusLocked  = isFieldLocked(locks, league, ownerName, 'bonus');

      const bonusResult = bonusByPickId[m.id];
      const bonusWritable = !!bonusResult && !bonusLocked;
      const baseWritable = !baseFrozen && !baseLocked;

      const updateObj = { updated_at: new Date().toISOString() };
      if (baseWritable)                       updateObj.base   = m.newBase;
      if (!baseFrozen && !metricLocked)       updateObj.metric = Math.round(m.metric * 1000) / 1000;
      if (!baseFrozen && !recordLocked)       updateObj.record = m.record;
      if (bonusWritable) { updateObj.bonus = bonusResult.tier; updateObj.bonus_note = bonusResult.label; }

      const skippedFields = [
        ...((baseFrozen || baseLocked)   ? ['base']   : []),
        ...((baseFrozen || metricLocked) ? ['metric'] : []),
        ...((baseFrozen || recordLocked) ? ['record'] : []),
        ...(bonusResult && bonusLocked   ? ['bonus']  : []),
      ];
      if (skippedFields.length > 0) {
        console.log(` ${ownerName}: skipped locked/frozen fields: ${skippedFields.join(', ')}`);
      }

      // Optimistic concurrency on whichever of base/bonus this cycle is
      // actually writing: condition the UPDATE on the pre-update value
      // this invocation read (m.base/m.bonus), and check whether it
      // actually matched a row. Without this, two near-simultaneous
      // invocations of this same cron — the scheduled Vercel cron and a
      // visitor's manual Refresh (api/refresh-all.js) hitting it around
      // the same moment, or Vercel itself retrying a cron trigger — both
      // read the same pre-update row, both independently compute the
      // same new value from the same ESPN response (harmless on its
      // own), and both unconditionally overwrote `picks` and pushed
      // their own score_events row for the same real change: the
      // Activity Feed showed the change twice and the member got two
      // push notifications for one score change. Whichever invocation's
      // UPDATE commits first changes base/bonus away from what this one
      // read, so the second invocation's conditional UPDATE matches zero
      // rows — it backs off instead of recording a duplicate.
      let updateQuery = supabase.from('picks').update(updateObj).eq('id', m.id);
      if (baseWritable) updateQuery = updateQuery.eq('base', m.base);
      if (bonusWritable) updateQuery = updateQuery.eq('bonus', m.bonus);
      const { data: updatedRows, error: updateErr } = await updateQuery.select('id');
      if (updateErr) { console.error(` Failed to update ${m.member_id}:`, updateErr.message); continue; }
      if (!updatedRows || updatedRows.length === 0) {
        console.log(` ${m.member_id}: base/bonus changed under us (a concurrent run already applied this) — skipping duplicate score event`);
        continue;
      }

      updated++;

      // Diff against the pre-update row (m.base, m.bonus) to log what
      // actually moved, now accounting for a bonus change same as base.
      const newBaseVal = baseWritable ? (Number(m.newBase) || 0) : (Number(m.base) || 0);
      const newBonusVal = bonusWritable ? bonusResult.tier : (Number(m.bonus) || 0);
      const oldTotal = (Number(m.base) || 0) + (Number(m.bonus) || 0);
      const newTotal = newBaseVal + newBonusVal;
      const delta = Math.round((newTotal - oldTotal) * 10) / 10;
      if (delta !== 0) {
        const causeParts = [];
        if (baseWritable) causeParts.push(m.espnTeam + (m.record ? ` (${m.record})` : ''));
        if (bonusWritable) causeParts.push(bonusResult.label);
        scoreEvents.push({
          season_year: seasonYear,
          member_id: m.member_id,
          category: league,
          delta,
          cause: causeParts.join(' — ') || m.espnTeam,
          source: 'update-sports',
        });
      }

      rankings.push({
        member: m.member_id,
        pick: m.pick,
        espnMatch: m.espnTeam,
        record: m.record,
        metric: m.metric,
        base: newBaseVal,
        bonus: newBonusVal,
        total: newBaseVal + newBonusVal,
        ...(bonusResult && { bonusDetected: bonusResult.label }),
        ...(skippedFields.length > 0 && { lockedFields: skippedFields }),
      });
    }

    console.log(` ${league}: Updated ${updated}/${matched.length} picks`);
    results[league] = {
      status: baseFrozen ? 'bonus_only' : 'updated', updated, total: picks.length,
      ...(unmatched.length > 0 && { unmatched }),
      rankings,
    };

    // ── Auto-lock (see AUTO_LOCK_RULES above) ──
    // `autoLockFired[league|field]` records that this league+field has
    // already auto-locked once THIS season, so a commissioner who
    // manually unlocks an entry afterward to fix a mistake doesn't get
    // immediately fought by the very next cron run re-locking it. Lives
    // in the separate auto_lock_fired column, not `locks` itself — see
    // the comment on that variable's declaration above. Once fired, it
    // only fires again next season (a fresh seasons row).
    const rule = config.autoLock || AUTO_LOCK_RULES[league];
    if (rule) {
      const fieldsToLock = new Set();
      if (hasPostseason) {
        for (const f of (rule.onRegularSeasonEnd || [])) fieldsToLock.add(f);
      }
      if (hasPostseason && rounds) {
        const champDecided = await isChampionshipDecided(config.sport, config.league, rounds);
        if (champDecided) for (const f of (rule.onFinal || [])) fieldsToLock.add(f);
      }
      const newlyFired = [];
      for (const field of fieldsToLock) {
        const marker = `${league}|${field}`;
        if (autoLockFired[marker] || autoLockFiredWrites[marker]) continue; // already fired this season
        autoLockFiredWrites[marker] = true;
        for (const m of ranked) {
          const ownerName = memberNameById[m.member_id] || m.member_id;
          autoLockWrites[`${league}|${ownerName}|${field}`] = { at: new Date().toISOString(), by: 'auto' };
        }
        newlyFired.push(field);
      }
      if (newlyFired.length > 0) console.log(` ${league}: Auto-locked ${newlyFired.join(', ')} for ${ranked.length} picks`);
    }
  }

  if (Object.keys(autoLockWrites).length > 0 || Object.keys(autoLockFiredWrites).length > 0) {
    const { error: lockErr } = await supabase
      .from('seasons')
      .update({
        locks: { ...locks, ...autoLockWrites },
        auto_lock_fired: { ...autoLockFired, ...autoLockFiredWrites },
      })
      .eq('id', season.id);
    if (lockErr) console.error('Failed to write auto-locks:', lockErr.message);
    else console.log(`Wrote ${Object.keys(autoLockWrites).length} auto-lock entries (${Object.keys(autoLockFiredWrites).length} newly fired)`);
  }

  // Logs/sends are internal to this helper and never throw — see its own
  // comment (api/_lib/push.js) for why: score_events/push are additive on
  // top of the real score writes already committed above, never allowed
  // to fail this cron's own response. Shared with every other cron that
  // writes score_events, so this orchestration lives in one place.
  await writeScoreEventsAndNotify(supabase, scoreEvents, memberNameById);

  console.log('\nDone!');
  return res.status(200).json({
    message: 'Sports standings update complete',
    season: seasonYear,
    timestamp: new Date().toISOString(),
    results,
  });
};

// Attached to the handler export (not re-exported as the module's default)
// so api/draft-lookup.js can require() this file's own live ESPN fetch —
// NOT its matchTeam() — to power MLS's draft-time "did you mean" lookup,
// without a second, separately-maintained copy of the standings-fetch URL
// and parsing that could silently drift from this one (the same drift
// problem Country's old duplicated COUNTRY_ISO3 had — see
// src/constants/countries.js's own comment). draft-lookup.js does not
// use matchTeam() (exported further down only for tests): it's
// single-best-match-oriented, built for resolving an already-fully-typed pick during scoring, not for listing
// several live candidates as someone types — draft-lookup.js does its own
// lightweight substring filter over this same fetched list instead.
module.exports.fetchESPNStandings = fetchESPNStandings;
module.exports.ESPN_LEAGUES = ESPN_LEAGUES;

// Pure scoring helpers, attached for the Jest tests in src/cron/ (no
// network). The default export above stays the cron handler.
module.exports.matchTeam = matchTeam;
module.exports.isExactTeamMatch = isExactTeamMatch;
module.exports.resolveTeamForPick = resolveTeamForPick;
module.exports.stripPickPrefix = stripPickPrefix;
module.exports.NAME_ALIASES = NAME_ALIASES;
module.exports.parseEntry = parseEntry;
module.exports.assignBasePointsWithTies = assignBasePointsWithTies;
module.exports.PLAYOFF_ROUNDS = PLAYOFF_ROUNDS;
module.exports.classifyRound = classifyRound;
module.exports.computePlayoffTier = computePlayoffTier;
module.exports.buildPlayoffRoundRows = buildPlayoffRoundRows;
module.exports.fetchTeamPostseasonGames = fetchTeamPostseasonGames;

// Run log + Health panel + failure alerts (api/_lib/cronRuns.js). Keep last:
// it wraps the export and keeps every helper attached to it above.
module.exports = require('../_lib/cronRuns').withRunLog('update-sports', module.exports);
