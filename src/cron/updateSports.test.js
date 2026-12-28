/**
 * @jest-environment node
 */
// Fixture-based tests for the pure scoring logic in api/cron/update-sports.js.
// No network: global.fetch is replaced with a stub that serves the saved
// ESPN-shaped JSON in ./fixtures, so the real parsing code
// (fetchESPNStandings → parseEntry, fetchTeamPostseasonGames) runs against it.
// Fixtures are hand-built in ESPN's response shape (standings
// children → standings.entries → {team, stats}; team schedule events →
// competitions[0].{notes, status, competitors}), trimmed to a few teams.

const sports = require('../../api/cron/update-sports');

const {
  matchTeam,
  isExactTeamMatch,
  resolveTeamForPick,
  stripPickPrefix,
  NAME_ALIASES,
  parseEntry,
  assignBasePointsWithTies,
  PLAYOFF_ROUNDS,
  classifyRound,
  computePlayoffTier,
  buildPlayoffRoundRows,
  fetchESPNStandings,
  fetchTeamPostseasonGames,
  ESPN_LEAGUES,
} = sports;

const nbaStandings = require('./fixtures/espn-nba-standings.json');
const mlsStandings = require('./fixtures/espn-mls-standings.json');
const celticsPostseason = require('./fixtures/espn-nba-celtics-postseason.json');
const crewSchedule = require('./fixtures/espn-mls-crew-schedule.json');

function stubFetch(body, { ok = true } = {}) {
  const fn = jest.fn(async () => ({ ok, status: ok ? 200 : 500, json: async () => body }));
  global.fetch = fn;
  return fn;
}

let realFetch;
beforeEach(() => {
  realFetch = global.fetch;
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  global.fetch = realFetch;
  jest.restoreAllMocks();
});

test('module keeps the cron handler as its default export', () => {
  expect(typeof sports).toBe('function');
  expect(sports.length).toBe(2); // (req, res)
});

describe('fetchESPNStandings / parseEntry (ESPN standings fixture)', () => {
  test('flattens conference children and reads win% + record for NBA', async () => {
    stubFetch(nbaStandings);
    const teams = await fetchESPNStandings('NBA', ESPN_LEAGUES.NBA);
    expect(teams).toHaveLength(11);
    const celtics = teams.find((t) => t.abbreviation === 'BOS');
    expect(celtics).toMatchObject({
      id: '2', teamName: 'Celtics', displayName: 'Boston Celtics', location: 'Boston', record: '15-5', metric: 0.75,
    });
  });

  test('FIX 5/6: MLS points come from the lowercase "pts" stat and record is W-D-L · X pts', async () => {
    stubFetch(mlsStandings);
    const teams = await fetchESPNStandings('MLS', ESPN_LEAGUES.MLS);
    const union = teams.find((t) => t.abbreviation === 'PHI');
    expect(union.metric).toBe(66);
    expect(union.record).toBe('20-6-8 · 66 pts');
  });

  test('NHL points metric records "X pts" without W-D-L', () => {
    const entry = { team: { id: '1', name: 'Bruins', displayName: 'Boston Bruins', abbreviation: 'BOS', location: 'Boston' }, stats: [{ name: 'points', abbreviation: 'PTS', value: 41 }] };
    expect(parseEntry(entry, ESPN_LEAGUES.NHL)).toMatchObject({ metric: 41, record: '41 pts' });
  });

  test('returns null (not an empty list) on a non-OK response', async () => {
    stubFetch({}, { ok: false });
    expect(await fetchESPNStandings('NBA', ESPN_LEAGUES.NBA)).toBeNull();
  });
});

