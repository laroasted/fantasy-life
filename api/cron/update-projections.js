/**
 * Fantasy Life — Season-End Projections
 *
 * Runs after the category crons (update-sports, update-events,
 * update-entertainment, update-billboard, update-country). Read-only with
 * respect to `picks` — never mutates a real score, only writes a
 * projected one into `projections`, same read-only relationship
 * snapshot-scores.js has with `picks`.
 *
 * WHY THIS ISN'T ADDITIVE FANTASY-FOOTBALL SCORING:
 * Every category here scores by RELATIVE RANK among the 12 picks
 * (totalMembers - position, ties averaged — see assignBasePointsWithTies
 * in update-sports.js and its siblings). So this file doesn't project
 * "expected points" per pick independently — it projects the underlying
 * METRIC for every pick in a category, re-ranks the projected metrics
 * against each other, and re-derives base points from that rank using the
 * exact same tie-averaging rule the real scoring crons use. Bonus points
 * are modeled separately as expected value from a win probability, since
 * they're one-time binary outcomes (win the Super Bowl, win a major), not
 * a continuous trend.
 *
 * METHOD: Monte Carlo (N_SIMS runs per category). See
 * docs/projections-feature-plan.md for the full per-category methodology,
 * confidence tiers, and — importantly — what could NOT be verified live
 * against real APIs from the build sandbox this was written in (ESPN's
 * power-index endpoint and both Kalshi's and Polymarket's public APIs are
 * documented as free/no-auth by their own current docs, but this file's
 * parsing has not been exercised against a live response; expect the same
 * kind of iterate-after-deploy fixing visible in update-sports.js's,
 * update-events.js's, and update-billboard.js's own changelogs).
 *
 * DEGRADATION RULE: if an external odds/power-index source can't be
 * reached or doesn't parse, this file NEVER invents a probability or
 * trend — it falls back to the simplest defensible model (current value
 * held flat, or a documented extrapolation) and records why in
 * `source_detail` + `confidence`. A locked field (commissioner already
 * entered the real outcome) is used as-is, never simulated over.
 */

const { createClient } = require('@supabase/supabase-js');
const { mlsSeason } = require('../_lib/mlsSeason');
const { seasonTemplate, addDays } = require('../_lib/calendarTemplate');

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://cyojbvijcfbyprrlunyn.supabase.co';
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;
const TMDB_API_KEY = process.env.TMDB_API_KEY;
const TMDB_BASE = 'https://api.themoviedb.org/3';

const N_SIMS = 2000;

// api/refresh-all.js calls this handler in-process after seven other data
// jobs — the whole chain shares one Vercel function's maxDuration. Every
// external call in this file (odds lookups, TMDB upcoming-release
// discovery) checks this budget first and skips straight to the
// no-data fallback once it's spent, rather than risking a timeout that
// kills the function mid-write for every remaining category.
const RUN_BUDGET_MS = 40000;

// ── Approximate regular-season game counts, for parsing "W-L" records
// into games-played / games-remaining. Approximate by design — this
// drives a Monte Carlo *variance* estimate, not a scoreboard number. ──
// MLS varies by fantasy year: see api/_lib/mlsSeason.js.
const SEASON_LENGTH = { NFL: 17, NBA: 82, MLB: 162, NHL: 82 };

// Mirrors update-sports.js's ESPN_LEAGUES[...].activeMonths exactly — the
// real base-scoring cron freezes these months already (e.g. MLB goes
// frozen in October: the World Series is over and there's no regular
// season left to simulate). Projections has to agree with it instead of
// Monte-Carlo-projecting movement that cron would never actually write.
// Duplicated here rather than imported because these two files share no
// module today and this is a small, stable table — same tradeoff already
// made for isFieldLocked.
const SPORTS_ACTIVE_MONTHS = {
  NFL: [9, 10, 11, 12, 1],
  NBA: [10, 11, 12, 1, 2],
  NHL: [10, 11, 12, 1, 2],
  MLB: [4, 5, 6, 7, 8, 9],
  // MLS comes from api/_lib/mlsSeason.js, shared with update-sports.js: it
  // depends on the fantasy year. Its window must cover the MLS Cup in years
  // where that's still to be decided, or no title odds are looked up.
};
function isSportBaseActive(league, seasonYear, now) {
  const date = now || new Date();
  const month = date.getMonth() + 1;
  if (league === 'MLS') {
    const mls = mlsSeason(seasonYear);
    return mls.activeMonths.includes(month) && (!mls.activeYear || mls.activeYear === date.getFullYear());
  }
  return SPORTS_ACTIVE_MONTHS[league].includes(month);
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

// ═══════════════════════════════════════════════════════════════════════
// PURE MATH CORE — no network, no Supabase. Kept pure and exported-shape
// so it can be unit-tested with a seeded RNG independent of live data.
// ═══════════════════════════════════════════════════════════════════════

function clamp(x, lo, hi) { return Math.max(lo, Math.min(hi, x)); }

/**
 * NFL/NBA/MLB/NHL/MLS picks are stored with a leading abbreviation prefix
 * — "KC Chiefs", "LAL Lakers", "TB Lightning" (see update-sports.js's own
 * stripPickPrefix(), same regex, same reason: ESPN's team names don't
 * carry it). A betting market's question text says "Kansas City Chiefs",
 * which does NOT contain "kc chiefs" as a substring — so passing the raw
 * pick string into the odds-market match was a real bug, not just a
 * reachability question: it could never have matched regardless of
 * whether Kalshi/Polymarket actually carry these markets. Caught by
 * re-reading this file against update-sports.js's own documented data
 * format, not from a live response.
 */
function stripPickPrefix(pickName) {
  return (pickName || '').trim().replace(/^[A-Z]{2,4}\s+/, '');
}
function round2(x) { return x === null || x === undefined ? null : Math.round(x * 100) / 100; }

// Box-Muller — one standard-normal draw per call.
function gaussian(rng) {
  const u1 = Math.max(rng(), 1e-12);
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}
function sampleNormal(rng, mean, sd) { return mean + gaussian(rng) * Math.max(sd, 0); }

// Simulate `n` independent Bernoulli(p) trials, return count of successes.
function sampleBinomial(rng, n, p) {
  let successes = 0;
  for (let i = 0; i < Math.max(0, Math.round(n)); i++) if (rng() < p) successes++;
  return successes;
}

function percentile(sortedAsc, p) {
  if (!sortedAsc || sortedAsc.length === 0) return null;
  const idx = p * (sortedAsc.length - 1);
  const lo = Math.floor(idx), hi = Math.ceil(idx);
  if (lo === hi) return sortedAsc[lo];
  return sortedAsc[lo] + (sortedAsc[hi] - sortedAsc[lo]) * (idx - lo);
}

/**
 * The exact same tie-averaging rank→points rule used by every
 * update-*.js scoring cron (assignBasePointsWithTies / …Tiebreaker),
 * generalized to take pre-computed {key, metric} entries.
 * direction: 'desc' (higher metric = better, e.g. win%, points) or
 *            'asc'  (lower metric = better, e.g. golf world ranking).
 */
function rankToPoints(entries, totalMembers, direction) {
  const sorted = entries.slice().sort((a, b) => (direction === 'asc' ? a.metric - b.metric : b.metric - a.metric));
  const n = sorted.length;
  const out = {};
  let i = 0;
  while (i < n) {
    let j = i;
    while (j < n && sorted[j].metric === sorted[i].metric) j++;
    let posSum = 0;
    for (let p = i; p < j; p++) posSum += (totalMembers - p);
    const avg = posSum / (j - i);
    for (let p = i; p < j; p++) out[sorted[p].key] = avg;
    i = j;
  }
  return out;
}

/**
 * Runs N Monte Carlo simulations for one category and returns per-pick
 * aggregates. `picks` each need: { id, currentMetric, lockedBase,
 * lockedBonus, lockedMetric, actualBase, actualBonus, deltaSampler(rng),
 * bonusSampler(rng) }.
 */
function simulateCategory(picks, totalMembers, direction, nSims, rng) {
  const totalsById = {}, baseSumById = {}, bonusSumById = {};
  picks.forEach((p) => { totalsById[p.id] = []; baseSumById[p.id] = 0; bonusSumById[p.id] = 0; });

  for (let s = 0; s < nSims; s++) {
    const entries = picks.map((p) => ({
      key: p.id,
      metric: p.lockedMetric ? p.currentMetric : p.currentMetric + p.deltaSampler(rng),
    }));
    const pointsByKey = rankToPoints(entries, totalMembers, direction);

    picks.forEach((p) => {
      const baseSim = p.lockedBase ? p.actualBase : pointsByKey[p.id];
      const bonusSim = p.lockedBonus ? p.actualBonus : p.bonusSampler(rng);
      const totalSim = baseSim + bonusSim;
      totalsById[p.id].push(totalSim);
      baseSumById[p.id] += baseSim;
      bonusSumById[p.id] += bonusSim;
    });
  }

  return picks.map((p) => {
    const arr = totalsById[p.id].slice().sort((a, b) => a - b);
    return {
      id: p.id,
      projectedBase: round2(baseSumById[p.id] / nSims),
      projectedBonusEv: round2(bonusSumById[p.id] / nSims),
      projectedTotal: round2(arr.reduce((a, b) => a + b, 0) / nSims),
      p10: round2(percentile(arr, 0.10)),
      p50: round2(percentile(arr, 0.50)),
      p90: round2(percentile(arr, 0.90)),
    };
  });
}

// ═══════════════════════════════════════════════════════════════════════
// FREE ODDS SOURCES — best-effort, never throws, never fabricates.
// Polymarket's Gamma API is used as primary (its own docs show exactly
// this title-keyword search pattern: gamma-api.polymarket.com/events
// ?active=true&closed=false&title=<text>). Kalshi is attempted as a
// secondary source using only its documented-public /series and /markets
// endpoints — its sports-series tickers were NOT verified live from this
// build, so treat any Kalshi hit here as a bonus, not a guarantee.
// ═══════════════════════════════════════════════════════════════════════

async function fetchJsonWithTimeout(url, ms) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(ms), headers: { Accept: 'application/json' } });
    if (!res.ok) return null;
    return await res.json();
  } catch (err) {
    return null;
  }
}

/**
 * Same as fetchJsonWithTimeout but keeps the failure detail instead of
 * collapsing everything to null — used only where that detail matters
 * (the odds-market lookups below), not threaded through the other
 * callers of fetchJsonWithTimeout to keep this change's blast radius
 * small.
 */
async function fetchJsonDiagnostic(url, ms) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(ms), headers: { Accept: 'application/json' } });
    if (!res.ok) return { ok: false, status: res.status, json: null };
    const json = await res.json().catch(() => null);
    return { ok: json !== null, status: res.status, json };
  } catch (err) {
    return { ok: false, status: 0, json: null, error: err.message };
  }
}

/**
 * Finds a Polymarket event by title keyword, then returns the YES price
 * (0-1 probability) of whichever outcome's text contains `outcomeKeyword`.
 * Returns { prob: null, reason } instead of a bare null on failure — a
 * live test showed bonus EV staying flat across every sports pick even
 * after fixing the team-name prefix bug, and "no match" alone wasn't
 * enough to tell whether that's because Kalshi/Polymarket don't have
 * these markets, the title search found nothing, the request itself
 * failed, or a market was found but no outcome text matched. The reason
 * string answers that on the next live run instead of guessing again.
 *
 * A diagnosed run showed the title search for "Super Bowl" genuinely
 * finding 10 real events totaling 46 real markets — the query mechanics
 * work — but NONE of them mentioned the team being searched for. Tried
 * adding order=volume&ascending=false to surface the real championship
 * market, which DID produce matches for NFL/NBA — but a wider check
 * exposed why: MLB ("World Series"), MLS ("MLS Cup"), and NCAAB ("NCAA
 * Tournament") — three unrelated searches — all came back with the
 * EXACT same event/market count. order/ascending aren't documented for
 * this endpoint, and evidently break the title filter entirely once
 * added, silently falling back to an unfiltered top-N-by-volume list.
 * NFL/NBA only "matched" because their markets are popular enough to be
 * in that unfiltered list anyway, not because per-category search
 * actually worked — the right answer for the wrong reason. Reverted;
 * kept the wider limit (an independent, lower-risk change) without the
 * sort params.
 *
 * ROOT CAUSE, finally confirmed: /events?title= was never a real filter
 * on this endpoint at all — all three outcomes above (plain "no match",
 * "matched by accident", "identical counts across searches") were
 * symptoms of the same thing. The actual fix is below: Polymarket's real
 * full-text search endpoint, verified live (see this function's own
 * comment).
 */
/**
 * Generates alternate search terms for betting-market matching. Every
 * entry here is verified live via the same Alexandria technique used to
 * fix the search endpoint itself — not guessed:
 *   - College markets abbreviate "State" to "St." — the real Ohio State
 *     market literally says "Will Ohio St. Make the 2027 College
 *     Football Playoff National Championship Game?", not "Ohio State".
 *     A general pattern, not a one-off — should also cover Michigan
 *     State, Florida State, Penn State, etc.
 *   - LAFC's real market says "Will Los Angeles FC win the 2026 MLS
 *     Cup?" — our pick storage uses the club's brand initialism, the
 *     market spells it out.
 *   - UConn's real market says "Will UConn be a number 1 seed..." — not
 *     "Connecticut" at all, a distinct mismatch from the State/St.
 *     pattern (not an abbreviation of "Connecticut", a different name
 *     entirely).
 *   - NYCFC's real market says "Will New York City FC win the 2026 MLS
 *     Cup?" — same brand-initialism pattern as LAFC. (Other MLS brand
 *     abbreviations in this league's picks — e.g. "Red Bull", "Sounders",
 *     "Atlanta", "Vancouver" — are already substrings of their real
 *     market text, so they match via the plain includes() check below
 *     with no alias needed; only initialisms that DON'T appear inside
 *     the spelled-out name, like LAFC/NYCFC, require one.)
 * Not a comprehensive team-alias table — these are the four mismatches
 * actually found and confirmed so far, not a guess at others that might
 * exist. A no-op for any name that doesn't match one of these patterns.
 */
//   - MLB's "D-backs" pick label: the real market says "Will the Arizona
//     Diamondbacks win the 2027 World Series?" (confirmed live 2026-11).
//   - "Ole Miss": the 2027 CFP National Champion market lists it as
//     "Mississippi Rebels" (confirmed live 2026-11). Aliased to the full
//     label, not bare "Mississippi", so it can't hit Mississippi State.
const VERIFIED_NAME_ALIASES = {
  'LAFC': 'Los Angeles FC', 'NYCFC': 'New York City FC', 'Connecticut': 'UConn',
  'D-backs': 'Diamondbacks', 'Ole Miss': 'Mississippi Rebels',
};
function nameVariants(name) {
  const variants = [name];
  if (/\bState\b/i.test(name)) variants.push(name.replace(/\bState\b/i, 'St.'));
  if (VERIFIED_NAME_ALIASES[name]) variants.push(VERIFIED_NAME_ALIASES[name]);
  return variants;
}

