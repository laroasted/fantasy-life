/**
 * @jest-environment node
 */
// Fixture-based tests for the pure scoring logic in api/cron/update-college.js.
// No network: global.fetch is stubbed to serve the ESPN-shaped JSON in
// ./fixtures, so the real parsing paths (parseRanks, fetchTeamPostseasonGames)
// run against it.

const college = require('../../api/cron/update-college');

const {
  matchTeam,
  resolveCollegeTeamById,
  isExactCollegeMatch,
  NAME_ALIASES,
  parseRanks,
  NCAAF_ROUNDS,
  NCAAB_ROUNDS,
  classifyRound,
  computeNCAABTier,
  computeNCAAFTier,
  fetchTeamPostseasonGames,
  fetchESPNTeams,
  buildCollegeRoundRows,
} = college;
const { assignRankPoints } = require('../../api/_lib/scoring');
const assignBasePointsWithTiebreaker = (rows, n) => assignRankPoints(rows, n, { metricKey: 'apPoints' });

const apRankings = require('./fixtures/espn-ncaaf-ap-rankings.json');
const dukePostseason = require('./fixtures/espn-ncaab-duke-postseason.json');
const ohioStatePostseason = require('./fixtures/espn-ncaaf-ohiostate-postseason.json');

function stubFetch(body, { ok = true } = {}) {
  const fn = jest.fn(async () => ({ ok, status: ok ? 200 : 500, json: async () => body }));
  global.fetch = fn;
  return fn;
}

let realFetch;
beforeEach(() => {
  realFetch = global.fetch;
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  global.fetch = realFetch;
  jest.restoreAllMocks();
});

test('module keeps the cron handler as its default export', () => {
  expect(typeof college).toBe('function');
  expect(college.length).toBe(2);
});

describe('parseRanks (AP poll fixture)', () => {
  const teams = parseRanks(apRankings.rankings[0].ranks);

  test('rebuilds "Location Mascot" displayName (ESPN rankings omit it)', () => {
    expect(teams[0]).toEqual({
      id: '7', rank: 1, teamName: 'Buckeyes', displayName: 'Ohio State Buckeyes', location: 'Ohio State',
      nickname: 'Ohio State', abbreviation: 'OSU', apPoints: 1550,
    });
    expect(teams).toHaveLength(11);
  });
});

describe('matchTeam (update-college.js)', () => {
  const ranked = parseRanks(apRankings.rankings[0].ranks);

  test.each([
    ['Ohio State', 'Ohio State Buckeyes'],
    ['Indiana', 'Indiana Hoosiers'],
    ['Texas A&M', 'Texas A&M Aggies'],
    ['Ole Miss', 'Ole Miss Rebels'],
    ['LSU', 'LSU Tigers'], // alias → full displayName
    ['BYU', 'BYU Cougars'],
    ['USC', 'USC Trojans'],
    ['Miami', 'Miami Hurricanes'],
    ['Ohio State Buckeyes', 'Ohio State Buckeyes'], // draft-lookup submits the full displayName
    ['  Indiana  ', 'Indiana Hoosiers'],
  ])('%p → %p', (pick, expected) => {
    expect(matchTeam(pick, ranked)?.displayName).toBe(expected);
  });

  test('near misses: unranked school never grabs a ranked school that starts with its name', () => {
    expect(matchTeam('Texas', ranked)).toBeNull(); // not "Texas Tech" / "Texas A&M"
    expect(matchTeam('Michigan', ranked)).toBeNull(); // not "Michigan State"
    expect(matchTeam('Mississippi', ranked)).toBeNull(); // not "Mississippi State"
    expect(matchTeam('Alabama', ranked)).toBeNull();
  });

  test('"Ole Miss" alias ("Mississippi") does not land on Mississippi State', () => {
    expect(NAME_ALIASES['Ole Miss']).toBe('Mississippi');
    expect(matchTeam('Ole Miss', ranked).abbreviation).toBe('MISS');
    expect(matchTeam('Mississippi State', ranked).abbreviation).toBe('MSST');
  });

  test('"Connecticut" resolves through its UConn alias', async () => {
    stubFetch({ sports: [{ leagues: [{ teams: [
      { team: { id: '41', location: 'UConn', name: 'Huskies', nickname: 'UConn', abbreviation: 'CONN', displayName: 'UConn Huskies' } },
      { team: { id: '9', location: 'Washington', name: 'Huskies', nickname: 'Washington', abbreviation: 'WASH', displayName: 'Washington Huskies' } },
    ] }] }] });
    const teams = await fetchESPNTeams('basketball', 'mens-college-basketball');
    expect(matchTeam('Connecticut', teams)?.id).toBe('41');
    expect(matchTeam('Washington', teams)?.id).toBe('9');
  });

  test('mascot fallback only runs after every exact match fails', () => {
    expect(matchTeam('Buckeyes', ranked)?.abbreviation).toBe('OSU');
    expect(matchTeam('Red Raiders', ranked)?.abbreviation).toBe('TTU');
  });
});