describe('matchTeam (update-sports.js)', () => {
  let nba;
  let mls;
  beforeAll(async () => {
    global.fetch = async () => ({ ok: true, json: async () => nbaStandings });
    nba = await fetchESPNStandings('NBA', ESPN_LEAGUES.NBA);
    global.fetch = async () => ({ ok: true, json: async () => mlsStandings });
    mls = await fetchESPNStandings('MLS', ESPN_LEAGUES.MLS);
  });

  test('FIX 1: strips the 2–4 letter uppercase prefix from stored picks', () => {
    expect(stripPickPrefix('LAL Lakers')).toBe('Lakers');
    expect(stripPickPrefix('TB Lightning')).toBe('Lightning');
    expect(stripPickPrefix('POR Trail Blazers')).toBe('Trail Blazers');
    expect(stripPickPrefix('  KC Chiefs ')).toBe('Chiefs');
    // Not a prefix: mixed case, punctuation, or no trailing word.
    expect(stripPickPrefix('LAFC')).toBe('LAFC');
    expect(stripPickPrefix('D.C. United')).toBe('D.C. United');
    expect(stripPickPrefix('Sporting KC')).toBe('Sporting KC');
  });

  test.each([
    ['LAL Lakers', 'Los Angeles Lakers'],
    ['LAC Clippers', 'LA Clippers'],
    ['BOS Celtics', 'Boston Celtics'],
    ['NY Knicks', 'New York Knicks'],
    ['BKN Nets', 'Brooklyn Nets'],
    ['PHI 76ers', 'Philadelphia 76ers'],
    ['POR Trail Blazers', 'Portland Trail Blazers'],
    ['OKC Thunder', 'Oklahoma City Thunder'],
    ['MIN Timberwolves', 'Minnesota Timberwolves'],
    ['T-Wolves', 'Minnesota Timberwolves'], // NAME_ALIASES
    ['Lakers', 'Los Angeles Lakers'], // already unprefixed
  ])('NBA pick %p → %p', (pick, expected) => {
    expect(matchTeam(pick, nba)?.displayName).toBe(expected);
  });

  test.each([
    ['Atlanta United', 'Atlanta United FC'],
    ['Chicago Fire', 'Chicago Fire FC'], // FIX 7 alias
    ['Cincinnati', 'FC Cincinnati'], // FIX 7 alias
    ['Columbus Crew', 'Columbus Crew'],
    ['D.C. United', 'D.C. United'], // must NOT fall through to Atlanta United
    ['Dallas', 'FC Dallas'],
    ['LA Galaxy', 'LA Galaxy'],
    ['LAFC', 'LAFC'],
    ['NYCFC', 'New York City FC'], // FIX 2 alias
    ['NY Red Bulls', 'New York Red Bulls'], // FIX 7 alias (prefix strip alone gives "Red Bulls")
    ['Orlando City', 'Orlando City SC'],
    ['Philadelphia Union', 'Philadelphia Union'],
    ['Seattle Sounders', 'Seattle Sounders FC'], // FIX 7 alias
    ['St. Louis CITY', 'St. Louis CITY SC'],
    ['SD FC', 'San Diego FC'], // FIX 2 alias
    ['Vancouver', 'Vancouver Whitecaps'],
  ])('MLS pick %p → %p', (pick, expected) => {
    expect(matchTeam(pick, mls)?.displayName).toBe(expected);
  });

  test('aliases point at names that actually exist in the fixtures they cover', () => {
    expect(NAME_ALIASES['T-Wolves']).toBe('Timberwolves');
    expect(NAME_ALIASES.NYCFC).toBe('New York City');
  });

  test('near misses return null instead of grabbing a wrong team', () => {
    // Teams not in this standings list at all.
    expect(matchTeam('CHI Bulls', nba)).toBeNull();
    expect(matchTeam('GS Warriors', nba)).toBeNull();
    expect(matchTeam('Heatwave', nba)).toBeNull();
    // A pick that only shares a city with a listed team.
    expect(matchTeam('Austin FC', mls)).toBeNull();
    expect(matchTeam('Houston Dynamo', mls)).toBeNull();
    expect(matchTeam('', [])).toBeNull();
  });

  test('a city shared by two clubs resolves to the right one', () => {
    expect(matchTeam('LAL Lakers', nba).abbreviation).toBe('LAL');
    expect(matchTeam('LAC Clippers', nba).abbreviation).toBe('LAC');
    expect(matchTeam('NY Red Bulls', mls).abbreviation).toBe('RBNY');
    expect(matchTeam('NYCFC', mls).abbreviation).toBe('NYC');
  });

  // Draft dropdown names ESPN spells differently (roadmap 6b; were
  // test.todo until the matcher fix landed).
  test('MLS "Sporting KC" matches "Sporting Kansas City" (alias)', () => {
    expect(matchTeam('Sporting KC', mls)?.displayName).toBe('Sporting Kansas City');
  });
  test('MLS "Montreal" matches "CF Montréal" (accent folding)', () => {
    expect(matchTeam('Montreal', mls)?.displayName).toBe('CF Montr\u00e9al');
    expect(matchTeam('Montréal', mls)?.displayName).toBe('CF Montr\u00e9al');
  });
  test('MLB "ARI D-backs" matches "Arizona Diamondbacks" (alias after prefix strip)', () => {
    const mlb = [
      { id: '29', teamName: 'Diamondbacks', displayName: 'Arizona Diamondbacks', abbreviation: 'ARI', location: 'Arizona' },
      { id: '15', teamName: 'Braves', displayName: 'Atlanta Braves', abbreviation: 'ATL', location: 'Atlanta' },
    ];
    expect(matchTeam('ARI D-backs', mlb)?.displayName).toBe('Arizona Diamondbacks');
    expect(matchTeam('ATL Braves', mlb)?.displayName).toBe('Atlanta Braves');
  });
});