// ═══════════════════════════════════════════════════════════════════════
// ESPN power-index (best-effort; see docs/projections-feature-plan.md —
// not reachable from the build sandbox, so untested against a live
// response). Falls back cleanly to null on any failure.
// ═══════════════════════════════════════════════════════════════════════

const ESPN_SPORT_PATH = {
  NFL: 'football/nfl', NBA: 'basketball/nba', MLB: 'baseball/mlb',
  NHL: 'hockey/nhl', MLS: 'soccer/usa.1',
};

async function fetchEspnPowerIndex(league, year) {
  const path = ESPN_SPORT_PATH[league];
  if (!path) return null;
  const url = `https://sports.core.api.espn.com/v2/sports/${path}/seasons/${year}/types/2/powerindex?limit=100`;
  const data = await fetchJsonWithTimeout(url, 8000);
  const items = data && (data.items || data.athletes || data.teams);
  if (!Array.isArray(items) || items.length === 0) return null;
  // Shape intentionally not hard-coded further than "an array of items" —
  // real field names (projected win%, team ref) need confirming against a
  // live response before this is trusted as more than "source reachable".
  return items;
}

// ═══════════════════════════════════════════════════════════════════════
// PER-CATEGORY MODEL BUILDERS
// Each returns an array of per-pick simulation inputs for simulateCategory().
// ═══════════════════════════════════════════════════════════════════════

/**
 * Parses games-played out of a record string. MLS records from
 * update-sports.js are "W-D-L · X pts" (three dash-separated numbers,
 * draws in the middle) when stats are available — a naive two-number
 * match would read the draw count as losses and undercount games
 * played. NFL/NBA/MLB are plain "W-L". NHL has no dash at all ("82
 * pts") and correctly falls through to null (caller's generic fallback).
 */
function parseRecordToGamesPlayed(record, league, seasonYear) {
  const str = record || '';
  const three = /(\d+)\s*-\s*(\d+)\s*-\s*(\d+)/.exec(str);
  const two = three ? null : /(\d+)\s*-\s*(\d+)/.exec(str);
  if (!three && !two) return null;

  let wins, losses, played;
  if (three) {
    wins = parseInt(three[1], 10);
    const draws = parseInt(three[2], 10);
    losses = parseInt(three[3], 10);
    played = wins + draws + losses;
  } else {
    wins = parseInt(two[1], 10);
    losses = parseInt(two[2], 10);
    played = wins + losses;
  }

  const total = league === 'MLS' ? mlsSeason(seasonYear).games : SEASON_LENGTH[league];
  if (!total || played > total) return null;
  return { wins, losses, played, remaining: total - played };
}

/**
 * NFL/NBA/MLB — metric is win%. NHL/MLS — metric handled by points below.
 *
 * The ESPN power-index fetch below is reachability-only right now: its
 * response shape was never verified live (see file header), so its
 * values are NOT wired into deltaSampler — the model always runs the
 * binomial-on-current-win% calculation. The fetch is kept so
 * source_detail can record whether ESPN responded, as a signal for
 * whoever wires the real values in next, but sourceNote below
 * deliberately does NOT claim ESPN's numbers influenced this pick's
 * projection, because they don't yet.
 */
async function buildWinPctModel(picks, league, seasonYear, locks, ownerNameById, pastDeadline) {
  let espnItems = null;
  if (!pastDeadline || !pastDeadline()) {
    try { espnItems = await fetchEspnPowerIndex(league, seasonYear); } catch (e) { espnItems = null; }
  }
  const sourceNote = 'binomial_on_current_winpct' +
    (espnItems ? '(espn_power_index reachable but not yet wired into the model — reachability signal only)' : '(espn unreachable)');

  return picks.map((pick) => {
    const ownerName = ownerNameById[pick.member_id] || pick.member_id;
    const games = parseRecordToGamesPlayed(pick.record, league);
    const currentWinPct = Number(pick.metric) || 0;

    let deltaSampler;
    if (games && games.remaining > 0) {
      // Binomial model: remaining games are Bernoulli trials at the
      // current win rate, lightly shrunk toward .500 the fewer games
      // played so far (small-sample noise shouldn't fully carry forward).
      const shrinkWeight = clamp(games.played / (SEASON_LENGTH[league] * 0.3), 0, 1);
      const rateForRemaining = currentWinPct * shrinkWeight + 0.5 * (1 - shrinkWeight);
      const total = SEASON_LENGTH[league];
      deltaSampler = (rng) => {
        const winsRemaining = sampleBinomial(rng, games.remaining, rateForRemaining);
        const finalWinPct = (games.wins + winsRemaining) / total;
        return finalWinPct - currentWinPct;
      };
    } else {
      // No parseable record (frozen/offseason/unmatched) — hold flat with
      // a small generic volatility band rather than a confident model.
      deltaSampler = (rng) => sampleNormal(rng, 0, currentWinPct * 0.08);
    }

    return {
      id: pick.id,
      ownerName,
      pickName: stripPickPrefix(pick.pick), // the TEAM, not the member — this is what an odds market's outcome text matches against
      currentMetric: currentWinPct,
      actualBase: Number(pick.base) || 0, actualBonus: Number(pick.bonus) || 0,
      deltaSampler,
      bonusSampler: () => 0, // replaced in runCategory (banked-bonus default, then the bracket ladder)
      sourceNote,
    };
  });
}

/**
 * NHL's record is always "N pts" (see update-sports.js — no dash, so
 * parseRecordToGamesPlayed always returns null for it). Rather than
 * falling through to a content-free fallback for the entire season,
 * approximate games-played from the calendar date against the NHL's
 * actual ~Oct 1 – Apr 15 regular-season window. Approximate by design,
 * same honesty bar as EVENTS_REMAINING_BY_MONTH below — this drives
 * Monte Carlo variance, not a displayed fact.
 */
function estimateNhlGamesPlayed(now) {
  const year = now.getFullYear();
  let start = new Date(year, 9, 1); // Oct 1
  if (now < start) start = new Date(year - 1, 9, 1);
  const end = new Date(start); end.setMonth(end.getMonth() + 7); // ~Apr 1, 7 months later
  const total = SEASON_LENGTH.NHL;
  const seasonMs = end - start;
  const elapsedMs = clamp(now - start, 0, seasonMs);
  const played = Math.round((elapsedMs / seasonMs) * total);
  return { played, remaining: total - played };
}

/** NHL/MLS — metric is cumulative points, not win%. Simpler linear-rate model. */
function buildPointsRateModel(picks, league, seasonYear, ownerNameById) {
  return picks.map((pick) => {
    const ownerName = ownerNameById[pick.member_id] || pick.member_id;
    const currentPoints = Number(pick.metric) || 0;
    let games = parseRecordToGamesPlayed(pick.record, league, seasonYear);
    let sourceNote = 'points_per_game_rate(parsed_record)';
    if (!games && league === 'NHL') {
      games = estimateNhlGamesPlayed(new Date());
      sourceNote = 'points_per_game_rate(date_estimated_games_played,approximate)';
    }

    let deltaSampler;
    if (games && games.played > 0 && games.remaining === 0) {
      // A fully-parsed record with zero games remaining (MLS during
      // its playoffs, when its window is still "active") —
      // standings are genuinely done for the year, not merely missing
      // data. The generic fallback below is for the OPPOSITE case (no
      // games data at all) and would otherwise sample noise on top of a
      // metric that cannot actually move, overstating projected_base.
      deltaSampler = () => 0;
      sourceNote = 'static:regular_season_complete_no_games_remaining';
    } else if (games && games.remaining > 0 && games.played > 0) {
      const ptsPerGame = currentPoints / games.played;
      const meanDelta = ptsPerGame * games.remaining;
      // Points only accumulate (never decrease), so the sampled delta is
      // clamped non-negative — same convention as the win%-sports model.
      deltaSampler = (rng) => Math.max(0, sampleNormal(rng, meanDelta, meanDelta * 0.35));
    } else {
      deltaSampler = (rng) => Math.max(0, sampleNormal(rng, 0, Math.max(currentPoints * 0.1, 2)));
      sourceNote = 'fallback:generic_small_variance(no_games_data)';
    }

    return {
      id: pick.id, ownerName, pickName: stripPickPrefix(pick.pick), currentMetric: currentPoints,
      deltaSampler, bonusSampler: () => 0,
      sourceNote,
    };
  });
}

/** Tennis/F1 — ranking points, cumulative, project forward at the picked
 * athlete's own rate. Golf — world ranking POSITION, no majors left this
 * year per the league's own calendar, so held static (see design doc). */
const EVENTS_REMAINING_BY_MONTH = {
  // Rough, documented-approximate remaining-majors/races count by current
  // month — used only as a FALLBACK now, when the real schedule lookups
  // below (tennisMajorsRemaining, fetchF1RacesRemaining) can't run. Kept
  // so this still degrades to something defensible instead of failing.
  Tennis: { 1: 3, 2: 3, 3: 2, 4: 2, 5: 2, 6: 1, 7: 1, 8: 1, 9: 0, 10: 0, 11: 0, 12: 0 },
  F1: { 1: 24, 2: 24, 3: 22, 4: 20, 5: 18, 6: 15, 7: 13, 8: 11, 9: 8, 10: 6, 11: 3, 12: 0 },
};

/**
 * Shared by buildRankingPointsModel's own fallback path AND the handler's
 * category registration below (deciding whether to even attempt a
 * bonus-odds lookup). Tennis previously searched for a "remaining major"
 * bonus market unconditionally, even in months with zero majors left —
 * same class of bug as F1's mismatched bonus config, caught in the same
 * live-testing pass. No remaining events means no bonus-earning
 * opportunity left to model, not just a smaller one.
 */
function remainingEventsThisMonth(category, now) {
  const month = (now || new Date()).getMonth() + 1;
  return (EVENTS_REMAINING_BY_MONTH[category] || {})[month] ?? 0;
}

/**
 * Real Tennis major dates — the same rules calendarSync.js already trusts
 * for the Calendar tab (api/_lib/calendarTemplate.js), reused rather than
 * re-guessed as a month bucket. seasonYear is the draft year; the
 * Australian Open falls in January of seasonYear+1 but is still within
 * this fantasy year, which EVENTS_REMAINING_BY_MONTH's old table got
 * wrong every Sep–Dec (it read 0 majors left even though the AO, still
 * months away, hadn't happened yet) — the exact bug already fixed for
 * this category's BONUS gating below; this closes the same gap in the
 * base projection. Throws if seasonTemplate's inputs are malformed; the
 * caller catches that and falls back to the month table. `now` is for
 * tests only — production always uses the real date.
 */
function tennisMajorsRemaining(seasonYear, fyStart, now) {
  const today = (now || new Date()).toISOString().slice(0, 10);
  const rows = seasonTemplate(seasonYear, fyStart || (seasonYear + '-01-01')).filter((r) => r.category === 'Tennis');
  // calendarTemplate's own event_date is each major's START (confirmed
  // live: 2026's tennis_french is 2026-05-24, the French Open's real
  // opening Sunday, not its final) — ranking points for that major don't
  // settle until roughly two weeks later. Caught live: treating the raw
  // event_date as "done" meant a major still being played (its fortnight
  // between start and final) was wrongly counted as already over. The
  // Australian Open already carries its own explicit final-date row
  // (tennis_aus_open_final = start + 14); mirrored here for the other
  // three, which calendarTemplate only marks by their start.
  const aoFinal = rows.find((r) => r.event_key === 'tennis_aus_open_final');
  return rows
    .filter((r) => r.event_key !== 'tennis_aus_open_final')
    .filter((r) => {
      const settles = r.event_key === 'tennis_aus_open' && aoFinal ? aoFinal.event_date : addDays(r.event_date, 14);
      return settles >= today;
    }).length;
}

/**
 * Real F1 race count for this season, from the same Jolpica/Ergast
 * endpoint update-events.js already trusts for the featured-GP bonus
 * (one live source of truth, not a second copy that could drift) —
 * replaces the old hardcoded ~24-race month table with the actual
 * published schedule. Returns null on any fetch/parse failure so the
 * caller falls back to the month table instead of guessing further.
 * `now` is for tests only — production always uses the real date.
 */
async function fetchF1RacesRemaining(seasonYear, now) {
  const data = await fetchJsonWithTimeout('https://api.jolpi.ca/ergast/f1/' + seasonYear + '/races.json?limit=40', 8000);
  const races = data && data.MRData && data.MRData.RaceTable && data.MRData.RaceTable.Races;
  if (!Array.isArray(races) || races.length === 0) return null;
  const today = (now || new Date()).toISOString().slice(0, 10);
  return { total: races.length, remaining: races.filter((r) => r.date && r.date >= today).length };
}

async function buildRankingPointsModel(picks, category, ownerNameById, seasonYear, fyStart, now) {
  let eventsRemaining, totalEvents, remainingSourceNote;
  if (category === 'Tennis') {
    totalEvents = 4;
    try {
      eventsRemaining = tennisMajorsRemaining(seasonYear, fyStart, now);
      remainingSourceNote = 'real_major_dates';
    } catch (e) {
      eventsRemaining = remainingEventsThisMonth(category, now);
      remainingSourceNote = 'fallback:month_table(real_major_dates_failed)';
    }
  } else if (category === 'F1') {
    totalEvents = 24;
    const live = await fetchF1RacesRemaining(seasonYear, now);
    if (live) {
      eventsRemaining = live.remaining; totalEvents = live.total;
      remainingSourceNote = 'real_schedule(jolpica)';
    } else {
      eventsRemaining = remainingEventsThisMonth(category, now);
      remainingSourceNote = 'fallback:month_table(jolpica_unreachable)';
    }
  }

  return picks.map((pick) => {
    const ownerName = ownerNameById[pick.member_id] || pick.member_id;
    const currentPoints = Number(pick.metric) || 0;

    if (category === 'Golf' || eventsRemaining === 0) {
      return {
        id: pick.id, ownerName, pickName: pick.pick, currentMetric: currentPoints,
        deltaSampler: () => 0, bonusSampler: () => 0,
        sourceNote: 'static:no_majors_remaining_this_year',
      };
    }

    // Approximate "events elapsed" from current points vs. a generic
    // per-event scale, just to get a per-event rate — not exact, even
    // with a real eventsRemaining/totalEvents now.
    const assumedEventsElapsed = Math.max(1, totalEvents - eventsRemaining);
    const ratePerEvent = currentPoints / assumedEventsElapsed;
    const meanDelta = ratePerEvent * eventsRemaining;
    return {
      id: pick.id, ownerName, pickName: pick.pick, currentMetric: currentPoints,
      deltaSampler: (rng) => Math.max(0, sampleNormal(rng, meanDelta, meanDelta * 0.5 + 1)),
      bonusSampler: () => 0,
      sourceNote: remainingSourceNote + ',eventsRemaining=' + eventsRemaining,
    };
  });
}