describe('stored espn_team ids (roadmap 6b)', () => {
  const ranked = parseRanks(apRankings.rankings[0].ranks);
  const full = [
    { id: '7', teamName: 'Buckeyes', displayName: 'Ohio State Buckeyes', location: 'Ohio State', nickname: 'Ohio State', abbreviation: 'OSU' },
    { id: '251', teamName: 'Longhorns', displayName: 'Texas Longhorns', location: 'Texas', nickname: 'Texas', abbreviation: 'TEX' },
    { id: '2641', teamName: 'Red Raiders', displayName: 'Texas Tech Red Raiders', location: 'Texas Tech', nickname: 'Texas Tech', abbreviation: 'TTU' },
    { id: '193', teamName: 'RedHawks', displayName: 'Miami (OH) RedHawks', location: 'Miami', nickname: 'Miami (OH)', abbreviation: 'M-OH' },
    { id: '2390', teamName: 'Hurricanes', displayName: 'Miami Hurricanes', location: 'Miami', nickname: 'Miami', abbreviation: 'MIA' },
  ];
  beforeEach(() => { jest.spyOn(console, 'warn').mockImplementation(() => {}); });

  test('an id that agrees with the pick resolves, even for an unranked team', () => {
    const pick = { pick: 'Texas Longhorns', external_id: '251', external_source: 'espn_team' };
    expect(resolveCollegeTeamById(pick, full, ranked, 'NCAAF')?.id).toBe('251');
  });

  test('an id naming a different school is rejected (falls back to name)', () => {
    const pick = { pick: 'Texas', external_id: '2641', external_source: 'espn_team' };
    expect(resolveCollegeTeamById(pick, full, ranked, 'NCAAF')).toBeNull();
    expect(console.warn).toHaveBeenCalled();
  });

  test('a mascot-only pick keeps an id only if the whole list resolves it to that team', () => {
    const huskies = [
      { id: '9', teamName: 'Huskies', displayName: 'Washington Huskies', location: 'Washington', nickname: 'Washington', abbreviation: 'WASH' },
      { id: '41', teamName: 'Huskies', displayName: 'UConn Huskies', location: 'UConn', nickname: 'UConn', abbreviation: 'CONN' },
    ];
    expect(resolveCollegeTeamById({ pick: 'Huskies', external_id: '41', external_source: 'espn_team' }, huskies, null, 'NCAAB')).toBeNull();
    expect(resolveCollegeTeamById({ pick: 'Huskies', external_id: '9', external_source: 'espn_team' }, huskies, null, 'NCAAB')?.id).toBe('9');
  });

  test('no id, other source, or unknown id → null', () => {
    expect(resolveCollegeTeamById({ pick: 'Texas' }, full, ranked, 'NCAAF')).toBeNull();
    expect(resolveCollegeTeamById({ pick: 'Texas', external_id: '251', external_source: 'tmdb_person' }, full, ranked, 'NCAAF')).toBeNull();
    expect(resolveCollegeTeamById({ pick: 'Texas', external_id: '99999', external_source: 'espn_team' }, full, ranked, 'NCAAF')).toBeNull();
  });

  test('without the full list, the AP list is used and a missing id is not treated as unranked', () => {
    expect(resolveCollegeTeamById({ pick: 'Ohio State', external_id: '7', external_source: 'espn_team' }, null, ranked, 'NCAAF')?.displayName).toBe('Ohio State Buckeyes');
    expect(resolveCollegeTeamById({ pick: 'Texas', external_id: '251', external_source: 'espn_team' }, null, ranked, 'NCAAF')).toBeNull();
  });

  test('backfill only on a unique full-name or school-name match', () => {
    expect(isExactCollegeMatch('Texas', matchTeam('Texas', full), full)).toBe(true);
    expect(isExactCollegeMatch('Texas Longhorns', matchTeam('Texas Longhorns', full), full)).toBe(true);
    expect(isExactCollegeMatch('Miami', matchTeam('Miami', full), full)).toBe(false); // two schools have location "Miami"
    expect(isExactCollegeMatch('TTU', matchTeam('TTU', full), full)).toBe(false); // abbreviation only
    expect(isExactCollegeMatch('Longhorns', matchTeam('Longhorns', full), full)).toBe(false); // mascot fallback
  });
});