describe('resolveTeamForPick (stored espn_team ids, roadmap 6b)', () => {
  let mls;
  beforeAll(async () => {
    global.fetch = async () => ({ ok: true, json: async () => mlsStandings });
    mls = await fetchESPNStandings('MLS', ESPN_LEAGUES.MLS);
  });
  const idOf = (name) => mls.find((t) => t.displayName === name).id;

  test('uses the stored id when it agrees with the pick name', () => {
    const pick = { pick: 'Sporting Kansas City', external_id: idOf('Sporting Kansas City'), external_source: 'espn_team' };
    const r = resolveTeamForPick(pick, mls, 'MLS');
    expect(r.via).toBe('id');
    expect(r.team.displayName).toBe('Sporting Kansas City');
  });

  test('an id for a different team than the pick names falls back to the name', () => {
    const pick = { pick: 'LA Galaxy', external_id: idOf('LAFC'), external_source: 'espn_team' };
    const r = resolveTeamForPick(pick, mls, 'MLS');
    expect(r.via).toBe('name');
    expect(r.team.displayName).toBe('LA Galaxy');
    expect(console.warn).toHaveBeenCalled();
  });

  test('a stale id after a Settings rename to a shared substring is rejected (Codex P2)', () => {
    // "New York Red Bulls" renamed to "New York": the Red Bulls id stays, but
    // the full list resolves "New York" to NYCFC, so the id isn't trusted.
    const pick = { pick: 'New York', external_id: idOf('New York Red Bulls'), external_source: 'espn_team' };
    const r = resolveTeamForPick(pick, mls, 'MLS');
    expect(r.via).toBe('name');
    expect(r.team.displayName).toBe(matchTeam('New York', mls).displayName);
    expect(r.team.displayName).not.toBe('New York Red Bulls');
  });

  test('an alias pick still agrees with its id through the full-list matcher', () => {
    const pick = { pick: 'Sporting KC', external_id: idOf('Sporting Kansas City'), external_source: 'espn_team' };
    expect(resolveTeamForPick(pick, mls, 'MLS').via).toBe('id');
  });

  test('an id not in this league falls back to the name; other sources are ignored', () => {
    expect(resolveTeamForPick({ pick: 'LAFC', external_id: '999999', external_source: 'espn_team' }, mls, 'MLS').via).toBe('name');
    expect(resolveTeamForPick({ pick: 'LAFC', external_id: idOf('LA Galaxy'), external_source: 'ticker' }, mls, 'MLS').team.displayName).toBe('LAFC');
  });

  test('no id and no name match → null, never a guess', () => {
    expect(resolveTeamForPick({ pick: 'Austin FC' }, mls, 'MLS')).toEqual({ team: null, via: null, exact: false });
  });

  test('isExactTeamMatch: only full-name or short-name equality counts toward backfill', () => {
    expect(isExactTeamMatch('LA Galaxy', matchTeam('LA Galaxy', mls), mls)).toBe(true);
    expect(isExactTeamMatch('Sporting KC', matchTeam('Sporting KC', mls), mls)).toBe(true); // via alias
    expect(isExactTeamMatch('Dallas', matchTeam('Dallas', mls), mls)).toBe(false); // location match
    expect(isExactTeamMatch('Montreal', matchTeam('Montreal', mls), mls)).toBe(false); // substring match
    expect(isExactTeamMatch('Austin FC', null, mls)).toBe(false);
  });
});