/**
 * Stock — used to be runStatic'd (p10/p50/p90 always null, zero modeled
 * movement in either direction, confidence 'not_a_projection'), the only
 * category with literally no variance of any kind. Real stock prices are
 * the single most volatile thing in this app, so that was the wrong
 * category to leave unmodeled. Fixed with a real, zero-centered spread
 * from the pick's OWN historical daily volatility (Yahoo Finance daily
 * closes, same host/ticker-normalization convention update-stocks.js
 * already uses for its price fetch) — standard GBM-style variance
 * estimation, not an invented trend: this file's rule is "never invent a
 * probability or trend," and a stock's own realized volatility is neither
 * — it's a measured fact about how much this specific stock actually
 * moves, used only to size the spread, never to guess a direction (mean
 * delta is always 0 — no view on whether the stock goes up or down,
 * which this codebase has no real signal for anyway). Unclamped, unlike
 * every accumulation-style model above: a stock can genuinely fall, so
 * this is one of the few deltaSamplers allowed to return a negative
 * number. Confidence held at 'low' even on success — a real, data-driven
 * spread, but still a short-horizon normal-return approximation, not a
 * claim of forecasting accuracy.
 */
async function fetchDailyVolatility(ticker) {
  try {
    const yahooTicker = ticker.replace(/\./g, '-');
    const data = await fetchJsonWithTimeout('https://query1.finance.yahoo.com/v8/finance/chart/' + encodeURIComponent(yahooTicker) + '?range=3mo&interval=1d', 8000);
    const result = data && data.chart && data.chart.result && data.chart.result[0];
    const closes = result && result.indicators && result.indicators.quote && result.indicators.quote[0] && result.indicators.quote[0].close;
    const valid = (closes || []).filter((c) => typeof c === 'number' && c > 0);
    if (valid.length < 10) return null;
    const logReturns = [];
    for (let i = 1; i < valid.length; i++) logReturns.push(Math.log(valid[i] / valid[i - 1]));
    const mean = logReturns.reduce((a, b) => a + b, 0) / logReturns.length;
    const variance = logReturns.reduce((a, b) => a + (b - mean) * (b - mean), 0) / Math.max(1, logReturns.length - 1);
    return Math.sqrt(variance); // daily volatility: stdev of daily log returns
  } catch (e) { return null; }
}

// Trading days left until the season ends, approximated from calendar
// days (5/7 — not a real market-holiday calendar, same honesty bar as
// every other "approximate, drives variance not a displayed fact" note
// in this file). `now` is for tests only.
function tradingDaysRemaining(fyEnd, now) {
  const calendarDays = Math.max(0, Math.round((new Date(fyEnd + 'T00:00:00Z') - (now || new Date())) / 86400000));
  return calendarDays * 5 / 7;
}

async function buildStockVolatilityModel(picks, fyEnd, ownerNameById, now) {
  const horizon = tradingDaysRemaining(fyEnd, now);
  return Promise.all(picks.map(async (pick) => {
    const ownerName = ownerNameById[pick.member_id] || pick.member_id;
    const currentPct = Number(pick.metric) || 0;
    if (horizon <= 0) {
      return {
        id: pick.id, ownerName, pickName: pick.pick, currentMetric: currentPct,
        deltaSampler: () => 0, bonusSampler: () => 0, confidence: 'low',
        sourceNote: 'static:season_over_no_trading_days_remaining',
      };
    }
    const dailyVol = await fetchDailyVolatility(pick.pick);
    if (dailyVol === null) {
      return {
        id: pick.id, ownerName, pickName: pick.pick, currentMetric: currentPct,
        deltaSampler: () => 0, bonusSampler: () => 0, confidence: 'low',
        sourceNote: 'fallback:no_historical_volatility(held_flat)',
      };
    }
    const sigmaHorizon = dailyVol * Math.sqrt(horizon) * 100; // log-return stdev -> percentage points, matching picks.metric's units
    return {
      id: pick.id, ownerName, pickName: pick.pick, currentMetric: currentPct,
      deltaSampler: (rng) => sampleNormal(rng, 0, sigmaHorizon),
      bonusSampler: () => 0, confidence: 'low',
      sourceNote: 'real_historical_volatility(dailyVol=' + dailyVol.toFixed(4) + ',horizonTradingDays=' + Math.round(horizon) + ')',
    };
  }));
}

/**
 * NCAAF/NCAAB — base metric is AP poll points (update-college.js), which
 * is a weekly voter-sentiment score, NOT a per-game accumulated stat —
 * it can go up OR down week to week, unlike win% or cumulative points.
 * So this gets a symmetric variance band around the current value
 * rather than the monotonic accumulation models above, and holds flat
 * (zero variance) once the regular-season AP poll freezes for the year
 * (see update-college.js's own freezeDate per league), since there's no
 * more poll movement left to simulate before bowls/tournament bonus
 * outcomes take over.
 */
const COLLEGE_FREEZE = { NCAAF: { month: 12, day: 9 }, NCAAB: { month: 3, day: 5 } };
function isPastCollegeFreeze(league, now) {
  const freeze = COLLEGE_FREEZE[league];
  const todayNum = (now.getMonth() + 1) * 100 + now.getDate();
  const freezeNum = freeze.month * 100 + freeze.day;
  // NCAAB's poll season spans the new year (Nov–Mar); only the Jan–Mar
  // stretch can be "past" its freeze date. NCAAF's poll season is
  // within one calendar year, so a plain numeric compare works, but
  // also treat the off-season months (Jan–Jul) as frozen since there's
  // no active poll to simulate movement in.
  if (league === 'NCAAB') return now.getMonth() + 1 <= 3 && todayNum >= freezeNum;
  return todayNum >= freezeNum || now.getMonth() + 1 < 8;
}

function buildCollegeRankingModel(picks, league, ownerNameById) {
  const frozen = isPastCollegeFreeze(league, new Date());
  return picks.map((pick) => {
    const ownerName = ownerNameById[pick.member_id] || pick.member_id;
    const currentPoints = Number(pick.metric) || 0;
    const deltaSampler = frozen
      ? () => 0
      : (rng) => Math.max(-currentPoints, sampleNormal(rng, 0, Math.max(currentPoints * 0.12, 3)));
    return {
      id: pick.id, ownerName, pickName: pick.pick, currentMetric: currentPoints,
      deltaSampler, bonusSampler: () => 0,
      sourceNote: frozen
        ? 'static:ap_poll_frozen_past_regular_season'
        : 'fallback:ap_poll_symmetric_variance(no_real_forecast_source)',
    };
  });
}

/** Actor/Actress — TMDB upcoming-release discovery. Explicitly low
 * confidence: there is no real forecast API for unreleased box office. */
async function fetchFilmBudget(tmdbId) {
  try {
    const data = await fetchJsonWithTimeout(`${TMDB_BASE}/movie/${tmdbId}?api_key=${TMDB_API_KEY}`, 8000);
    return data && typeof data.budget === 'number' ? data.budget : 0;
  } catch (e) { return 0; }
}

async function fetchUpcomingFilms(personName, fyEnd, pastDeadline) {
  if (!TMDB_API_KEY) return [];
  try {
    const searchUrl = `${TMDB_BASE}/search/person?api_key=${TMDB_API_KEY}&query=${encodeURIComponent(personName)}`;
    const searchData = await fetchJsonWithTimeout(searchUrl, 8000);
    const person = searchData && searchData.results && searchData.results[0];
    if (!person) return [];
    await delay(150);
    const creditsUrl = `${TMDB_BASE}/person/${person.id}/movie_credits?api_key=${TMDB_API_KEY}`;
    const credits = await fetchJsonWithTimeout(creditsUrl, 8000);
    const today = new Date().toISOString().slice(0, 10);
    const upcoming = (credits && credits.cast || []).filter((f) => f.release_date && f.release_date > today && f.release_date <= fyEnd);

    // Fetch each upcoming film's disclosed TMDB budget (0 if a studio
    // hasn't registered one yet) to anchor the box-office guess on real
    // data instead of one flat number for every film. Capped at 5 titles
    // and gated on the shared time budget so one actor with a long
    // upcoming slate can't eat the whole run.
    const withBudget = [];
    for (const f of upcoming.slice(0, 5)) {
      if (pastDeadline && pastDeadline()) { withBudget.push(Object.assign({}, f, { budget: 0 })); continue; }
      const budget = await fetchFilmBudget(f.id);
      await delay(150);
      withBudget.push(Object.assign({}, f, { budget }));
    }
    return withBudget;
  } catch (e) { return []; }
}

async function buildFilmModel(picks, fyEnd, ownerNameById, pastDeadline, avgRtByPickId) {
  return Promise.all(picks.map(async (pick) => {
    const ownerName = ownerNameById[pick.member_id] || pick.member_id;
    const currentScore = Number(pick.metric) || 0; // totalScore (sum of BO x RT already banked)
    let upcoming = [];
    if (!pastDeadline || !pastDeadline()) {
      try { upcoming = await fetchUpcomingFilms(pick.pick, fyEnd, pastDeadline); await delay(200); } catch (e) { upcoming = []; }
    }

    // Real data when we have it: this actor's own average RT from films
    // ALREADY scored this season (film_entries, fetched once in the
    // handler) — a flat industry-wide guess only when they have none yet.
    const ownRtAvg = avgRtByPickId && avgRtByPickId[pick.id];
    const rtMean = typeof ownRtAvg === 'number' ? ownRtAvg : 55;

    if (upcoming.length === 0) {
      return {
        id: pick.id, ownerName, pickName: pick.pick, currentMetric: currentScore,
        deltaSampler: () => 0, bonusSampler: () => 0,
        sourceNote: (pastDeadline && pastDeadline()) ? 'skipped:time_budget_exceeded' : 'none:no_known_upcoming_release_in_window',
        confidence: 'low',
      };
    }

    // Still explicitly low-confidence — no real pre-release box-office
    // forecast exists publicly, and this isn't pretending otherwise. But
    // anchored on real signals where they exist rather than one flat
    // guess for every actor and every film: box office centers on the
    // film's own disclosed TMDB budget (median guess ~2.2x budget, a
    // common rough industry rule of thumb for a wide theatrical release —
    // still a guess, just a less arbitrary one) when a studio has
    // registered it, falling back to a flat $40M median otherwise; RT
    // centers on the actor's own track record this season, falling back
    // to a generic 55 only if they have no scored films yet.
    const films = upcoming;
    return {
      id: pick.id, ownerName, pickName: pick.pick, currentMetric: currentScore,
      deltaSampler: (rng) => {
        let total = 0;
        for (const f of films) {
          const budgetMillions = (f.budget || 0) / 1e6;
          const anchorMedianBO = budgetMillions > 0 ? clamp(budgetMillions * 2.2, 5, 400) : 40;
          const boMillions = Math.max(0, Math.exp(sampleNormal(rng, Math.log(anchorMedianBO), 0.9)));
          const rt = clamp(sampleNormal(rng, rtMean, 18), 0, 100);
          total += boMillions * rt / 100;
        }
        return total;
      },
      bonusSampler: () => 0,
      sourceNote: 'tmdb_upcoming(' + films.length + ' titles' +
        (films.some((f) => f.budget > 0) ? ',budget_anchored' : ',no_budget_disclosed_yet') + ')' +
        (typeof ownRtAvg === 'number' ? ',rt_anchored_on_own_history(' + Math.round(ownRtAvg) + '%)' : ',rt_flat_guess(no_own_history_yet)'),
      confidence: 'low',
    };
  }));
}

/** Musician — decay-rate extrapolation of the artist's OWN already-cached
 * chart history. This is the one category backed by real collected data
 * rather than a third-party forecast. */
function buildMusicianModel(picks, fyStart, fyEnd, ownerNameById) {
  const today = new Date();
  const daysElapsed = Math.max(1, Math.round((today - new Date(fyStart)) / 86400000));
  const daysTotal = Math.max(daysElapsed + 1, Math.round((new Date(fyEnd) - new Date(fyStart)) / 86400000));
  const weeksElapsed = Math.max(1, daysElapsed / 7);
  const weeksRemaining = Math.max(0, (daysTotal - daysElapsed) / 7);

  return picks.map((pick) => {
    const ownerName = ownerNameById[pick.member_id] || pick.member_id;
    const currentWeeks = Number(pick.metric) || 0; // totalWeeks (chart appearances + #1 bonus)
    const weeklyRate = currentWeeks / weeksElapsed; // real, derived from own cached history
    const meanDelta = weeklyRate * weeksRemaining;
    return {
      id: pick.id, ownerName, pickName: pick.pick, currentMetric: currentWeeks,
      deltaSampler: (rng) => Math.max(0, sampleNormal(rng, meanDelta, meanDelta * 0.6 + 0.5)),
      bonusSampler: () => 0,
      sourceNote: 'own_billboard_history_decay_rate,weeksRemaining=' + weeksRemaining.toFixed(1),
    };
  });
}

// ═══════════════════════════════════════════════════════════════════════
// BRACKET-RANKED BONUS — replaced the old single-market EV model
// (attachBonusSampler, removed 2026-12 once NCAAF/NCAAB moved over) for
// any category whose real bonus rule (CATEGORY_BONUS_RULES in
// src/constants/categories.js) is a single-elimination bracket: ONE
// eventual champion, ONE runner-up, then smaller tiers going out earlier
// (e.g. NFL's "10:Win SB | 7:Lose SB | 5:Lose Conf Champ | 3:Lose Div |
// 2:Lose WC"). The old fractional-EV approach (every pick's
// own win% × bonusPointsIfWin) under-projects the real favorite (their
// true win probability is well under 100%) and over-projects the rest of
// the field (everyone gets a sliver of credit for a prize only one of
// them can actually win). Ranking the field by live win probability and
// slotting it into the real bracket tiers is a much closer match to what
// will actually happen — per direct user instruction after reviewing
// live projection output.
// ═══════════════════════════════════════════════════════════════════════

// ── Strict championship-winner matching ────────────────────────────────
// Polymarket's full-text search (/public-search, verified live) returns
// EVERY event loosely related to the query, not just the title-winner
// market. Confirmed live 2026-11: "NCAA Tournament" returned "Which teams
// will be a #1 seed" and "Team to advance to the Final Four" events ahead
// of anything about winning; "College Football Playoff" returned "Team to
// Make National Championship [Game]", "make Quarters/Semis", "Top 4
// Seeds" and no winner event at all; "World Series" returned "Team to
// advance to 2027 World Series" ahead of the champion market. Taking the
// first market whose text merely mentions the team surfaced those
// probabilities as "% to win" (Illinois at 50% = its #1-seed price),
// summing to 200-400% across a category. Strict mode below only accepts a
// question that is literally about winning the title, for the right
// championship year, matched on whole team names.

// A question has to be about winning the whole thing...
const WINNER_QUESTION_RE = /\bwin\b|\bbe named\b[^?]*\bchampion\b|\bbe the\b[^?]*\bchampion\b/i;
// ...and not one of the many partial-progress / grouped variants that share
// the same wording ("Will the ACC conference win...", "Will a team from
// Texas win...", "Will an Atlantic Division team win the Stanley Cup?").
const NON_WINNER_QUESTION_RE = /\b(make|makes|reach|reaches|advance|advances|seed|seeded|qualify|qualifies|conference|division|matchup|attend|appear|perform)\b|\bfinal four\b|\bteam from\b|\btop \d+\b/i;