describe('assignBasePointsWithTiebreaker (AP points)', () => {
  test('ties on AP points split the average of their slots; rank is the first slot of the tie', () => {
    const ranked = parseRanks(apRankings.rankings[0].ranks)
      .filter((t) => ['Ohio State', 'Ole Miss', 'Mississippi State', 'LSU', 'BYU', 'Miami', 'USC'].includes(t.location))
      .sort((a, b) => b.apPoints - a.apPoints);
    const out = assignBasePointsWithTiebreaker(ranked, 12);
    const by = Object.fromEntries(out.map((t) => [t.location, [t.newBase, t.rank]]));
    expect(by['Ohio State']).toEqual([12, 1]);
    expect(by['Ole Miss']).toEqual([10.5, 2]); // 1300 tie for 2nd–3rd
    expect(by['Mississippi State']).toEqual([10.5, 2]);
    expect(by.LSU).toEqual([8, 4]); // 800 3-way tie for 4th–6th: (9+8+7)/3
    expect(by.BYU).toEqual([8, 4]);
    expect(by.Miami).toEqual([8, 4]);
    expect(by.USC).toEqual([6, 7]);
  });

  test('half-point averages for even-sized ties, other sizes stay whole', () => {
    const out = assignBasePointsWithTiebreaker([
      { apPoints: 10 }, { apPoints: 5 }, { apPoints: 5 }, { apPoints: 5 }, { apPoints: 5 }, { apPoints: 5 }, { apPoints: 5 },
    ], 12);
    // slots 2–7 of 12: (11+10+9+8+7+6)/6 = 8.5
    expect(out[1].newBase).toBe(8.5);
    const out2 = assignBasePointsWithTiebreaker([{ apPoints: 1 }, { apPoints: 1 }, { apPoints: 1 }], 10);
    expect(out2[0].newBase).toBe(9); // (10+9+8)/3
    const out3 = assignBasePointsWithTiebreaker([{ apPoints: 9 }, { apPoints: 1 }, { apPoints: 1 }, { apPoints: 1 }], 11);
    expect(out3[1].newBase).toBe(9); // (10+9+8)/3
  });
});