describe('assignBasePointsWithTies (FIX 3 tie averaging)', () => {
  test('no ties: 12 → 1 by rank', () => {
    const picks = Array.from({ length: 12 }, (_, i) => ({ owner: `m${i}`, metric: 100 - i }));
    const out = assignBasePointsWithTies(picks, 12);
    expect(out.map((p) => p.newBase)).toEqual([12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1]);
  });

  test('3-way tie for 2nd–4th of 12 averages to 10 each (the FIX 3 example)', () => {
    const picks = [
      { owner: 'a', metric: 0.8 },
      { owner: 'b', metric: 0.7 },
      { owner: 'c', metric: 0.7 },
      { owner: 'd', metric: 0.7 },
      { owner: 'e', metric: 0.5 },
    ];
    const out = assignBasePointsWithTies(picks, 12);
    expect(out.map((p) => [p.owner, p.newBase])).toEqual([
      ['a', 12], ['b', 10], ['c', 10], ['d', 10], ['e', 8],
    ]);
  });

  test('ties are order-independent and sort input descending by metric', () => {
    const out = assignBasePointsWithTies([
      { owner: 'low', metric: 0.3 },
      { owner: 'x', metric: 0.6 },
      { owner: 'top', metric: 0.9 },
      { owner: 'y', metric: 0.6 },
    ], 12);
    const by = Object.fromEntries(out.map((p) => [p.owner, p.newBase]));
    expect(by).toEqual({ top: 12, x: 10.5, y: 10.5, low: 9 });
  });

  test('end-to-end from the NBA standings fixture: tied win% share points', async () => {
    stubFetch(nbaStandings);
    const teams = await fetchESPNStandings('NBA', ESPN_LEAGUES.NBA);
    const picks = ['OKC Thunder', 'BOS Celtics', 'NY Knicks', 'LAL Lakers', 'MIA Heat', 'MIN Timberwolves', 'PHI 76ers', 'LAC Clippers'];
    const matched = picks.map((p) => ({ pick: p, metric: matchTeam(p, teams).metric }));
    const by = Object.fromEntries(assignBasePointsWithTies(matched, 12).map((p) => [p.pick, p.newBase]));
    expect(by['OKC Thunder']).toBe(12); // .900
    expect(by['BOS Celtics']).toBe(11); // .750
    expect(by['NY Knicks']).toBe(9.5); // .700 tie for 3rd–4th
    expect(by['LAL Lakers']).toBe(9.5);
    expect(by['MIA Heat']).toBe(7.5); // .600 tie for 5th–6th
    expect(by['MIN Timberwolves']).toBe(7.5);
    expect(by['PHI 76ers']).toBe(5.5); // .500 tie for 7th–8th
    expect(by['LAC Clippers']).toBe(5.5);
    // Total points handed out is unchanged by tie averaging.
    expect(Object.values(by).reduce((a, b) => a + b, 0)).toBe(12 + 11 + 10 + 9 + 8 + 7 + 6 + 5);
  });

  test('empty input returns empty', () => {
    expect(assignBasePointsWithTies([], 12)).toEqual([]);
  });
});