// Words that, sitting right after/before a team name, mean it's a DIFFERENT
// school: "Texas" must not match "Texas Tech"/"Texas A&M", "Arizona" must
// not match "Arizona State", "Michigan" must not match "Western Michigan".
// Both are present in the live 2027 CFB/NCAAB champion markets.
const QUALIFIER_AFTER = new Set(['tech', 'state', 'st', 'st.', 'a&m', 'christian', 'southern', 'international', '(oh)', '(fl)']);
const QUALIFIER_BEFORE = new Set(['north', 'south', 'east', 'west', 'northern', 'southern', 'eastern', 'western', 'central']);

function escapeRegExp(str) { return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

/** Whole-word match of `needle` inside `text` that isn't actually a
 * differently-named school sharing the same leading/trailing word. */
function mentionsTeam(text, needle) {
  const hay = (text || '').toLowerCase();
  const n = (needle || '').toLowerCase().trim();
  if (!n) return false;
  const re = new RegExp('(^|[^a-z0-9&])' + escapeRegExp(n) + '(?=$|[^a-z0-9&])', 'g');
  let m;
  while ((m = re.exec(hay)) !== null) {
    const start = m.index + m[1].length;
    const end = start + n.length;
    const nextWord = (hay.slice(end).trim().split(/\s+/)[0] || '').replace(/[?,!:;]+$/, '');
    const prevWord = (hay.slice(0, start).trim().split(/\s+/).pop() || '');
    if (QUALIFIER_AFTER.has(nextWord) || QUALIFIER_BEFORE.has(prevWord)) continue;
    return true;
  }
  return false;
}

/** Championship years referenced in a market's text. A season-range label
 * resolves to the year the championship is actually decided: "2026-27 CFP"
 * and "2026-27 NHL Stanley Cup Champion" both mean 2027. */
function championshipYearsIn(text) {
  const years = [];
  const re = /\b(20\d\d)(?:\s*[-–/]\s*(\d{2}|20\d\d))?\b/g;
  let m;
  while ((m = re.exec(text || '')) !== null) {
    if (m[2]) years.push(m[2].length === 2 ? Number(m[1].slice(0, 2) + m[2]) : Number(m[2]));
    else years.push(Number(m[1]));
  }
  return years;
}

/** True only if the market (or, failing that, its event) names targetYear
 * as the championship year. No year at all is treated as a mismatch: the
 * bug this guards against is precisely a different year's market being
 * read as this season's. */
function marketIsForYear(question, eventTitle, targetYear) {
  let years = championshipYearsIn(question);
  if (years.length === 0) years = championshipYearsIn(eventTitle);
  return years.includes(targetYear);
}

function marketYesPrice(m) {
  try {
    const outcomes = JSON.parse(m.outcomes || '[]');
    const prices = JSON.parse(m.outcomePrices || '[]');
    const yesIdx = outcomes.findIndex((o) => String(o).toLowerCase() === 'yes');
    const price = yesIdx >= 0 ? parseFloat(prices[yesIdx]) : parseFloat(prices[0]);
    return isNaN(price) ? null : clamp(price, 0, 1);
  } catch (e) { return null; /* malformed market payload — skip, don't guess */ }
}

// One title has one winner, so the win probabilities of a category's
// picks (a subset of the field) can't legitimately add up to much more
// than 1 (a little over allows for the market's own overround/spread).
// Anything beyond that means the matched markets aren't mutually
// exclusive title-winner markets, so publishing them would repeat the bug
// above. Live 2026-11 full-field sums: NFL 1.02, NBA 1.03, NHL 1.04,
// CFB 0.97, NCAAB 1.14.
const MAX_WINNER_PROB_SUM = 1.25;

/**
 * Pure matching core of findMarketProbabilitiesForPicks — split out so it
 * can be exercised against saved live search payloads without a network.
 *
 * opts.strictWinner: only title-winner questions (see above), whole-word
 *   team matching, placeholder markets (active === false, e.g. "Team 99"
 *   at a flat 0.50 in the live NCAAB market) ignored, an exact
 *   groupItemTitle match preferred, and the summed-probability check.
 * opts.targetYear: with strictWinner, also require that the market is for
 *   this championship year (see marketIsForYear).
 */
function matchMarketProbabilities(allEvents, picksWithNameVariants, eventFilter, opts = {}) {
  const strict = !!opts.strictWinner;
  // eventFilter is an extra client-side narrowing beyond active/closed —
  // needed because Polymarket's search is loose enough that e.g. "Best
  // Actor Winner" also returns the separate "Best Supporting Actor
  // Winner" event (confirmed live), the same class of cross-match
  // already found and fixed for F1's practice-lap vs podium markets.
  const events = (allEvents || []).filter((ev) => ev.active !== false && ev.closed !== true && (!eventFilter || eventFilter(ev)));
  if (events.length === 0) return { probs: {}, reason: 'no_active_events_matched_query' };

  const isEligibleMarket = (m, ev) => {
    const question = m.question || m.groupItemTitle || m.title || '';
    if (!strict) return true;
    if (m.active === false) return false;
    if (!WINNER_QUESTION_RE.test(question) || NON_WINNER_QUESTION_RE.test(question)) return false;
    if (opts.targetYear && !marketIsForYear(question, ev.title || '', opts.targetYear)) return false;
    return true;
  };
  const textMatches = (m, needles) => {
    const question = (m.question || m.groupItemTitle || m.title || '');
    return strict
      ? needles.some((n) => mentionsTeam(question, n))
      : needles.some((n) => question.toLowerCase().includes(n));
  };

  let marketsScanned = 0;
  let eligibleMarkets = 0;
  const probs = {};
  // fieldRanks: where the pick's team sits among EVERY title-winner
  // outcome in the same event (1 = the market favorite), drafted or not.
  // rankIntoTierBonus projects the bracket off this whole-field order, so
  // if nobody drafted the favorite, nobody is projected champion. Only
  // winner-shaped questions count (same regexes as strict mode), so in a
  // non-strict lookup (Tennis) a "reach the semifinal" market can't skew
  // the order; a pick whose own matched market isn't winner-shaped gets no
  // rank. Equal prices are broken by the market's order in the event so
  // two teams can never share the champion slot.
  //
  // opts.fieldShapeTest overrides what counts as a field member, for a
  // market shape other than "will X win" — e.g. Oscar's Nominations
  // markets ("will X be nominated?", multiple true answers, never the
  // word "win") need their own field, ranked the same way, so a drafted
  // actor's real odds of being nominated can be checked against every
  // real contender instead of only the other drafted actors.
  const isWinnerShaped = opts.fieldShapeTest || ((m) => {
    const q = m.question || m.groupItemTitle || m.title || '';
    return m.active !== false && WINNER_QUESTION_RE.test(q) && !NON_WINNER_QUESTION_RE.test(q);
  });
  const fieldRanks = {};
  let flatField = null; // set to the shared price if a matched event's whole field is untraded
  for (const entry of picksWithNameVariants) {
    const needles = entry.nameVariants.map((v) => (v || '').toLowerCase().trim()).filter(Boolean);
    let matchedPrice = null;
    let matchedFieldRank = null;
    for (const ev of events) {
      if (matchedPrice !== null) break;
      const candidates = [];
      const field = []; // [{ m, price }] — every winner-shaped outcome in this event
      for (const m of (ev.markets || [])) {
        marketsScanned++;
        if (!isEligibleMarket(m, ev)) continue;
        eligibleMarkets++;
        if (isWinnerShaped(m)) {
          const fieldPrice = marketYesPrice(m);
          if (fieldPrice !== null) field.push({ m, price: fieldPrice });
        }
        if (textMatches(m, needles)) candidates.push(m);
      }
      if (candidates.length === 0) continue;
      const exact = strict ? candidates.find((m) => needles.includes((m.groupItemTitle || '').toLowerCase().trim())) : null;
      for (const m of (exact ? [exact] : candidates)) {
        const price = marketYesPrice(m);
        if (price !== null) {
          matchedPrice = price;
          if (field.length > 1 && new Set(field.map((f) => Math.round(f.price * 1000))).size === 1) flatField = field[0].price;
          const pos = field.findIndex((f) => f.m === m);
          if (pos >= 0) {
            matchedFieldRank = 1 + field.filter((f, i) => f.price > price || (f.price === price && i < pos)).length;
          }
          break;
        }
      }
    }
    probs[entry.id] = matchedPrice;
    if (matchedFieldRank !== null) fieldRanks[entry.id] = matchedFieldRank;
  }
  const anyMatched = Object.keys(probs).some((id) => probs[id] !== null);
  if (!anyMatched) {
    if (strict && eligibleMarkets === 0) {
      return { probs, reason: events.length + '_events_' + marketsScanned + '_markets_none_are_title_winner_markets' + (opts.targetYear ? '_for_' + opts.targetYear : '') };
    }
    return { probs, reason: events.length + '_events_' + marketsScanned + '_markets_none_matched_any_pick' };
  }

  // A brand-new market can list every outcome at the same flat default
  // price before any real trading volume comes in (confirmed live: a
  // Las Vegas GP market 3 weeks out had the IDENTICAL 0.495/0.505 for
  // all 23 drivers — zero differentiation). Ranking off that isn't
  // reading the market, it's reading whatever order the picks happened
  // to come out of the database in (a tie leaves a stable sort
  // untouched) — not a real signal, so treat it the same as no match
  // rather than silently manufacturing a ranking from coincidence.
  const matchedValues = Object.keys(probs).map((id) => probs[id]).filter((p) => typeof p === 'number');
  const distinctValues = new Set(matchedValues.map((p) => Math.round(p * 1000)));
  if (matchedValues.length > 1 && distinctValues.size === 1) {
    return { probs: {}, reason: 'flat_untraded_market(all_matched_at_' + matchedValues[0] + ')' };
  }
  // Same check over the WHOLE field, not just the drafted matches: with
  // only one drafted team matched, the check above can't fire, yet its
  // field rank would come purely from the API's market order (the
  // equal-price tie-break) and could project it champion with no odds
  // signal at all.
  if (flatField !== null) {
    return { probs: {}, reason: 'flat_untraded_market(full_field_at_' + flatField + ')' };
  }

  if (strict) {
    const sum = matchedValues.reduce((a, b) => a + b, 0);
    if (sum > MAX_WINNER_PROB_SUM) {
      return { probs: {}, reason: 'implausible_winner_prob_sum(' + round2(sum) + ')' };
    }
  }

  return { probs, fieldRanks, reason: null };
}

/**
 * Looks up ONE betting-market search (by title keyword) and returns a win
 * probability per PICK, in a single search call shared across the whole
 * category — every pick's probability has to come from the same market
 * snapshot to be comparable against each other, which rank-based tier
 * assignment needs (and it's 1 network call per category, not 12).
 * See matchMarketProbabilities for eventFilter/opts.
 */
async function findMarketProbabilitiesForPicks(titleKeyword, picksWithNameVariants, eventFilter, opts) {
  const url = 'https://gamma-api.polymarket.com/public-search?events_status=active&limit_per_type=10&q=' + encodeURIComponent(titleKeyword);
  const res = await fetchJsonDiagnostic(url, 8000);
  if (res.error) return { probs: {}, reason: 'fetch_error:' + res.error };
  if (!res.ok) return { probs: {}, reason: 'http_' + res.status };
  const data = res.json;
  const allEvents = Array.isArray(data) ? data : (data && data.events) || [];
  const result = matchMarketProbabilities(allEvents, picksWithNameVariants, eventFilter, opts);
  if (result.reason === 'no_active_events_matched_query') result.reason = 'no_active_events_matched_query(' + titleKeyword + ')';
  return result;
}

/**
 * Assigns bonus by RANK in a single-elimination bracket projected over the
 * WHOLE market: the market favorite (drafted or not) is tierValues[0]
 * (champion), the second favorite tierValues[1] (runner-up), and so on,
 * and each pick takes the slot of its own team's field rank (see
 * matchMarketProbabilities' fieldRanks); anything ranked past the end of
 * tierValues gets 0. tierValues
 * has one entry per real bracket SLOT, not per tier (bracketLadder()),
 * so e.g. ranks 3 and 4 both get the semifinal-loser value, the way two
 * teams really do lose in the semis. Never
 * projects BELOW what a pick has already banked — max() keeps a pick's
 * real earned points even if it now ranks outside the modeled tiers
 * (e.g. already mathematically eliminated).
 *
 * tierLabels, when given, is a parallel array to tierValues (same rank
 * index) — a human-readable explanation of that tier ("Projected to win
 * the Super Bowl") stored on m.bonusNote, surfaced on the Scoreboard
 * next to the projected total. Only set when the computed tier is what
 * actually determined the projection (tier > the already-banked floor)
 * — a pick whose real actualBonus already exceeds every modeled tier
 * keeps whatever note (if any) it already had, since the tier ladder
 * isn't what's driving their number.
 *
 * opts.accumulate (Tennis's Australian Open): the bonus rule pays out
 * once per event and adds up across the season (French Open, Wimbledon,
 * US Open, then the next January's AO each add their own 5/3/2), so the
 * projected slot is ADDED to what's already banked instead of taking the
 * max. Same whole-field ranking as above; only the combine step differs.
 * The note shows whenever the slot adds anything, since it's then always
 * part of the number.
 *
 * Reads the running total from m.bonusSampler() rather than the static
 * m.actualBonus — same fix, same reason, as addTierBonus already needed
 * (its own comment explains why): a static actualBonus silently discards
 * whatever an earlier call in a chain just added, the moment this is
 * called more than once on the same models. No current caller does that
 * (sports tierLadder and Tennis AO each call this once), so no behavior
 * change today — bonusSampler() === actualBonus until something else sets
 * it — but there's no reason for this function to carry a bug addTierBonus
 * already doesn't have, and a future caller that chains it (an awards
 * category with several independent markets, the way Grammy's is) would
 * otherwise reintroduce exactly that bug.
 */
function rankIntoTierBonus(models, probs, tierValues, tierLabels, fieldRanks, opts) {
  const accumulate = !!(opts && opts.accumulate);
  // Whole-field mode (normal): the bracket is projected off EVERY team in
  // the market, drafted or not, and each pick just takes the slot its own
  // team landed in. Slots that belong to undrafted teams go unused, so if
  // nobody drafted the favorite, nobody is projected the 10. Per direct
  // user instruction: "don't just pick the drafted team with the best odds
  // to be the champion."
  const hasFieldRanks = fieldRanks && Object.keys(fieldRanks).some((id) => typeof fieldRanks[id] === 'number');
  const tierByPickId = {};
  const labelByPickId = {};
  if (hasFieldRanks) {
    models.forEach((m) => {
      const rank = fieldRanks[m.id];
      if (typeof rank !== 'number' || typeof probs[m.id] !== 'number') return; // no reliable field position → no slot
      const idx = rank - 1;
      tierByPickId[m.id] = tierValues[idx] !== undefined ? tierValues[idx] : 0;
      if (tierLabels && tierLabels[idx]) labelByPickId[m.id] = tierLabels[idx];
    });
  } else {
    // Fallback only when the market gave no usable field order at all
    // (no winner-shaped questions in it): rank the picks against each
    // other. Not reachable for the strict pro/college lookups, whose
    // matched markets are winner-shaped by construction.
    models
      .filter((m) => typeof probs[m.id] === 'number')
      .slice()
      .sort((a, b) => probs[b.id] - probs[a.id])
      .forEach((m, idx) => {
        tierByPickId[m.id] = tierValues[idx] !== undefined ? tierValues[idx] : 0;
        if (tierLabels && tierLabels[idx]) labelByPickId[m.id] = tierLabels[idx];
      });
  }
  return models.map((m) => {
    const tier = tierByPickId[m.id] !== undefined ? tierByPickId[m.id] : 0;
    const running = m.bonusSampler();
    const projected = accumulate ? running + tier : Math.max(running, tier);
    const drivesNumber = accumulate ? tier > 0 : tier > running;
    const note = (drivesNumber && labelByPickId[m.id]) ? labelByPickId[m.id] : m.bonusNote;
    return Object.assign({}, m, { bonusSampler: () => projected, bonusNote: note });
  });
}

/**
 * Same rank-into-tiers idea as rankIntoTierBonus, but ADDS the tier to
 * whatever's already banked instead of taking the max — for a bonus rule
 * that pays out independently more than once (F1's per-featured-race
 * placement bonus, an artist winning more than one Grammy category),
 * not a single bracket with one eventual winner.
 *
 * Reads the running total from m.bonusSampler() rather than the static
 * m.actualBonus — this function is meant to be called repeatedly in a
 * loop (once per race/category), and m.actualBonus never changes after
 * the first call, so chaining off it would silently DISCARD every
 * addition but the last whenever more than one market matches in the
 * same run. bonusSampler() always reflects whatever the previous call
 * in the chain (or the actualBonus-flat default, on the first call)
 * last set it to.
 *
 * tierLabels (parallel to tierValues, same rank index) accumulates onto
 * m.bonusNote across calls — comma-joined, since this function models a
 * bonus that can be earned more than once in the same run (a driver on
 * the podium in two different featured races, an artist winning two
 * Grammy categories), unlike rankIntoTierBonus's single note.
 */
function addTierBonus(models, probs, tierValues, tierLabels) {
  const contenders = models
    .filter((m) => typeof probs[m.id] === 'number')
    .slice()
    .sort((a, b) => probs[b.id] - probs[a.id]);
  const tierByPickId = {};
  const labelByPickId = {};
  contenders.forEach((m, idx) => {
    tierByPickId[m.id] = tierValues[idx] !== undefined ? tierValues[idx] : 0;
    if (tierLabels && tierLabels[idx]) labelByPickId[m.id] = tierLabels[idx];
  });
  return models.map((m) => {
    const addition = tierByPickId[m.id] !== undefined ? tierByPickId[m.id] : 0;
    const projected = m.bonusSampler() + addition;
    let note = m.bonusNote;
    if (addition > 0 && labelByPickId[m.id]) note = note ? (note + ', ' + labelByPickId[m.id]) : labelByPickId[m.id];
    return Object.assign({}, m, { bonusSampler: () => projected, bonusNote: note });
  });
}

/** Same accumulation idea as addTierBonus, but only the single most
 * likely pick in this market gets credit (no 2nd/3rd place tier) — for
 * an award category that has exactly one winner and no partial-credit
 * placement, like a Grammy category.
 *
 * fieldRanks (optional): the REAL field's rank for every nominee, drafted
 * or not (see matchMarketProbabilities) — don't give the tier to whichever
 * MATCHED pick has the best odds among the other matched picks if that
 * pick isn't actually the real favorite (fieldRanks[id] === 1). The real
 * favorite's own field rank, if matched, is always also rank 1 among the
 * matched subset (a subset's max can't exceed the whole field's max), so
 * this only ever SUPPRESSES the tier, never redirects it to someone else:
 * if fieldRanks says the top matched pick isn't actually #1, nobody here
 * is, so nobody gets it. User audit, caught live: Olivia Dean was shown
 * "Projected to win Song/Record of the Year" at 8.4%/22% real odds —
 * nobody drafted the real favorites (Ella Langley 56.3%/26.5%, RAYE
 * 31.25%) — and Matt Damon was shown "Projected to win Best Actor" at a
 * real 10%, while John Malkovich (58.95%, undrafted) is the real favorite.
 * Falls back to rank-among-matched only when fieldRanks gives no usable
 * field order at all (same fallback rankIntoTierBonus uses, for the same
 * reason: no winner-shaped questions were found in the matched event, not
 * that the real favorite was checked and ruled out).
 */
function addSingleWinnerTier(models, probs, tier, label, bankedByPickId, fieldRanks) {
  const hasFieldRanks = fieldRanks && Object.keys(fieldRanks).some((id) => typeof fieldRanks[id] === 'number');
  // A win replaces what this category already paid (its nomination, or the
  // win itself once settled), so only the difference is added.
  const contenders = models.filter((m) => typeof probs[m.id] === 'number').sort((a, b) => probs[b.id] - probs[a.id]);
  const top = contenders[0];
  const isRealFavorite = !!top && (!hasFieldRanks || fieldRanks[top.id] === 1);
  const banked = (top && isRealFavorite && bankedByPickId && bankedByPickId[top.id]) || 0;
  const tierValues = isRealFavorite ? [Math.max(0, tier - banked)] : [];
  return addTierBonus(models, probs, tierValues, label ? [label] : undefined);
}

/**
 * Combines a WIN-market ranking (only the single most likely pick gets
 * winTier) with a NOMINATION-market ranking (the top nomineeCount most
 * likely picks each get nomTier) into one pass. Takes the max across
 * actualBonus/winTier/nomTier per pick — not additive, since winning
 * implies having been nominated (CATEGORY_BONUS_RULES' win tier already
 * supersedes its own category's nomination tier), and a pick can't earn
 * a nomination-without-a-win AND a win in the same category at once.
 *
 * winFieldRanks/nomFieldRanks (optional, from matchMarketProbabilities —
 * nomFieldRanks needs opts.fieldShapeTest on that lookup, since a
 * nomination question never says "win"): rank against the REAL field
 * (every real nominee/contender, drafted or not), not just whichever
 * matched pick has the best odds among the OTHER matched picks. Verified
 * live (2026-12-28): Matt Damon was shown "Projected to win Best Actor"
 * at a real 10% — John Malkovich, 58.95% and undrafted, is the actual
 * favorite — and, separately, Ryan Gosling/Robert Pattinson/Pedro
 * Pascal/Timothée Chalamet were ALL shown "Projected Best Actor nominee"
 * simply because they were the only 4 drafted picks (plus Damon) to match
 * anything at all — "top nomineeCount of 5 matched picks" is "all 5 of
 * them" whenever 5 or fewer matched, regardless of whether their real
 * nomination odds (26.5%, 10.5%, 2.35%, 2.25%) actually put them in the
 * real top 5 (which that day only Damon, at 97.4%, genuinely was). Same
 * fix, same reasoning, as the Grammy/bracket field-rank mechanism; see
 * addSingleWinnerTier's comment for the general argument. Falls back to
 * rank-among-matched only when a given fieldRanks gives no usable field
 * order at all (no winner/nomination-shaped questions found).
 */
function combinedAwardTierBonus(models, winProbs, winTier, winLabel, winFieldRanks, nomProbs, nomTier, nomLabel, nomFieldRanks, nomineeCount) {
  const hasWinFieldRanks = winFieldRanks && Object.keys(winFieldRanks).some((id) => typeof winFieldRanks[id] === 'number');
  const winContenders = models.filter((m) => typeof winProbs[m.id] === 'number').slice().sort((a, b) => winProbs[b.id] - winProbs[a.id]);
  const winTop = winContenders[0];
  // The real favorite's own field rank, if matched, is always also rank 1
  // among the matched subset — so this only ever suppresses winnerPickId,
  // never redirects it to a different matched pick.
  const winnerPickId = (winTop && (!hasWinFieldRanks || winFieldRanks[winTop.id] === 1)) ? winTop.id : null;

  const hasNomFieldRanks = nomFieldRanks && Object.keys(nomFieldRanks).some((id) => typeof nomFieldRanks[id] === 'number');
  let nominatedIds;
  if (hasNomFieldRanks) {
    nominatedIds = new Set(models.filter((m) => typeof nomProbs[m.id] === 'number' && nomFieldRanks[m.id] <= nomineeCount).map((m) => m.id));
  } else {
    const nomContenders = models.filter((m) => typeof nomProbs[m.id] === 'number').slice().sort((a, b) => nomProbs[b.id] - nomProbs[a.id]);
    nominatedIds = new Set(nomContenders.slice(0, nomineeCount).map((m) => m.id));
  }

  return models.map((m) => {
    const winValue = m.id === winnerPickId ? winTier : 0;
    const nomValue = nominatedIds.has(m.id) ? nomTier : 0;
    const projected = Math.max(m.actualBonus, winValue, nomValue);
    let note = m.bonusNote;
    if (winValue > m.actualBonus && winValue >= nomValue) note = winLabel;
    else if (nomValue > m.actualBonus) note = nomLabel;
    return Object.assign({}, m, { bonusSampler: () => projected, bonusNote: note });
  });
}

/** Drops odds for picks that aren't nominated (keys of bankedByPickId). */
function onlyNominees(probs, bankedByPickId) {
  return Object.fromEntries(Object.entries(probs).filter(([id]) => id in bankedByPickId));
}

/** Pick id → points already paid for `awardLabel`, read from the bonus notes
 * update-entertainment.js writes ("Nominated Best Actor (Film) | ..."). Null
 * until any Actor or Actress pick has one, i.e. nominations aren't out. */
function leadOscarBanked(filmPicks, awardLabel) {
  const notes = filmPicks.map((p) => [p.id, String(p.bonus_note || '').split(' | ')]);
  if (!notes.some(([, ls]) => ls.some((l) => /^(Nominated|Won) Best /.test(l)))) return null;
  const banked = {};
  notes.forEach(([id, ls]) => ls.forEach((l) => {
    const m = l.match(/^(Nominated|Won) (.+?)(?: \(.*)?$/);
    if (m && m[2] === awardLabel) banked[id] = m[1] === 'Won' ? 10 : 3;
  }));
  return banked;
}

/**
 * Oscars (CATEGORY_BONUS_RULES.Actor/Actress): looks up the real "Best
 * X Winner" and "Best X Nominations" markets (awardLabel is "Best
 * Actor" or "Best Actress"), explicitly excluding the Supporting
 * category's own markets — verified live that a loose search for e.g.
 * "Best Actor Winner" also returns "Best Supporting Actor Winner", the
 * same class of cross-match already found and fixed for F1's
 * practice-lap vs podium markets. Only the LEAD track is modeled — a
 * pick who ends up nominated in Supporting instead (a different pair of
 * tiers in CATEGORY_BONUS_RULES) isn't covered; not verified live, not
 * guessed at blind. Oscar's Best Actor/Actress field is always exactly
 * 5 nominees, hence nomineeCount=5.
 *
 * SECOND, BIGGER cross-match found live (user flagged Jon Bernthal
 * projected to win Best Actor, which made no sense): excluding
 * "Supporting" wasn't enough on its own. A "Best Actor Winner" search
 * also returns six unrelated Golden Globes events (Drama, Limited
 * Series, Musical/Comedy, Television Drama, plus their Supporting
 * variants) — none of which say "supporting" in a way the old filter
 * would catch for the lead ones, so they sailed through. Bernthal isn't
 * in the real Oscars 2027: Best Actor Winner market at all (confirmed
 * live — 22 real nominees, no Bernthal), but he IS 41.55% to win
 * "Golden Globes 2027: Best Actor – Limited Series Winner", and
 * findMarketProbabilitiesForPicks took that as his match since it scans
 * every surviving event for a name hit. Confirmed the same leak exists
 * for "Best Actress Winner" (6 Golden Globes events) but NOT for either
 * "Nominations" search (Golden Globes runs no nomination markets, so
 * that search already came back Oscars-only). Fixed by requiring the
 * event title actually say "Oscar" in addition to excluding
 * "Supporting" — every real Oscars event here is literally titled
 * "Oscars 2027: ...", so this is a precise match, not a broadened guess.
 */
// leadBanked: null before nominations are out, else pick id → what the lead
// category has already paid each nominee (see leadOscarBanked). From then on
// only real nominees can be projected to win, and a win replaces the
// nomination's points.
// A nomination question never says "win" (WINNER_QUESTION_RE won't match
// it), and more than one can resolve Yes — scopes matchMarketProbabilities'
// fieldRanks to the real whole-field nomination order instead of its
// default winner-shaped one. See combinedAwardTierBonus's own comment for
// why this matters (verified live 2026-12-28).
function isNominationShaped(m) {
  const q = m.question || m.groupItemTitle || m.title || '';
  return m.active !== false && /\bnominat/i.test(q);
}

async function applyOscarBonus(models, pastDeadline, awardLabel, leadBanked) {
  const oscarEventOnly = (ev) => /oscar/i.test(ev.title || '') && !/supporting/i.test(ev.title || '');
  let winProbs = {}, winFieldRanks = {}, winReason = 'skipped:time_budget_exceeded';
  if (!pastDeadline()) {
    const picksWithVariants = models.map((m) => ({ id: m.id, nameVariants: [m.pickName] }));
    try {
      const lookup = await findMarketProbabilitiesForPicks(awardLabel + ' Winner', picksWithVariants, oscarEventOnly);
      winProbs = lookup.probs; winFieldRanks = lookup.fieldRanks; winReason = lookup.reason || 'matched';
    } catch (e) { winReason = 'exception:' + e.message; }
    await delay(150);
  }
  if (leadBanked) {
    return {
      models: addSingleWinnerTier(models, onlyNominees(winProbs, leadBanked), 10, 'Projected to win ' + awardLabel, leadBanked, winFieldRanks),
      sourceNoteSuffix: 'oscar_bonus(win:' + winReason + '|nom:announced)',
    };
  }

  let nomProbs = {}, nomFieldRanks = {}, nomReason = 'skipped:time_budget_exceeded';
  if (!pastDeadline()) {
    const picksWithVariants2 = models.map((m) => ({ id: m.id, nameVariants: [m.pickName] }));
    try {
      const lookup = await findMarketProbabilitiesForPicks(awardLabel + ' Nominations', picksWithVariants2, oscarEventOnly, { fieldShapeTest: isNominationShaped });
      nomProbs = lookup.probs; nomFieldRanks = lookup.fieldRanks; nomReason = lookup.reason || 'matched';
    } catch (e) { nomReason = 'exception:' + e.message; }
  }

  const updated = combinedAwardTierBonus(
    models,
    winProbs, 10, 'Projected to win ' + awardLabel, winFieldRanks,
    nomProbs, 3, 'Projected ' + awardLabel + ' nominee', nomFieldRanks,
    5
  );
  return { models: updated, sourceNoteSuffix: 'oscar_bonus(win:' + winReason + '|nom:' + nomReason + ')' };
}

/**
 * Grammys (CATEGORY_BONUS_RULES.Musician): tries each real Grammy
 * category market Polymarket actually lists — confirmed live via
 * Alexandria (Album/Song/Record of the Year, Best Rap Album, Best New
 * Artist; no Pop/Rock-album or nomination-only markets were found to
 * exist right now, so those tiers of CATEGORY_BONUS_RULES.Musician
 * aren't modeled — not guessed at blind). The "big three" (Album/Song/
 * Record of the Year) pay the 7-tier; Best Rap Album/Best New Artist
 * pay the 3-tier, matching "Best Song/Album Win" vs "Pop/Rock/Rap/New
 * Artist Win". Only the single most-likely winner in EACH market gets
 * that market's tier, added on top of whatever's already banked — an
 * artist can genuinely win more than one Grammy category in the same
 * ceremony, unlike a sports bracket's single champion.
 *
 * eventFilter, same idea as Oscar's oscarEventOnly: a loose full-text
 * search for e.g. "Best Rap Album Winner" has no guarantee of staying
 * inside the real ceremony's own events — confirmed live (via
 * Alexandria) that the real markets are titled "Grammys 2027: <Award>
 * Winner", so requiring "grammy" in the event title and excluding
 * "latin" (the Latin Grammys run their own parallel categories, e.g.
 * their own Album of the Year, which this search phrase could just as
 * easily surface) keeps this scoped the same way the Oscar lookup is
 * scoped to real Oscars events instead of Golden Globes ones. No live
 * cross-match was found for the current GRAMMY_MARKETS searches (each
 * one still returns exactly one event today), unlike the Oscar case —
 * this is the same defensive scoping Oscar needed only after a live
 * Golden Globes leak, added here before one is ever caught doing it.
 */
const GRAMMY_MARKETS = [
  { title: 'Album of the Year Winner', tier: 7 },
  { title: 'Song of the Year Winner', tier: 7 },
  { title: 'Record of the Year Winner', tier: 7 },
  { title: 'Best Rap Album Winner', tier: 3 },
  { title: 'Best New Artist Winner', tier: 3 },
];

function grammyEventOnly(ev) {
  return /grammy/i.test(ev.title || '') && !/latin/i.test(ev.title || '');
}

// grammyRows: the picks' music_grammys rows (points already in picks.bonus).
async function applyGrammyBonus(models, pastDeadline, grammyRows) {
  let current = models;
  const reasonParts = [];
  for (const market of GRAMMY_MARKETS) {
    if (pastDeadline()) { reasonParts.push(market.title + ':skipped:time_budget_exceeded'); break; }
    const picksWithVariants = current.map((m) => ({ id: m.id, nameVariants: [m.pickName] }));
    let lookup;
    try { lookup = await findMarketProbabilitiesForPicks(market.title, picksWithVariants, grammyEventOnly); }
    catch (e) { lookup = { probs: {}, reason: 'exception:' + e.message }; }
    const award = market.title.replace(/ Winner$/, '');
    const bankedByPickId = {};
    (grammyRows || []).forEach((g) => {
      if (String(g.category || '').toLowerCase().trim() === award.toLowerCase()) bankedByPickId[g.pick_id] = Number(g.pts) || 0;
    });
    // Rows exist once nominations are out: from then on only nominees can win.
    const probs = (grammyRows || []).length > 0 ? onlyNominees(lookup.probs, bankedByPickId) : lookup.probs;
    // addSingleWinnerTier now takes lookup.fieldRanks: don't credit the
    // win to whichever drafted artist merely has the best odds among the
    // OTHER drafted artists if they aren't the real field's favorite. See
    // its own comment for the live numbers that caught this (Olivia Dean
    // at 8.4%/22% real odds, shown as a certain winner because nobody
    // drafted Ella Langley or RAYE).
    current = addSingleWinnerTier(current, probs, market.tier, 'Projected to win ' + award, bankedByPickId, lookup.fieldRanks);
    reasonParts.push(market.title + ':' + (lookup.reason || 'matched'));
    await delay(150);
  }
  return { models: current, sourceNoteSuffix: 'grammy_bonus(' + reasonParts.join('|') + ')' };
}

/**
 * F1's real bonus rule (CATEGORY_BONUS_RULES.F1) pays out per-podium
 * finish across 4 SPECIFIC featured races (Australian, Miami, United
 * States, Las Vegas GPs) — 3/2/1 points for 1st/2nd/3rd in THAT race —
 * not a single season-championship market. A generic "wins the F1
 * championship" search (the previous attempt) modeled the wrong event
 * entirely and was removed rather than fixed in place; this models the
 * real rule instead.
 *
 * Tries each featured race's own market in calendar order. A race that's
 * already run won't have an active market anymore (Polymarket
 * resolves/closes it), so this naturally skips to whichever race(s) are
 * still open without needing to hardcode exact 2026 race dates — the
 * market's own active/closed state IS the "has this race happened yet"
 * signal. Whichever race(s) come back with live odds get their podium
 * tier ADDED on top of whatever's already banked from earlier races in
 * the season (see addTierBonus) — never replacing it, since this bonus
 * accumulates independently race by race, unlike the bracket sports.
 */
const F1_FEATURED_RACES = [
  { key: 'AUS', title: 'Australian Grand Prix', tierValues: [3, 2, 1] },
  { key: 'MIA', title: 'Miami Grand Prix', tierValues: [3, 2, 1] },
  { key: 'ATX', title: 'United States Grand Prix', tierValues: [3, 2, 1] },
  { key: 'LV', title: 'Las Vegas Grand Prix', tierValues: [3, 2, 1] },
];

async function applyF1FeaturedRaceBonus(models, pastDeadline) {
  let current = models;
  let anyOpenRace = false;
  let lastNote = 'no_featured_race_markets_open';
  for (const race of F1_FEATURED_RACES) {
    if (pastDeadline()) { lastNote = 'skipped:time_budget_exceeded'; break; }
    const picksWithVariants = current.map((m) => ({ id: m.id, nameVariants: [m.pickName] }));
    let lookup;
    try { lookup = await findMarketProbabilitiesForPicks(race.title, picksWithVariants); }
    catch (e) { lookup = { probs: {}, reason: 'exception:' + e.message }; }
    const matchedAny = Object.keys(lookup.probs).some((id) => lookup.probs[id] !== null);
    if (matchedAny) {
      const tierLabels = ['Projected 1st at the ' + race.title, 'Projected 2nd at the ' + race.title, 'Projected 3rd at the ' + race.title];
      current = addTierBonus(current, lookup.probs, race.tierValues, tierLabels);
      anyOpenRace = true;
      lastNote = race.key + ':matched';
    } else {
      lastNote = race.key + ':' + (lookup.reason || 'no_match');
    }
    await delay(150);
  }
  return {
    models: current,
    sourceNoteSuffix: 'f1_featured_race_bonus(' + (anyOpenRace ? lastNote : 'no_race_open,last=' + lastNote) + ')',
  };
}

// ═══════════════════════════════════════════════════════════════════════
// SUPABASE I/O
// ═══════════════════════════════════════════════════════════════════════

function isFieldLocked(locks, category, ownerName, field) {
  return !!(locks && locks[category + '|' + ownerName + '|' + field]);
}

async function upsertProjections(supabase, seasonYear, category, rows) {
  if (rows.length === 0) return 0;
  const payload = rows.map((r) => ({
    pick_id: r.id,
    season_year: seasonYear,
    category,
    projected_metric: r.projectedMetric ?? null,
    projected_base: r.projectedBase,
    projected_bonus_ev: r.projectedBonusEv,
    projected_total: r.projectedTotal,
    p10: r.p10, p50: r.p50, p90: r.p90,
    method: r.method, confidence: r.confidence,
    source_detail: r.sourceDetail || null,
    note: r.note || null,
    simulations: r.simulations || 0,
    computed_at: new Date().toISOString(),
  }));
  const { error } = await supabase.from('projections').upsert(payload, { onConflict: 'season_year,pick_id' });
  if (error) { console.error('  projections upsert error:', error.message); return 0; }
  return payload.length;
}

async function logRun(supabase, seasonYear, category, status, detail, startedAt) {
  await supabase.from('projection_runs').insert({
    season_year: seasonYear, category, status, detail: detail || {},
    started_at: startedAt, finished_at: new Date().toISOString(),
  });
}

// ═══════════════════════════════════════════════════════════════════════
// MAIN HANDLER
// ═══════════════════════════════════════════════════════════════════════

module.exports = async function handler(req, res) {
  const authHeader = req.headers['authorization'];
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret || authHeader !== 'Bearer ' + cronSecret) return res.status(401).json({ error: 'Unauthorized' });
  if (!SUPABASE_SERVICE_KEY) return res.status(500).json({ error: 'Missing SUPABASE_SERVICE_KEY env var' });

  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);
  console.log('Fantasy Life — Computing Season Projections...\n');

  const { data: season } = await supabase.from('seasons').select('year, locks, fy_start, fy_end').eq('status', 'active').single();
  if (!season) return res.status(200).json({ message: 'No active season found, skipping' });

  const seasonYear = season.year;
  const locks = season.locks || {};
  const fyStart = season.fy_start || `${seasonYear}-01-01`;
  const fyEnd = season.fy_end || `${seasonYear}-12-31`;

  const { data: membersArr } = await supabase.from('members').select('id, name');
  const ownerNameById = {};
  (membersArr || []).forEach((m) => { ownerNameById[m.id] = m.name; });

  const { data: allPicks, error: picksErr } = await supabase
    .from('picks').select('id, member_id, category, pick, base, bonus, bonus_note, total, metric, record')
    .eq('season_year', seasonYear);
  if (picksErr || !allPicks || allPicks.length === 0) {
    return res.status(200).json({ message: 'No picks found for season ' + seasonYear });
  }

  const picksByCategory = {};
  allPicks.forEach((p) => { (picksByCategory[p.category] = picksByCategory[p.category] || []).push(p); });

  // Real, already-collected data for Actor/Actress: each pick's own
  // already-scored films this season, specifically their RT scores — the
  // one genuine signal available for what an UNRELEASED film from the
  // same actor might score, since there's no public pre-release RT
  // forecast anywhere. Used to replace a flat guess with the actor's own
  // track record. See buildFilmModel.
  const filmPickIds = (picksByCategory['Actor'] || []).concat(picksByCategory['Actress'] || []).map((p) => p.id);
  const avgRtByPickId = {};
  if (filmPickIds.length > 0) {
    const { data: filmEntries } = await supabase
      .from('film_entries').select('pick_id, rotten_tom').in('pick_id', filmPickIds);
    const rtByPick = {};
    (filmEntries || []).forEach((f) => {
      const rt = Number(f.rotten_tom) || 0;
      if (rt <= 0) return; // 0 means "not yet scored/found", same convention update-entertainment.js uses — not a real RT of zero
      (rtByPick[f.pick_id] = rtByPick[f.pick_id] || []).push(rt);
    });
    Object.keys(rtByPick).forEach((pickId) => {
      const arr = rtByPick[pickId];
      avgRtByPickId[pickId] = arr.reduce((a, b) => a + b, 0) / arr.length;
    });
  }

  const results = {};
  const runStartedAt = Date.now();
  const pastDeadline = () => (Date.now() - runStartedAt) > RUN_BUDGET_MS;

  function withLocks(models, category) {
    return models.map((m) => Object.assign({}, m, {
      lockedBase: m.lockedBase ?? isFieldLocked(locks, category, m.ownerName, 'base'),
      lockedBonus: m.lockedBonus ?? isFieldLocked(locks, category, m.ownerName, 'bonus'),
      lockedMetric: m.lockedMetric ?? isFieldLocked(locks, category, m.ownerName, 'metric'),
      actualBase: m.actualBase ?? 0,
      actualBonus: m.actualBonus ?? 0,
    }));
  }

  async function runCategory(category, direction, buildModels, bonusConfig) {
    const startedAt = new Date().toISOString();
    const picks = picksByCategory[category] || [];
    if (picks.length === 0) { results[category] = { status: 'skipped', reason: 'no picks' }; await logRun(supabase, seasonYear, category, 'skipped', { reason: 'no picks' }, startedAt); return; }

    try {
      let models = await buildModels(picks);
      models = withLocks(models, category).map((m, idx) => {
        const actualBase = Number(picks[idx].base) || 0;
        const actualBonus = Number(picks[idx].bonus) || 0;
        return Object.assign({}, m, {
          actualBase, actualBonus,
          // Builders never implement a meaningful bonusSampler of their
          // own (they all set a `() => 0` placeholder) — this is the
          // real default, applied here because actualBonus isn't known
          // yet inside the builder functions. Holding bonus flat at
          // whatever's already recorded is correct for "nothing left to
          // model" (Golf, a settled Oscar/Grammy) AND for "partial
          // progress already banked, no further odds match found" —
          // it's never okay to default to zero and erase real points a
          // pick has already earned. Only replaced below when a live
          // odds match for the remaining top prize is found.
          bonusSampler: () => actualBonus,
          // Plain-English explanation of the projected bonus, surfaced on
          // the Scoreboard (projections.note) — set by whichever bonus
          // path below actually determines this pick's number; null when
          // nothing does (no bonus mechanism modeled for this category,
          // or no live match found).
          bonusNote: m.bonusNote || null,
        });
      });

      // Confidence should read "final" once nothing left in this category
      // can actually change the number — not "medium" forever, which is
      // what plain Monte Carlo confidence defaults to. User audit, caught
      // live: Golf and F1 picks already past "no majors/races remaining
      // this year" (their own sourceNote already says so — see
      // buildRankingPointsModel) were still shown "(medium confidence)",
      // and MLS stayed "medium" even once its own source_detail recorded
      // BOTH the regular season over AND every pick's bonus already
      // locked or decided. baseIsStatic reads the builder's own "static:"
      // convention generically (Golf/F1/MLS already use it for exactly
      // this — "nothing left to simulate") rather than hardcoding a list
      // of categories, so this only ever fires where a builder already
      // made that claim about itself.
      const baseIsStatic = models.length > 0 && models.every((m) => /^static:/.test(m.sourceNote || ''));
      // Whether the BONUS side is also fully decided (not just the base):
      // no bonus mechanism at all (Golf) counts as decided by definition;
      // a tierLadder bonus counts only once every pick is locked or
      // already decided (openModels.length === 0 below) — a live odds
      // match still being ranked into a projected slot is explicitly NOT
      // decided yet, even if the projection itself looks confident. A
      // 'custom' bonus (F1's featured races, but also Oscar/Grammy, which
      // must NOT be marked final just because they're still mid-ceremony)
      // only counts when its own config says so — see F1's registration
      // below (finalWhenBaseStatic): a season with 0 F1 races left this
      // year has, by construction, already run all 4 featured races too,
      // so there's nothing further for applyF1FeaturedRaceBonus itself to
      // confirm. Oscar/Grammy never set this, and their own base model
      // never reports "static:" either, so baseIsStatic is always false
      // for them regardless — belt and suspenders.
      let bonusFullyDecided = !bonusConfig;

      if (bonusConfig) {
        // A commissioner-locked bonus is final: simulateCategory already
        // holds its number flat (lockedBonus), so it must not take part in
        // an odds lookup either. Otherwise it still gets a misleading "X%
        // to win" note (Illinois showed "Lost in Final Four" next to "50%
        // projected to win NCAA Tournament"), and in the tier-ladder path
        // it would occupy a projected bracket slot a live pick should get.
        // Same for a pick whose real result already rules it out
        // (decidedPickIds, see cfpDecidedPickIds): it keeps what it banked.
        const decided = bonusConfig.decidedPickIds || new Set();
        const openModels = models.filter((m) => !m.lockedBonus && !decided.has(m.id));
        const picksWithVariants = openModels.map((m) => ({ id: m.id, nameVariants: nameVariants(m.pickName) }));
        const lookupOpts = { strictWinner: !!bonusConfig.strictWinner, targetYear: bonusConfig.targetYear || null };
        const skippedLookup = () => ({ probs: {}, reason: openModels.length === 0 ? 'skipped:all_bonuses_locked_or_decided' : 'skipped:time_budget_exceeded' });
        bonusFullyDecided = bonusConfig.kind === 'tierLadder' ? openModels.length === 0 : !!bonusConfig.finalWhenBaseStatic;

        if (bonusConfig.kind === 'tierLadder') {
          // Match on the PICKED TEAM/ATHLETE's name, never the league
          // member's — a championship market's outcome text says "Kansas
          // City Chiefs", never "LaRosa".
          let lookup = skippedLookup();
          if (openModels.length > 0 && !pastDeadline()) {
            try { lookup = await findMarketProbabilitiesForPicks(bonusConfig.titleKeyword, picksWithVariants, bonusConfig.eventFilter, lookupOpts); }
            catch (e) { lookup = { probs: {}, reason: 'exception:' + e.message }; }
          }
          // 'add': rank the drafted picks against each other and add on
          // top (F1's featured races, Grammys). 'addRanked': whole-field
          // bracket slot added on top of the banked total (Tennis's AO).
          // 'replace': whole-field bracket slot, max with banked (every
          // single-bracket league).
          models = bonusConfig.mode === 'add'
            ? addTierBonus(models, lookup.probs, bonusConfig.tierValues, bonusConfig.tierLabels)
            : rankIntoTierBonus(models, lookup.probs, bonusConfig.tierValues, bonusConfig.tierLabels, lookup.fieldRanks,
                { accumulate: bonusConfig.mode === 'addRanked' });
          models = models.map((m) => Object.assign({}, m, {
            sourceNote: m.sourceNote + '|bonus_tier_ladder(' + bonusConfig.tierValues.join('/') + ')|odds_lookup:' + (lookup.reason || 'matched'),
          }));
        } else if (bonusConfig.kind === 'custom') {
          const applied = await bonusConfig.apply(models, pastDeadline);
          models = applied.models.map((m) => Object.assign({}, m, {
            sourceNote: m.sourceNote + '|' + (applied.sourceNoteSuffix || 'custom_bonus'),
          }));
        }
      }

      // picks.length, NOT the league-wide member count — matches the exact
      // convention every real scoring cron uses (assignBasePointsWithTies
      // scales off how many picks exist IN THIS CATEGORY, which is
      // normally == total members but isn't guaranteed to be).
      const categoryIsFinal = baseIsStatic && bonusFullyDecided;
      const simResults = simulateCategory(models, picks.length, direction, N_SIMS, Math.random);
      const anyLowConfidence = models.some((m) => m.confidence === 'low');
      const rows = simResults.map((r) => {
        const model = models.find((m) => m.id === r.id);
        return Object.assign({}, r, {
          projectedMetric: round2(model.currentMetric), // the metric itself isn't simulated forward as a single number; base/total are
          method: 'monte_carlo',
          confidence: categoryIsFinal ? 'final' : (model.confidence || (anyLowConfidence ? 'low' : 'medium')),
          sourceDetail: model.sourceNote, note: model.bonusNote || null, simulations: N_SIMS,
        });
      });

      const written = await upsertProjections(supabase, seasonYear, category, rows);
      results[category] = { status: 'ok', written, total: picks.length };
      await logRun(supabase, seasonYear, category, 'ok', { written, total: picks.length }, startedAt);
    } catch (err) {
      console.error('  ' + category + ' projection failed:', err.message);
      results[category] = { status: 'error', error: err.message };
      await logRun(supabase, seasonYear, category, 'error', { error: err.message }, startedAt);
    }
  }

  async function runStatic(category, method, confidence, sourceDetail, note) {
    const startedAt = new Date().toISOString();
    const picks = picksByCategory[category] || [];
    if (picks.length === 0) { results[category] = { status: 'skipped', reason: 'no picks' }; await logRun(supabase, seasonYear, category, 'skipped', {}, startedAt); return; }
    const rows = picks.map((p) => ({
      id: p.id,
      projectedMetric: Number(p.metric) || null,
      projectedBase: Number(p.base) || 0,
      projectedBonusEv: Number(p.bonus) || 0,
      projectedTotal: Number(p.total) || 0,
      p10: null, p50: null, p90: null,
      method, confidence,
      sourceDetail: sourceDetail || (method === 'trend_only' ? 'stock_price_not_modeled_see_design_doc' : 'gdp_forecast_is_already_static'),
      note: note || null,
      simulations: 0,
    }));
    const written = await upsertProjections(supabase, seasonYear, category, rows);
    results[category] = { status: 'ok', written, total: picks.length };
    await logRun(supabase, seasonYear, category, 'ok', { written }, startedAt);
  }

  // ── Win%-based sports ──
  for (const league of ['NFL', 'NBA', 'MLB']) {
    if (!isSportBaseActive(league, seasonYear)) {
      // Real base-scoring cron (update-sports.js) is frozen this month —
      // the regular season is over, nothing left to simulate for BASE.
      // Hold the real actual values flat rather than keep
      // Monte-Carlo-projecting movement that cron would never actually
      // write. NOT labeled 'final', even though runCategory's own
      // categoryIsFinal mechanism exists now (see below): this shortcut
      // skips bonusConfigFor entirely, and isSportBaseActive going false
      // does NOT mean the real championship (the actual bonus) is over
      // too — review caught that MLB's "inactive" months (Oct onward)
      // overlap the World Series itself, and NFL's overlap the Super
      // Bowl's own month; same risk for NBA/the Finals. 'deterministic'
      // only claims "not modeled, mirrors the live value", which is
      // honest here even while a real bonus-deciding event is still live.
      await runStatic(league, 'static', 'deterministic', league.toLowerCase() + '_season_over_frozen', 'Season complete — locked');
      continue;
    }
    const bonusConfig = bonusConfigFor(league, seasonYear);
    await runCategory(league, 'desc', async (picks) => {
      const models = await buildWinPctModel(picks, league, seasonYear, locks, ownerNameById, pastDeadline);
      // NBA: bonusConfigFor returns null here because the bonus-deciding
      // event already happened (see bonusConfigFor's own comment) — note
      // that explicitly in source_detail, and give the Scoreboard a
      // plain-English note too (reverse-matched against the real
      // actualBonus value, since it's already decided rather than
      // projected — picks[idx].bonus is available here, m.actualBonus
      // isn't set yet at this point in the pipeline).
      return bonusConfig ? models : models.map((m, idx) => {
        const actualBonus = Number(picks[idx].bonus) || 0;
        const tierIdx = [10, 7, 5, 3, 2].indexOf(actualBonus);
        const lockedNote = tierIdx >= 0 ? (SPORT_TIER_LABELS_LOCKED[league] || [])[tierIdx] : null;
        return Object.assign({}, m, {
          sourceNote: m.sourceNote + '|bonus_locked:prior_season_already_decided',
          bonusNote: lockedNote,
        });
      });
    }, bonusConfig);
  }
  // ── Points-based sports ──
  for (const league of ['NHL', 'MLS']) {
    if (!isSportBaseActive(league, seasonYear)) {
      // Same reasoning as the Win%-based sports loop above: this
      // shortcut skips the real bonus odds lookup entirely, and
      // "base inactive" isn't proof the championship is also over.
      await runStatic(league, 'static', 'deterministic', league.toLowerCase() + '_season_over_frozen', 'Season complete — locked');
      continue;
    }
    const bonusConfig = bonusConfigFor(league, seasonYear);
    await runCategory(league, 'desc', async (picks) => {
      const models = await buildPointsRateModel(picks, league, seasonYear, ownerNameById);
      return bonusConfig ? models : models.map((m, idx) => {
        const actualBonus = Number(picks[idx].bonus) || 0;
        const tierIdx = [10, 7, 5, 3, 2].indexOf(actualBonus);
        const lockedNote = tierIdx >= 0 ? (SPORT_TIER_LABELS_LOCKED[league] || [])[tierIdx] : null;
        return Object.assign({}, m, {
          sourceNote: m.sourceNote + '|bonus_locked:prior_season_already_decided',
          bonusNote: lockedNote,
        });
      });
    }, bonusConfig);
  }
  // ── College (AP poll, not the same accumulation shape as pro sports) ──
  // Both bonuses are bracket-ranked like the pro sports (rankIntoTierBonus,
  // NCAAF_BRACKET / NCAAB_BRACKET): the most likely champion is projected
  // to win it (10), the next most likely to lose the title game (7), then
  // one slot per real team that exits in each earlier round. They used to
  // be on a single-market EV path (each pick's own title-win % x 10,
  // sampled per simulation), which spread fractional credit across the
  // whole field (e.g. 2.37 bonus for a 24% favorite) instead of modeling
  // a single champion and runner-up — per direct user instruction.
  // NCAAF's "1:Win Other Bowl" tier isn't projected: championship odds
  // say nothing about non-CFP bowl games, so a pick outside the projected
  // CFP field just keeps whatever bonus it has already banked.
  //
  // Search terms verified live 2026-11 to surface the actual title-winner
  // events ("NCAA Football: 2027 National Champion", "2027 Men's College
  // Basketball National Champion") — the old "College Football Playoff" /
  // "NCAA Tournament" queries only ever returned make-the-playoff,
  // make-the-title-game, #1-seed and Final Four markets. The men's and
  // women's basketball champion events come back from the same search, so
  // the women's event is filtered out explicitly.
  //
  // targetYear follows the league rule in update-college.js's
  // fetchTeamPostseasonGames comment: season Y's NCAAF bonus is the
  // 2026-27-style CFP decided in January Y+1; its NCAAB bonus is the March
  // Y tournament (the March Y+1 tournament belongs to season Y+1). That
  // means during the fall, the live NCAAB markets (for Y+1) are correctly
  // ignored for season Y — its tournament is already over. The March Y
  // event itself is closed by then and matchMarketProbabilities drops
  // closed events, so the lookup finds nothing and every NCAAB pick keeps
  // its real recorded bonus; the ladder only matters for a season whose
  // tournament is still ahead.
  const notWomens = (ev) => !/\bwomen'?s?\b|\bwnba\b/i.test(ev.title || '');
  //
  // Once the real CFP field is known, results beat odds: the market can
  // still list teams that missed the field, and ranking them handed out a
  // phantom first-round +2 (seen Dec 2026: Oregon, Ohio State, LSU).
  const ncaafPickIds = (picksByCategory['NCAAF'] || []).map((p) => p.id);
  let cfpDecided = new Set();
  if (ncaafPickIds.length > 0) {
    const { data, error } = await supabase
      .from('sport_rounds').select('pick_id, round_name, result').in('pick_id', ncaafPickIds);
    if (error) console.error('  NCAAF: sport_rounds read failed, projecting from odds alone:', error.message);
    else cfpDecided = cfpDecidedPickIds(ncaafPickIds, data, seasonYear, new Date());
  }
  await runCategory('NCAAF', 'desc', (picks) => buildCollegeRankingModel(picks, 'NCAAF', ownerNameById),
    { kind: 'tierLadder', titleKeyword: 'College Football National Champion', tierValues: NCAAF_BRACKET.tierValues,
      tierLabels: NCAAF_BRACKET.tierLabels, mode: 'replace', strictWinner: true, targetYear: seasonYear + 1, eventFilter: notWomens,
      decidedPickIds: cfpDecided });
  await runCategory('NCAAB', 'desc', (picks) => buildCollegeRankingModel(picks, 'NCAAB', ownerNameById),
    { kind: 'tierLadder', titleKeyword: 'NCAA Basketball Champion', tierValues: NCAAB_BRACKET.tierValues,
      tierLabels: NCAAB_BRACKET.tierLabels, mode: 'replace', strictWinner: true, targetYear: seasonYear, eventFilter: notWomens });
  // ── Individual-ranking sports ──
  // Tennis's bonus event is specifically the Australian Open — not "any
  // remaining Grand Slam this calendar year" (CATEGORY_METRICS.Tennis is
  // literally "Post Australian Open World Ranking Pts"; the category's
  // own freeze date in update-events.js is Jan 31, right after the AO
  // wraps). The old remainingEventsThisMonth('Tennis') gate read the
  // calendar-year-majors-remaining table instead, which goes to 0 every
  // September–December even though the AO — this category's actual
  // target event — hasn't happened yet and is still fully live to model.
  // Bracket-ranked the same as the pro sports' championships, using this
  // category's own real bonus ladder (CATEGORY_BONUS_RULES.Tennis).
  //
  // Tennis bonuses add up across the season's four majors (update-events.js
  // fetchTennisMajorBonus sums them), so the AO slot is added on top of
  // what the French Open, Wimbledon and US Open already banked, not maxed
  // against it. Once this season's AO has been scored (its breakdown row
  // reads anything but "Not yet played"), its points are already in the
  // banked total, so adding the market slot again would count it twice
  // (the AO market can stay open for a while after the final). Then, or if
  // the rows can't be read, fall back to 'replace', which never overstates.
  const tennisPickIds = (picksByCategory['Tennis'] || []).map((p) => p.id);
  let tennisAoRows = [];
  let tennisAoReadError = null;
  if (tennisPickIds.length > 0) {
    const { data, error } = await supabase
      .from('event_majors').select('pick_id, event_name, result').in('pick_id', tennisPickIds);
    tennisAoRows = data || [];
    tennisAoReadError = error || null;
  }
  await runCategory('Tennis', 'desc', (picks) => buildRankingPointsModel(picks, 'Tennis', ownerNameById, seasonYear, fyStart),
    { kind: 'tierLadder', titleKeyword: 'Australian Open', tierValues: TENNIS_AO_BRACKET.tierValues,
      tierLabels: TENNIS_AO_BRACKET.tierLabels, mode: tennisAoBonusMode(tennisAoRows, tennisAoReadError) });
  await runCategory('Golf', 'asc', (picks) => buildRankingPointsModel(picks, 'Golf', ownerNameById), null);
  // F1's real bonus rule (CATEGORY_BONUS_RULES.F1) is per-podium across 4
  // SPECIFIC featured races (AUS/MIA/ATX/LV) — modeled properly now via
  // applyF1FeaturedRaceBonus, which tries each race's own market and adds
  // whichever one(s) are still live on top of the already-banked total.
  await runCategory('F1', 'desc', (picks) => buildRankingPointsModel(picks, 'F1', ownerNameById, seasonYear, fyStart),
    // finalWhenBaseStatic: 0 F1 races remaining this calendar year (the
    // same table buildRankingPointsModel itself reads for "static:") means
    // every one of the season's 24 races, the 4 featured ones included,
    // has already run — nothing left for applyF1FeaturedRaceBonus to
    // still be waiting on. See runCategory's own comment on bonusFullyDecided.
    { kind: 'custom', apply: (models, pastDeadlineFn) => applyF1FeaturedRaceBonus(models, pastDeadlineFn), finalWhenBaseStatic: true });
  // ── Entertainment ──
  // Oscars 2027 Best Actor/Actress Winner + Nominations markets are
  // real and live (confirmed via Alexandria before writing this, same
  // as every other odds integration in this file) — replaces the old
  // generic "Academy Awards" EV search, which was too broad to
  // distinguish Best Actor from Best Supporting Actor and didn't model
  // nominations at all.
  const filmPicks = (picksByCategory.Actor || []).concat(picksByCategory.Actress || []);
  await runCategory('Actor', 'desc', (picks) => buildFilmModel(picks, fyEnd, ownerNameById, pastDeadline, avgRtByPickId),
    { kind: 'custom', apply: (models, pastDeadlineFn) => applyOscarBonus(models, pastDeadlineFn, 'Best Actor', leadOscarBanked(filmPicks, 'Best Actor')) });
  await runCategory('Actress', 'desc', (picks) => buildFilmModel(picks, fyEnd, ownerNameById, pastDeadline, avgRtByPickId),
    { kind: 'custom', apply: (models, pastDeadlineFn) => applyOscarBonus(models, pastDeadlineFn, 'Best Actress', leadOscarBanked(filmPicks, 'Best Actress')) });
  // ── Musician ──
  // A failed read throws inside runCategory, which logs it and keeps the
  // stored projection rather than writing one that double counts.
  const loadGrammyRows = async () => {
    const { data, error } = await supabase.from('music_grammys').select('pick_id, category, pts')
      .in('pick_id', (picksByCategory.Musician || []).map((p) => p.id));
    if (error) throw new Error('music_grammys read failed: ' + error.message);
    return data;
  };
  await runCategory('Musician', 'desc', (picks) => buildMusicianModel(picks, fyStart, fyEnd, ownerNameById),
    { kind: 'custom', apply: (models, pastDeadlineFn) => loadGrammyRows().then((rows) => applyGrammyBonus(models, pastDeadlineFn, rows)) });
  // ── Deterministic / explicitly-not-a-forecast categories ──
  await runStatic('Country', 'static', 'deterministic');
  // Stock used to be runStatic'd too (no variance of any kind — see
  // buildStockVolatilityModel's own comment for why that was the wrong
  // call). Now runs through the real Monte Carlo pipeline like every
  // other continuous category, with a real, zero-centered spread from
  // each pick's own historical volatility.
  await runCategory('Stock', 'desc', (picks) => buildStockVolatilityModel(picks, fyEnd, ownerNameById), null);

  console.log('\nDone!');
  return res.status(200).json({
    message: 'Projections computed',
    season: seasonYear,
    timestamp: new Date().toISOString(),
    simulationsPerCategory: N_SIMS,
    results,
  });
};