describe('classifyRound (NCAAF CFP / NCAAB bracket)', () => {
  const ncaab = (t) => classifyRound(t, NCAAB_ROUNDS)?.round.label ?? null;
  const ncaaf = (t) => classifyRound(t, NCAAF_ROUNDS)?.round.label ?? null;
  const H = "NCAA Men's Basketball Championship - East Region - ";

  test.each([
    ["NCAA Men's Basketball Championship - First Four", 'First Four'],
    [`${H}1st Round`, 'Round of 64'],
    [`${H}2nd Round`, 'Round of 32'],
    [`${H}Sweet 16`, 'Sweet 16'],
    [`${H}Elite 8`, 'Elite 8'],
    ["NCAA Men's Basketball Championship - Final Four", 'Final Four'],
    ["NCAA Men's Basketball Championship - National Championship", 'National Championship'],
  ])('NCAAB %p → %p', (text, expected) => {
    expect(ncaab(text)).toBe(expected);
  });

  test.each([
    ['College Football Playoff First Round Game', 'CFP First Round'],
    ['College Football Playoff Quarterfinal at the Rose Bowl Presented by Prudential', 'CFP Quarterfinal'],
    ['College Football Playoff Semifinal at the Goodyear Cotton Bowl Classic', 'CFP Semifinal'],
    ['College Football Playoff National Championship Presented by AT&T', 'National Championship'],
  ])('NCAAF %p → %p', (text, expected) => {
    expect(ncaaf(text)).toBe(expected);
  });

  test('the generic tournament name alone ("...Championship") is not the title game', () => {
    expect(ncaab("NCAA Men's Basketball Championship")).toBeNull();
    expect(ncaaf('Duke\'s Mayo Bowl')).toBeNull();
    expect(ncaaf('FCS Championship - Quarterfinals')).toBeNull();
  });
});

describe('computeNCAABTier / computeNCAAFTier (ESPN team schedule fixtures)', () => {
  test('NCAAB: lost in the Final Four → tier 5', async () => {
    const fetchFn = stubFetch(dukePostseason);
    const games = await fetchTeamPostseasonGames('basketball', 'mens-college-basketball', '150', 2026);
    expect(fetchFn.mock.calls[0][0]).toContain('/teams/150/schedule?seasontype=3&season=2026');
    expect(games).toHaveLength(5);
    expect(computeNCAABTier(games)).toEqual({ tier: 5, label: 'Lost Final Four' });
  });

  test('NCAAB: furthest round reached, whatever game it is', async () => {
    stubFetch(dukePostseason);
    const games = await fetchTeamPostseasonGames('basketball', 'mens-college-basketball', '150', 2026);
    expect(computeNCAABTier(games.slice(0, 1))).toEqual({ tier: 0, label: 'Advanced past Round of 64' });
    expect(computeNCAABTier(games.slice(0, 3))).toEqual({ tier: 2, label: 'Advanced past Sweet 16' });
    expect(computeNCAABTier([{ ...games[1], won: false }])).toEqual({ tier: 1, label: 'Lost Round of 32' });
    expect(computeNCAABTier([])).toBeNull();
  });

  test('NCAAF: won the CFP title → 10; semifinal winner (not yet played final) → 5', async () => {
    stubFetch(ohioStatePostseason);
    const games = await fetchTeamPostseasonGames('football', 'college-football', '194', 2026);
    expect(computeNCAAFTier(games)).toEqual({ tier: 10, label: 'Won National Championship' });
    expect(computeNCAAFTier(games.slice(0, 3))).toEqual({ tier: 5, label: 'Advanced past CFP Semifinal' });
    const lostTitle = [...games.slice(0, 3), { ...games[3], won: false }];
    expect(computeNCAAFTier(lostTitle)).toEqual({ tier: 7, label: 'Lost National Championship' });
  });

  test('NCAAF: non-CFP bowl → Other Bowl tier (won 1, lost 0)', () => {
    const bowl = (won) => [{ text: 'Duke\'s Mayo Bowl', noteHeadline: "Duke's Mayo Bowl", won }];
    expect(computeNCAAFTier(bowl(true))).toEqual({ tier: 1, label: "Won Duke's Mayo Bowl" });
    expect(computeNCAAFTier(bowl(false))).toEqual({ tier: 0, label: "Lost Duke's Mayo Bowl" });
  });

  test('NCAAF: unrecognized CFP round at a bowl venue, or an FCS game, → null (no guess)', () => {
    const cfp = [{ text: 'College Football Playoff Round Two at the Sugar Bowl', noteHeadline: 'College Football Playoff Round Two at the Sugar Bowl', won: true }];
    expect(computeNCAAFTier(cfp)).toBeNull();
    const fcs = [{ text: 'FCS Championship - Quarterfinals', noteHeadline: 'FCS Championship - Quarterfinals', won: true }];
    expect(computeNCAAFTier(fcs)).toBeNull();
  });

  test('fetchTeamPostseasonGames drops scheduled games and sorts oldest first', async () => {
    const reversed = { events: [...ohioStatePostseason.events].reverse() };
    reversed.events[0] = JSON.parse(JSON.stringify(reversed.events[0]));
    reversed.events[0].competitions[0].status.type.completed = false; // title game not played yet
    stubFetch(reversed);
    const games = await fetchTeamPostseasonGames('football', 'college-football', '194', 2026);
    expect(games).toHaveLength(3);
    expect(games.map((g) => g.dateMs)).toEqual([...games.map((g) => g.dateMs)].sort((a, b) => a - b));
    expect(games[2].noteHeadline).toMatch(/Semifinal/);
  });

  test('fetch failure returns [] rather than throwing', async () => {
    stubFetch({}, { ok: false });
    expect(await fetchTeamPostseasonGames('football', 'college-football', '194', 2026)).toEqual([]);
  });
});