describe('classifyRound (PLAYOFF_ROUNDS keyword matching)', () => {
  const label = (text, league) => classifyRound(text, PLAYOFF_ROUNDS[league])?.round.label ?? null;

  test.each([
    ['AFC Wild Card Playoffs', 'NFL', 'Wild Card'],
    ['NFC Divisional Playoffs', 'NFL', 'Divisional'],
    ['AFC Championship | AFC Conference Championship', 'NFL', 'Conference Championship'],
    ['Super Bowl LXI', 'NFL', 'Super Bowl'],
    ['East First Round - Game 3', 'NBA', 'First Round'],
    ['East Semifinals - Game 2', 'NBA', 'Conference Semifinals'],
    ['West Conference Finals - Game 1', 'NBA', 'Conference Finals'],
    ['NBA Finals - Game 7', 'NBA', 'NBA Finals'],
    ['East 1st Round | First Round - Game 1', 'NHL', 'First Round'],
    ['Second Round - Game 4', 'NHL', 'Second Round'],
    ['Stanley Cup Final - Game 6', 'NHL', 'Stanley Cup Final'],
    ['AL Wild Card Game 2', 'MLB', 'Wild Card'],
    ['American League Division Series - Game 1', 'MLB', 'Division Series'],
    ['NL Championship | National League Championship Series - Game 5', 'MLB', 'League Championship Series'],
    ['World Series - Game 4', 'MLB', 'World Series'],
    ['Eastern Conference Playoffs - Round One', 'MLS', 'Round One'],
    ['Eastern Conference Playoffs - Semifinals', 'MLS', 'Conference Semifinals'], // FIX 10
    ['Western Conference Final', 'MLS', 'Conference Final'],
    ['MLS Cup 2026', 'MLS', 'MLS Cup'],
  ])('%p (%s) → %p', (text, league, expected) => {
    expect(label(text, league)).toBe(expected);
  });

  test('"Conference Semifinals" never classifies as Conference Finals', () => {
    expect(label('Eastern Conference Semifinals - Game 1', 'NBA')).toBe('Conference Semifinals');
    expect(label('Eastern Conference Semifinal', 'MLS')).toBe('Conference Semifinals');
  });

  test('the most advanced round wins when text mentions more than one', () => {
    // A Super Bowl recap that also names the conference title game.
    expect(label('Super Bowl LXI | AFC Conference Championship winner', 'NFL')).toBe('Super Bowl');
  });

  test('unrecognized or missing text returns null (never a guess)', () => {
    expect(classifyRound('Regular Season', PLAYOFF_ROUNDS.NBA)).toBeNull();
    expect(classifyRound('', PLAYOFF_ROUNDS.NFL)).toBeNull();
    expect(classifyRound(undefined, PLAYOFF_ROUNDS.MLB)).toBeNull();
    expect(classifyRound('Play-In Tournament', PLAYOFF_ROUNDS.NBA)).toBeNull();
  });
});