/**
 * Expands a bracket description into one tierValues/tierLabels entry per
 * real bracket SLOT: [[10, 1, 'Win'], [7, 1, 'Lose final'], [5, 2, 'Lose
 * semi']] → tierValues [10, 7, 5, 5]. Ranking picks into this mirrors how
 * many teams actually exit at each round (two semifinal losers, four
 * quarterfinal losers, ...) instead of one pick per tier.
 */
function bracketLadder(rounds) {
  const tierValues = [];
  const tierLabels = [];
  for (const [value, count, label] of rounds) {
    for (let i = 0; i < count; i++) { tierValues.push(value); tierLabels.push(label); }
  }
  return { tierValues, tierLabels };
}

// Each league's real bracket (CATEGORY_BONUS_RULES in
// src/constants/categories.js, slot counts from the current playoff
// formats and the round → tier mapping update-sports.js's PLAYOFF_ROUNDS
// actually scores). Labels are surfaced on the Scoreboard as
// projections.note.
//   NFL 14 teams: 6 Wild Card losers (2).
//   MLB 12 teams: 4 Wild Card Series losers (2).
//   NBA/NHL 16 teams: 8 first-round losers (2); NBA play-in losers score 0.
//   MLS 18 teams: 2 Wild Card + 8 Round One losers, both scored 2.
const SPORT_BRACKETS = {
  NFL: bracketLadder([
    [10, 1, 'Projected to win the Super Bowl'], [7, 1, 'Projected to lose the Super Bowl'],
    [5, 2, 'Projected to lose the Conference Championship'], [3, 4, 'Projected to lose in the Divisional Round'],
    [2, 6, 'Projected to lose in the Wild Card Round']]),
  MLB: bracketLadder([
    [10, 1, 'Projected to win the World Series'], [7, 1, 'Projected to lose the World Series'],
    [5, 2, 'Projected to lose the LCS'], [3, 4, 'Projected to lose the LDS'],
    [2, 4, 'Projected to lose the Wild Card round']]),
  NBA: bracketLadder([
    [10, 1, 'Projected to win the NBA Finals'], [7, 1, 'Projected to lose the NBA Finals'],
    [5, 2, 'Projected to lose the Conference Finals'], [3, 4, 'Projected to lose in Round 2'],
    [2, 8, 'Projected to lose in Round 1']]),
  NHL: bracketLadder([
    [10, 1, 'Projected to win the Stanley Cup'], [7, 1, 'Projected to lose the Stanley Cup Final'],
    [5, 2, 'Projected to lose the Conference Finals'], [3, 4, 'Projected to lose in Round 2'],
    [2, 8, 'Projected to lose in Round 1']]),
  MLS: bracketLadder([
    [10, 1, 'Projected to win the MLS Cup'], [7, 1, 'Projected to lose the MLS Cup Final'],
    [5, 2, 'Projected to lose the Conference Final'], [3, 4, 'Projected to lose in the Semifinal'],
    [2, 10, 'Projected to lose in Round 1 or the Wild Card']]),
};