describe('buildCollegeRoundRows (sport_rounds breakdown, parity with update-sports.js)', () => {
  test('NCAAB: every round gets a row; pts only on the furthest (last) round', async () => {
    stubFetch(dukePostseason);
    const games = await fetchTeamPostseasonGames('basketball', 'mens-college-basketball', '150', 2026);
    const result = computeNCAABTier(games); // { tier: 5, label: 'Lost Final Four' }
    const rows = buildCollegeRoundRows(games, NCAAB_ROUNDS, result, false);
    expect(rows).toEqual([
      { round_name: 'Round of 64', opponent: "d. Mount St. Mary's", result: 'Won', series: '92-67', pts: 0, note: null },
      { round_name: 'Round of 32', opponent: 'd. Baylor Bears', result: 'Won', series: '77-69', pts: 0, note: null },
      { round_name: 'Sweet 16', opponent: 'd. Arizona Wildcats', result: 'Won', series: '80-70', pts: 0, note: null },
      { round_name: 'Elite 8', opponent: 'd. Alabama', result: 'Won', series: '85-75', pts: 0, note: null },
      { round_name: 'Final Four', opponent: 'vs Houston Cougars', result: 'Lost', series: '63-67', pts: 5, note: null },
    ]);
  });

  test('NCAAB: a single-elimination round shows the real final score, not a win-count tally', async () => {
    stubFetch(dukePostseason);
    const games = await fetchTeamPostseasonGames('basketball', 'mens-college-basketball', '150', 2026);
    expect(games[0].score).toBe('92');
    expect(games[0].opponentScore).toBe('67');
  });

  test('NCAAF: won it all — the title row carries both the points and the "Won ...!" note', async () => {
    stubFetch(ohioStatePostseason);
    const games = await fetchTeamPostseasonGames('football', 'college-football', '194', 2026);
    const result = computeNCAAFTier(games); // { tier: 10, label: 'Won National Championship' }
    const rows = buildCollegeRoundRows(games, NCAAF_ROUNDS, result, true);
    expect(rows).toEqual([
      { round_name: 'CFP First Round', opponent: 'd. Tennessee Volunteers', result: 'Won', series: '42-17', pts: 0, note: null },
      { round_name: 'CFP Quarterfinal', opponent: 'd. Oregon Ducks', result: 'Won', series: '41-21', pts: 0, note: null },
      { round_name: 'CFP Semifinal', opponent: 'd. Texas Longhorns', result: 'Won', series: '31-14', pts: 0, note: null },
      { round_name: 'National Championship', opponent: 'd. Notre Dame Fighting Irish', result: 'Won', series: '34-23', pts: 10, note: 'Won National Championship!' },
    ]);
  });

  test('NCAAF: furthest-round-reached — a cleared earlier round is informational only (0 pts, no "!" note)', async () => {
    stubFetch(ohioStatePostseason);
    const games = (await fetchTeamPostseasonGames('football', 'college-football', '194', 2026)).slice(0, 3);
    const result = computeNCAAFTier(games); // { tier: 5, label: 'Advanced past CFP Semifinal' }
    const rows = buildCollegeRoundRows(games, NCAAF_ROUNDS, result, true);
    expect(rows).toHaveLength(3);
    expect(rows[2]).toEqual({ round_name: 'CFP Semifinal', opponent: 'd. Texas Longhorns', result: 'Won', series: '31-14', pts: 5, note: null });
  });

  test('NCAAF: non-CFP bowl game gets its own row, labeled from the bonus tier\'s own note', () => {
    const bowl = (won) => [{ text: 'Duke\'s Mayo Bowl', noteHeadline: "Duke's Mayo Bowl", won, opponent: 'NC State' }];
    const won = bowl(true);
    const wonResult = computeNCAAFTier(won); // { tier: 1, label: "Won Duke's Mayo Bowl" }
    expect(buildCollegeRoundRows(won, NCAAF_ROUNDS, wonResult, true)).toEqual([
      { round_name: 'Bowl Game', opponent: 'd. NC State', result: 'Won', series: '1-0', pts: 1, note: "Won Duke's Mayo Bowl" },
    ]);
    const lost = bowl(false);
    const lostResult = computeNCAAFTier(lost); // { tier: 0, label: "Lost Duke's Mayo Bowl" }
    expect(buildCollegeRoundRows(lost, NCAAF_ROUNDS, lostResult, true)).toEqual([
      { round_name: 'Bowl Game', opponent: 'vs NC State', result: 'Lost', series: '0-1', pts: 0, note: "Lost Duke's Mayo Bowl" },
    ]);
  });

  test('a game missing a score on either side falls back to the win/loss tally, never a guessed number', () => {
    const noScore = [{ text: 'College Football Playoff First Round Game', won: true, opponent: 'Some Team' }];
    const result = computeNCAAFTier(noScore);
    expect(buildCollegeRoundRows(noScore, NCAAF_ROUNDS, result, true)).toEqual([
      { round_name: 'CFP First Round', opponent: 'd. Some Team', result: 'Won', series: '1-0', pts: result.tier, note: null },
    ]);
  });

  test('no resolved bonus tier (null/unclassifiable/empty) → no rows, never a guess', () => {
    expect(buildCollegeRoundRows([], NCAAB_ROUNDS, null, false)).toEqual([]);
    const fcs = [{ text: 'FCS Championship - Quarterfinals', noteHeadline: 'FCS Championship - Quarterfinals', won: true }];
    expect(buildCollegeRoundRows(fcs, NCAAF_ROUNDS, computeNCAAFTier(fcs), true)).toEqual([]);
  });
});