describe('computePlayoffTier / buildPlayoffRoundRows (ESPN team schedule fixtures)', () => {
  test('NBA: won round 1 4-1, up 3-1 in round 2 → tier 3, "series live", rows match', async () => {
    const fetchFn = stubFetch(celticsPostseason);
    const all = await fetchTeamPostseasonGames('basketball', 'nba', '2');
    expect(fetchFn.mock.calls[0][0]).toContain('/teams/2/schedule?seasontype=3');
    const games = all.filter((g) => g.completed);
    expect(games).toHaveLength(9);

    const tier = computePlayoffTier(games, PLAYOFF_ROUNDS.NBA);
    expect(tier).toEqual({ tier: 3, label: 'Conference Semifinals — series live' });

    const rows = buildPlayoffRoundRows(games, PLAYOFF_ROUNDS.NBA, tier, all);
    expect(rows).toEqual([
      { round_name: 'First Round', opponent: 'd. Miami Heat', result: 'Won', series: '4-1', pts: 0, note: null },
      { round_name: 'Conference Semifinals', opponent: 'New York Knicks', result: '—', series: '3-1', pts: 3, note: null },
    ]);
    // The breakdown total always equals the bonus tier.
    expect(rows.reduce((a, r) => a + r.pts, 0)).toBe(tier.tier);
  });

  test('NBA: eliminated after 4 losses → "Lost" at that round\'s loseTier', async () => {
    stubFetch(celticsPostseason);
    const games = (await fetchTeamPostseasonGames('basketball', 'nba', '2')).filter((g) => g.completed);
    const knicksWinOut = [...games.slice(0, 5), ...games.slice(5).map((g) => ({ ...g, won: false }))];
    expect(computePlayoffTier(knicksWinOut, PLAYOFF_ROUNDS.NBA)).toEqual({ tier: 3, label: 'Lost Conference Semifinals' });
  });

  test('winning the final round earns winTier', () => {
    const games = [{ text: 'NBA Finals - Game 4', won: true }, { text: 'NBA Finals - Game 5', won: true }, { text: 'NBA Finals - Game 6', won: true }, { text: 'NBA Finals - Game 7', won: true }];
    expect(computePlayoffTier(games, PLAYOFF_ROUNDS.NBA)).toEqual({ tier: 10, label: 'Won NBA Finals' });
    const sb = [{ text: 'Super Bowl LXI', won: false }];
    expect(computePlayoffTier(sb, PLAYOFF_ROUNDS.NFL)).toEqual({ tier: 7, label: 'Lost Super Bowl' });
  });

  test('MLS: soccer schedule drops regular-season events by seasonType.id; 2-0 sweep reads "advancing"', async () => {
    const fetchFn = stubFetch(crewSchedule);
    const all = await fetchTeamPostseasonGames('soccer', 'usa.1', '183');
    expect(fetchFn.mock.calls[0][0]).not.toContain('seasontype'); // FIX 10
    expect(all).toHaveLength(3); // the seasonType.id "1" regular-season game is excluded
    const games = all.filter((g) => g.completed);
    const tier = computePlayoffTier(games, PLAYOFF_ROUNDS.MLS);
    expect(tier).toEqual({ tier: 2, label: 'Won Round One — advancing' }); // FIX 11: not "Lost Round One"
    expect(buildPlayoffRoundRows(games, PLAYOFF_ROUNDS.MLS, tier, all)).toEqual([
      { round_name: 'Round One', opponent: 'd. FC Cincinnati', result: 'Won', series: '2-0', pts: 2, note: null },
    ]);
  });

  test('FIX 12: qualified but no game played yet → one neutral placeholder row', async () => {
    stubFetch(crewSchedule);
    const all = (await fetchTeamPostseasonGames('soccer', 'usa.1', '183')).map((g) => ({ ...g, completed: false }));
    expect(computePlayoffTier([], PLAYOFF_ROUNDS.MLS)).toBeNull();
    expect(buildPlayoffRoundRows([], PLAYOFF_ROUNDS.MLS, null, all)).toEqual([
      { round_name: 'Round One', opponent: 'FC Cincinnati', result: '—', series: '0-0', pts: 0, note: null },
    ]);
  });

  test('no postseason games at all → no rows, no tier', () => {
    expect(computePlayoffTier([], PLAYOFF_ROUNDS.NFL)).toBeNull();
    expect(buildPlayoffRoundRows([], PLAYOFF_ROUNDS.NFL, null, [])).toEqual([]);
  });

  test('unclassifiable last game → null (existing bonus left alone)', () => {
    expect(computePlayoffTier([{ text: 'Exhibition', won: true }], PLAYOFF_ROUNDS.NHL)).toBeNull();
  });

  // null, not []: [] means "no postseason games" and, in a live bracket,
  // writes the missed-playoffs sentinel. The handler skips a pick on null.
  test('fetch failure returns null rather than throwing or []', async () => {
    stubFetch({}, { ok: false });
    expect(await fetchTeamPostseasonGames('basketball', 'nba', '2')).toBeNull();
    global.fetch = jest.fn(async () => { throw new Error('socket hang up'); });
    expect(await fetchTeamPostseasonGames('basketball', 'nba', '2')).toBeNull();
  });

  test('a successful read with no events is still [] (genuinely no postseason games)', async () => {
    stubFetch({ events: [] });
    expect(await fetchTeamPostseasonGames('basketball', 'nba', '2')).toEqual([]);
  });
});