const MLS_16_TEAM_BRACKET = bracketLadder([
  [10, 1, 'Projected to win the MLS Cup'], [7, 1, 'Projected to lose the MLS Cup Final'],
  [5, 2, 'Projected to lose the Conference Final'], [3, 4, 'Projected to lose in the Conference Semifinals'],
  [2, 8, 'Projected to lose in Round One']]);

// 12-team CFP: 4 first-round losers (2), 4 quarterfinal losers (3), 2
// semifinal losers (5). "1:Win Other Bowl" isn't projected (title odds say
// nothing about non-CFP bowls).
const NCAAF_BRACKET = bracketLadder([
  [10, 1, 'Projected to win the CFP National Championship'], [7, 1, 'Projected to lose the CFP National Championship'],
  [5, 2, 'Projected to lose in the CFP Semifinal'], [3, 4, 'Projected to lose in the CFP Quarterfinal'],
  [2, 4, 'Projected to lose in the CFP First Round']]);

// 68-team NCAA Tournament (CATEGORY_BONUS_RULES.NCAAB): Round of 32
// losers score 1; First Four and Round of 64 losers score 0.
const NCAAB_BRACKET = bracketLadder([
  [10, 1, 'Projected to win the NCAA Tournament'], [7, 1, 'Projected to lose the National Championship'],
  [5, 2, 'Projected to lose in the Final Four'], [3, 4, 'Projected to lose in the Elite Eight'],
  [2, 8, 'Projected to lose in the Sweet 16'], [1, 16, 'Projected to lose in the Round of 32']]);