describe('CFP First Round byes (top-4 seeds) — firstRoundBye / Bye Week', () => {
  // A bye team's earliest postseason event is the Quarterfinal — no "CFP
  // First Round" event for this team exists anywhere in its schedule.
  const byeTeamQFGame = JSON.parse(JSON.stringify(ohioStatePostseason.events[1]));

  test('fetchTeamPostseasonGames: flags a bye from the schedule alone, even before the bye team has played anything', async () => {
    const scheduled = JSON.parse(JSON.stringify(byeTeamQFGame));
    scheduled.competitions[0].status.type.completed = false; // QF not played yet
    stubFetch({ events: [scheduled] });
    const games = await fetchTeamPostseasonGames('football', 'college-football', '194', 2026, NCAAF_ROUNDS);
    expect(games).toHaveLength(0); // nothing completed yet
    expect(games.firstRoundBye).toBe(true);
  });

  test('fetchTeamPostseasonGames: an upcoming First Round game (no bye) is never flagged', async () => {
    const scheduled = JSON.parse(JSON.stringify(ohioStatePostseason.events[0]));
    scheduled.competitions[0].status.type.completed = false; // Round not played yet
    stubFetch({ events: [scheduled] });
    const games = await fetchTeamPostseasonGames('football', 'college-football', '194', 2026, NCAAF_ROUNDS);
    expect(games).toHaveLength(0);
    expect(games.firstRoundBye).toBeUndefined();
  });

  test('fetchTeamPostseasonGames: a bye team that has already played keeps the flag on its completed games', async () => {
    stubFetch({ events: ohioStatePostseason.events.slice(1) }); // QF/SF/Championship only
    const games = await fetchTeamPostseasonGames('football', 'college-football', '194', 2026, NCAAF_ROUNDS);
    expect(games).toHaveLength(3);
    expect(games.firstRoundBye).toBe(true);
    expect(games[0].noteHeadline).toMatch(/Quarterfinal/);
  });

  test('fetchTeamPostseasonGames: no rounds param (NCAAB caller) never computes the flag', async () => {
    stubFetch(dukePostseason);
    const games = await fetchTeamPostseasonGames('basketball', 'mens-college-basketball', '150', 2026);
    expect(games.firstRoundBye).toBeUndefined();
  });

  test('computeNCAAFTier: a bye with no completed games yet earns the First Round\'s own tier, not null', () => {
    const games = [];
    games.firstRoundBye = true;
    expect(computeNCAAFTier(games)).toEqual({ tier: NCAAF_ROUNDS[0].loseTier, label: 'Bye Week' });
  });

  test('computeNCAAFTier: a team with truly nothing played yet stays null — the flag is what makes the difference', () => {
    expect(computeNCAAFTier([])).toBeNull();
  });

  test('computeNCAAFTier: once the bye team\'s own first game completes, its real tier takes over', async () => {
    stubFetch({ events: ohioStatePostseason.events.slice(1) });
    const games = await fetchTeamPostseasonGames('football', 'college-football', '194', 2026, NCAAF_ROUNDS);
    expect(computeNCAAFTier(games)).toEqual({ tier: 10, label: 'Won National Championship' });
  });

  test('buildCollegeRoundRows: a bye with nothing played yet gets its own row and the bye\'s own points', () => {
    const games = [];
    games.firstRoundBye = true;
    const result = computeNCAAFTier(games); // { tier: 2, label: 'Bye Week' }
    expect(buildCollegeRoundRows(games, NCAAF_ROUNDS, result, true)).toEqual([
      { round_name: 'CFP First Round', opponent: null, result: 'Bye', series: '\u2014', pts: 2, note: 'Bye Week' },
    ]);
  });

  test('buildCollegeRoundRows: once the bye team\'s own first game completes, the Bye Week row stays but drops to 0 pts', async () => {
    stubFetch({ events: ohioStatePostseason.events.slice(1) });
    const games = await fetchTeamPostseasonGames('football', 'college-football', '194', 2026, NCAAF_ROUNDS);
    const result = computeNCAAFTier(games); // { tier: 10, label: 'Won National Championship' }
    const rows = buildCollegeRoundRows(games, NCAAF_ROUNDS, result, true);
    expect(rows).toHaveLength(4); // Bye Week row + the 3 rounds actually played
    expect(rows[0]).toEqual({ round_name: 'CFP First Round', opponent: null, result: 'Bye', series: '\u2014', pts: 0, note: 'Bye Week' });
    expect(rows[3].round_name).toBe('National Championship');
  });

  test('buildCollegeRoundRows: the bye row only ever applies to NCAAF', () => {
    const games = [];
    games.firstRoundBye = true; // never actually set for an NCAAB caller — confirms the isNCAAF guard regardless
    expect(buildCollegeRoundRows(games, NCAAB_ROUNDS, { tier: 0, label: 'x' }, false)).toEqual([]);
  });
});
