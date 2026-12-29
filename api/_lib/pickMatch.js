// Matching a pick's name (or stored ESPN id) to ESPN's teams and athletes.
// Moved here unchanged from the crons that score them, so the scoring crons
// and the game-day push (api/_lib/gameDay.js) resolve a pick the same way:
//   - Pro teams (NFL, NBA, NHL, MLB, MLS): was in api/cron/update-sports.js.
//   - College teams (NCAAF, NCAAB): was in api/cron/update-college.js. Kept
//     separate from the pro matcher on purpose: it matches exact names
//     first and only then a mascot substring, because a college pick is
//     often a school name that is a prefix of another school's.
//   - Athletes (Golf, Tennis, F1): the strict matcher from
//     api/cron/update-events.js. That file keeps its looser matchAthlete()
//     for base standings, where every pick is in the list.
// Lives under api/_lib/, so it doesn't count against the Hobby plan's
// 12-function cap (see AGENTS.md).

const { storedIdFor, namesAgree, normalizeName } = require('./externalIds');

// ── Pro teams ──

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

// FIX 1: Strip leading abbreviation prefix from pick names.
// Picks are stored as e.g. "LAL Lakers", "BOS Celtics", "TB Lightning", "KC Chiefs".
// ESPN returns team names without the prefix, so "LAL Lakers" must become "Lakers"
// before the contains/exact match can work.
function stripPickPrefix(pickName) {
  // Remove leading 2–4 uppercase letters followed by a space: "LAL ", "BOS ", "TB ", "KC "
  return (pickName || '').trim().replace(/^[A-Z]{2,4}\s+/, '');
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

// ── College teams ──

// Pick name → ESPN's own naming. ESPN calls Connecticut "UConn" in every
// field (location, nickname, abbreviation "CONN"), so the dropdown's
// "Connecticut" never matched anything and scored as Unranked even while
// UConn sat at #3 in the AP poll. update-projections.js already carried
// this same alias for its Kalshi/Polymarket lookups.
const COLLEGE_NAME_ALIASES = { 'Connecticut': 'UConn', 'Ole Miss': 'Mississippi', 'SMU': 'SMU Mustangs', 'LSU': 'LSU Tigers', 'UCLA': 'UCLA Bruins', 'USC': 'USC Trojans', 'BYU': 'BYU Cougars', 'TCU': 'TCU Horned Frogs' };

// Exact matches on every name field for every term first, THEN a
// mascot-substring fallback. Order matters because the rankings list holds
// only ~25 teams: a substring check against the full displayName would let
// an unranked "Texas" or "Michigan" pick grab "Texas Tech Red Raiders" /
// "Michigan State Spartans", and running it before trying the alias'
// sibling term let "Ole Miss" → "Mississippi" grab "Mississippi State".
function matchCollegeTeam(pickName, espnTeams) {
 var pick = pickName.trim(), alias = COLLEGE_NAME_ALIASES[pick], terms = alias ? [alias, pick] : [pick];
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
 if (team && (namesAgree(pick.pick, [team.displayName, team.location, team.nickname]) || matchCollegeTeam(pick.pick, list) === team)) return team;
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
 var pick = pickName.trim(), terms = COLLEGE_NAME_ALIASES[pick] ? [COLLEGE_NAME_ALIASES[pick], pick] : [pick];
 return terms.some(function (term) {
  var n = normalizeName(term);
  var field = ['displayName', 'location'].find(function (f) { return normalizeName(team[f]) === n; });
  if (!field) return false;
  return teams.filter(function (t) { return normalizeName(t[field]) === n; }).length === 1;
 });
}

// ── Athletes (Golf, Tennis, F1) ──

const ATHLETE_NAME_ALIASES = { 'Ludvig Åberg': 'Aberg', 'Ludvig Aberg': 'Aberg' };

/**
 * Strips diacritics / accent marks and lowercases.
 * e.g. "Ludvig Åberg" → "ludvig aberg"
 *      "Nicolai Højgaard" → "nicolai hojgaard"
 */
function normalizeStr(s) {
  return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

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
  var pick = pickName.trim(), alias = ATHLETE_NAME_ALIASES[pick], terms = alias ? [alias, pick] : [pick];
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

module.exports = {
  NAME_ALIASES,
  stripPickPrefix,
  foldName,
  matchTerms,
  matchTeam,
  isExactTeamMatch,
  teamAgreesWithPick,
  resolveTeamForPick,
  COLLEGE_NAME_ALIASES,
  matchCollegeTeam,
  resolveCollegeTeamById,
  isExactCollegeMatch,
  ATHLETE_NAME_ALIASES,
  normalizeStr,
  matchAthleteStrict,
};