// Australian Open (CATEGORY_BONUS_RULES.Tennis): champion 5, finalist 3,
// both semifinal losers 2.
const TENNIS_AO_BRACKET = bracketLadder([
  [5, 1, 'Projected to win the Australian Open'], [3, 1, 'Projected to lose the Australian Open Final'],
  [2, 2, 'Projected to lose in the Australian Open Semifinal']]);

// 'addRanked' while this season's Australian Open is still to be played,
// 'replace' once any pick's AO breakdown row (event_majors, written by
// update-events.js) shows a result, or when those rows couldn't be read.
// A row reading "Not yet played" (pendingMajorEvent) or with no result is
// unplayed; "Winner", "Runner-up", "Semifinal" or "Before SF" means the AO
// is over and already counted in the pick's banked bonus.
function tennisAoBonusMode(rows, readError) {
  if (readError) return 'replace';
  const isAoRow = (r) => /australian open|\baus open\b/i.test((r && r.event_name) || '');
  const isPlayed = (r) => {
    const result = String((r && r.result) || '').trim();
    return result !== '' && result !== '-' && !/^not yet played$/i.test(result);
  };
  return (rows || []).some((r) => isAoRow(r) && isPlayed(r)) ? 'replace' : 'addRanked';
}

// NCAAF picks whose CFP bonus can't change any more, from the round rows
// update-college.js writes (sport_rounds): teams that lost a CFP game, and
// teams that never made the field. A missing row only means "missed the
// field" once the first round is over. Before that, a team in the field
// without a bye has no row either, since rows are written after a game. The
// first round is always finished by Christmas Eve, and at least one pick must
// have a CFP row, so an empty table (cron down) never rules everyone out.
function cfpDecidedPickIds(pickIds, rows, seasonYear, now) {
  const cfpRows = (rows || []).filter((r) => /^CFP |^National Championship$/.test(r.round_name || ''));
  const inField = new Set(cfpRows.map((r) => r.pick_id));
  const fieldKnown = inField.size > 0 && now.getTime() >= Date.UTC(seasonYear, 11, 24);
  const lost = new Set(cfpRows.filter((r) => r.result === 'Lost').map((r) => r.pick_id));
  return new Set(pickIds.filter((id) => lost.has(id) || (fieldKnown && !inField.has(id))));
}

// Same ladder, past tense — for NBA/NHL's bonus-locked case, where the
// real outcome (from the PRECEDING season) is already known rather than
// projected. Reverse-matched against a pick's actualBonus value in the
// handler below (isSportBaseActive(league) branch).
const SPORT_TIER_LABELS_LOCKED = {
  NBA: ['Won the NBA Finals (already decided)', 'Lost the NBA Finals (already decided)', 'Lost the Conference Finals (already decided)', 'Lost in Round 2 (already decided)', 'Lost in Round 1 (already decided)'],
  NHL: ['Won the Stanley Cup (already decided)', 'Lost the Stanley Cup Final (already decided)', 'Lost the Conference Finals (already decided)', 'Lost in Round 2 (already decided)', 'Lost in Round 1 (already decided)'],
  MLS: ['Won the MLS Cup (already decided)', 'Lost the MLS Cup (already decided)', 'Lost in the Semifinals (already decided)', 'Lost in the Quarterfinals (already decided)', 'Lost in the First Round (already decided)'],
};

function bonusConfigFor(league, seasonYear, now) {
  // Each of these is a single-elimination bracket (CATEGORY_BONUS_RULES in
  // src/constants/categories.js): ONE champion (10), ONE runner-up (7),
  // two 5s, four 3s, then the first-round 2s (SPORT_BRACKETS). Ranked into
  // those slots by live championship odds (rankIntoTierBonus) rather than
  // each pick's own fractional win probability — see that function's own
  // comment for why.
  const CHAMPIONSHIP_TITLE = { NFL: 'Super Bowl', NBA: 'NBA Finals', MLB: 'World Series', NHL: 'Stanley Cup', MLS: 'MLS Cup' };
  // NBA/NHL: the bonus THIS pick can still earn isn't from a bracket
  // that's still being played out. Per update-sports.js's own FIX 4
  // comment, base scoring for NBA/NHL runs the NEW season (their
  // Oct–Feb activeMonths) while bonus comes from the PRECEDING season's
  // playoffs — always fully over by the time that new-season window
  // opens. Modeling fresh odds for a different, not-yet-run future
  // bracket and adding it on top of an already-settled bonus would be
  // actively wrong, not just redundant, so there's no odds lookup at all
  // while that window is open: the real recorded actual_bonus (whatever
  // the commissioner already has in the picks table) is the final
  // answer, same as a commissioner-locked field.
  // MLS works the same way from the 2028 season on.
  const bonusFromLastSeason = league === 'NBA' || league === 'NHL' || (league === 'MLS' && mlsSeason(seasonYear).extendBaseToOscarNight);
  if (bonusFromLastSeason && isSportBaseActive(league, seasonYear, now)) return null;
  const title = CHAMPIONSHIP_TITLE[league];
  if (!title) return null;
  // Which championship a season's bonus is scored on (AGENTS.md,
  // "Fantasy-year boundaries"): the postseason that finishes inside the
  // fantasy year (March Y → Oscar night Y+1). That's the Super Bowl played
  // in February Y+1 for NFL, and the same-calendar-year Finals / Stanley
  // Cup / World Series / MLS Cup for everyone else. Without this, e.g. a
  // 2026 season still active in March 2027 would rank its MLB picks by
  // 2027 World Series odds, and NBA/NHL in Jul–Sep would rank by the
  // following year's Finals/Cup.
  const targetYear = league === 'NFL' ? seasonYear + 1 : seasonYear;
  // From 2027 MLS has 16 playoff teams: 8 first-round losers, not 10.
  const bracket = league === 'MLS' && seasonYear >= 2027 ? MLS_16_TEAM_BRACKET : SPORT_BRACKETS[league];
  // strictWinner: these searches return plenty of non-winner events too
  // (confirmed live 2026-11: "World Series" leads with "Team to advance to
  // 2027 World Series"; "Stanley Cup" returns conference/division/advance
  // markets) — see matchMarketProbabilities.
  return {
    kind: 'tierLadder', titleKeyword: title, tierValues: bracket.tierValues, tierLabels: bracket.tierLabels, mode: 'replace',
    strictWinner: true, targetYear, eventFilter: (ev) => !/\bwomen'?s?\b|\bwnba\b/i.test(ev.title || ''),
  };
}

// Exported for local unit testing of the pure math core (see
// scripts/test-projections-math.js) — not used by the Vercel handler.
module.exports.__testing = { isSportBaseActive, bonusConfigFor, buildPointsRateModel, addSingleWinnerTier, combinedAwardTierBonus, isNominationShaped, onlyNominees, leadOscarBanked, rankIntoTierBonus, cfpDecidedPickIds, tennisAoBonusMode, TENNIS_AO_BRACKET, bracketLadder, rankToPoints, simulateCategory, percentile, sampleNormal, sampleBinomial, gaussian, matchMarketProbabilities, mentionsTeam, championshipYearsIn, nameVariants, stripPickPrefix, buildRankingPointsModel, tennisMajorsRemaining, fetchF1RacesRemaining, remainingEventsThisMonth, buildStockVolatilityModel, fetchDailyVolatility, tradingDaysRemaining };

// Run log + Health panel + failure alerts (api/_lib/cronRuns.js). Keep last:
// it wraps the export and keeps every helper attached to it above.
module.exports = require('../_lib/cronRuns').withRunLog('update-projections', module.exports);
