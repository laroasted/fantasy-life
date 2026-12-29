/**
 * @jest-environment node
 */
// Game-day push (api/_lib/gameDay.js): ESPN scoreboard parsing, pick
// matching against today's games, the push text, and the run's skips and
// failure handling. No network: fetchJson and send are injected.

const {
  parseTeamGames, teamGameLine, parseGolfField, parseTennisMatches,
  findRaceToday, buildGameDayPush, runGameDay, localDateString,
} = require('../../api/_lib/gameDay');

// Sun Dec 27 2026, 11:00 EST.
const NOW = new Date('2026-12-27T16:00:00Z');
const TODAY = '2026-12-27';

function teamListPayload(teams) {
  return { sports: [{ leagues: [{ teams: teams.map((t) => ({ team: t })) }] }] };
}

const NFL_TEAMS = teamListPayload([
  { id: '3', name: 'Bears', displayName: 'Chicago Bears', abbreviation: 'CHI', location: 'Chicago', nickname: 'Bears' },
  { id: '9', name: 'Packers', displayName: 'Green Bay Packers', abbreviation: 'GB', location: 'Green Bay', nickname: 'Packers' },
  { id: '12', name: 'Chiefs', displayName: 'Kansas City Chiefs', abbreviation: 'KC', location: 'Kansas City', nickname: 'Chiefs' },
  { id: '7', name: 'Broncos', displayName: 'Denver Broncos', abbreviation: 'DEN', location: 'Denver', nickname: 'Broncos' },
]);

function game({ id, date, home, away, state = 'pre', name = 'STATUS_SCHEDULED', seasonType = 2, notes, timeValid }) {
  return {
    id, date, season: { type: seasonType },
    competitions: [{
      date, timeValid, notes,
      status: { type: { state, name, completed: state === 'post' } },
      competitors: [
        { homeAway: 'home', team: { id: home[0], shortDisplayName: home[1] } },
        { homeAway: 'away', team: { id: away[0], shortDisplayName: away[1] } },
      ],
    }],
  };
}

const NFL_BOARD = {
  events: [
    // 1:00 PM ET today, Bears at home.
    game({ id: 'g1', date: '2026-12-27T18:00Z', home: ['3', 'Bears'], away: ['9', 'Packers'] }),
    // Already final: left out.
    game({ id: 'g2', date: '2026-12-27T14:00Z', home: ['12', 'Chiefs'], away: ['7', 'Broncos'], state: 'post', name: 'STATUS_FINAL' }),
  ],
};

test('localDateString uses the Eastern date', () => {
  // 03:00 UTC Dec 28 is still Dec 27 in New York.
  expect(localDateString(new Date('2026-12-28T03:00:00Z'))).toBe('2026-12-27');
});

test('parseTeamGames keeps today\'s unplayed games and drops finals, postponements, preseason and other days', () => {
  const board = {
    events: [
      ...NFL_BOARD.events,
      game({ id: 'g3', date: '2026-12-27T20:00Z', home: ['12', 'Chiefs'], away: ['7', 'Broncos'], name: 'STATUS_POSTPONED' }),
      game({ id: 'g4', date: '2026-12-27T20:00Z', home: ['12', 'Chiefs'], away: ['7', 'Broncos'], seasonType: 1 }),
      // 12:30 AM ET Dec 28: tomorrow in Eastern time.
      game({ id: 'g5', date: '2026-12-28T05:30Z', home: ['12', 'Chiefs'], away: ['7', 'Broncos'] }),
    ],
  };
  expect(parseTeamGames(board, TODAY).map((g) => g.id)).toEqual(['g1']);
});

test('teamGameLine says vs at home, @ away, with the Eastern start time and a bowl name', () => {
  const g = parseTeamGames({ events: [game({
    id: 'b1', date: '2026-12-27T21:00Z', home: ['1', 'Texas'], away: ['2', 'Michigan'],
    notes: [{ headline: 'Rose Bowl' }],
  })] }, TODAY)[0];
  expect(teamGameLine(g, '1')).toBe('Texas vs Michigan 4:00 PM ET (Rose Bowl)');
  expect(teamGameLine(g, '2')).toBe('Michigan @ Texas 4:00 PM ET (Rose Bowl)');
});

test('teamGameLine says time TBD when ESPN marks the time as not set', () => {
  const g = parseTeamGames({ events: [game({ id: 't', date: '2026-12-27T17:00Z', home: ['3', 'Bears'], away: ['9', 'Packers'], timeValid: false })] }, TODAY)[0];
  expect(teamGameLine(g, '3')).toBe('Bears vs Packers time TBD');
});

test('parseGolfField keeps an in-progress tournament and drops players who missed the cut', () => {
  const data = { events: [{
    shortName: 'The Sentry', date: '2026-12-25T05:00Z', endDate: '2026-12-28T05:00Z',
    status: { type: { state: 'in' } },
    competitions: [{ competitors: [
      { athlete: { displayName: 'Scottie Scheffler' }, status: { position: { displayValue: 'T3' } } },
      { athlete: { displayName: 'Tom Kim' }, status: { position: { displayValue: 'CUT' } } },
    ] }],
  }] };
  const events = parseGolfField(data, TODAY);
  expect(events).toHaveLength(1);
  expect(events[0].athletes.map((a) => a.name)).toEqual(['Scottie Scheffler']);
});

test('parseTennisMatches reads men\'s singles matches that start today', () => {
  const data = { events: [{
    shortName: 'Australian Open',
    groupings: [
      { grouping: { slug: 'womens-singles' }, competitions: [{ date: '2026-12-27T20:00Z', status: { type: { state: 'pre' } }, competitors: [{ athlete: { displayName: 'A' } }, { athlete: { displayName: 'B' } }] }] },
      { grouping: { slug: 'mens-singles' }, competitions: [
        { date: '2026-12-27T20:00Z', status: { type: { state: 'pre' } }, competitors: [{ athlete: { displayName: 'Jannik Sinner' } }, { athlete: { displayName: 'Carlos Alcaraz' } }] },
        { date: '2026-12-26T20:00Z', status: { type: { state: 'post', completed: true } }, competitors: [{ athlete: { displayName: 'X' } }, { athlete: { displayName: 'Y' } }] },
      ] },
    ],
  }] };
  const m = parseTennisMatches(data, TODAY);
  expect(m).toHaveLength(1);
  expect(m[0].players.map((p) => p.name)).toEqual(['Jannik Sinner', 'Carlos Alcaraz']);
});

test('findRaceToday finds a race whose start is today in Eastern time', () => {
  const data = { MRData: { RaceTable: { Races: [
    { raceName: 'Earlier GP', date: '2026-12-20', time: '14:00:00Z' },
    // Saturday 10 PM ET Dec 26 = 03:00Z Dec 27: still the 26th in Eastern.
    { raceName: 'Night GP', date: '2026-12-27', time: '03:00:00Z' },
    { raceName: 'Today GP', date: '2026-12-27', time: '19:00:00Z' },
  ] } } };
  expect(findRaceToday(data, TODAY)).toEqual({ name: 'Today GP', start: '2026-12-27T19:00:00Z' });
});

test('buildGameDayPush lists games by start time, all-day golf first, and caps at four lines', () => {
  const items = [
    { text: 'C 8 PM', start: '2026-12-28T01:00Z' },
    { text: 'A 1 PM', start: '2026-12-27T18:00Z' },
    { text: 'Golf', start: null },
    { text: 'B 4 PM', start: '2026-12-27T21:00Z' },
    { text: 'D 9 PM', start: '2026-12-28T02:00Z' },
  ];
  expect(buildGameDayPush(items)).toEqual({
    title: 'Game day: 5 of your picks play today',
    body: 'Golf · A 1 PM · B 4 PM · C 8 PM · +1 more',
    url: '/?tab=scoreboard',
  });
  expect(buildGameDayPush([{ text: 'Bears vs Packers 1:00 PM ET', start: '2026-12-27T18:00Z' }]).title)
    .toBe('Game day: your pick plays today');
  expect(buildGameDayPush([])).toBeNull();
});

// ── runGameDay ──

function fakeSupabase({ season = { year: 2026, fy_start: '2026-03-15', fy_end: '2027-03-14' }, subs = [], picks = [] } = {}) {
  return {
    from(table) {
      const q = {
        select() { return q; }, eq() { return q; }, not() { return q; },
        maybeSingle: async () => ({ data: season, error: null }),
        then(resolve, reject) {
          const data = table === 'push_subscriptions' ? subs : table === 'picks' ? picks : [];
          return Promise.resolve({ data, error: null }).then(resolve, reject);
        },
      };
      return q;
    },
  };
}

function fakeFetch(routes) {
  return async (url) => {
    const key = Object.keys(routes).find((k) => url.includes(k));
    if (!key) throw new Error(`unexpected fetch ${url}`);
    const v = routes[key];
    if (v instanceof Error) throw v;
    return v;
  };
}

const PICKS = [
  { id: 1, member_id: 'mike', category: 'NFL', pick: 'CHI Bears' },
  { id: 2, member_id: 'mike', category: 'Actor', pick: 'Ryan Gosling' },
  { id: 3, member_id: 'jordan', category: 'NFL', pick: 'KC Chiefs' }, // played already today
  { id: 4, member_id: 'evan', category: 'NFL', pick: 'GB Packers' }, // no subscription
];

test('runGameDay sends one push per subscribed member with a game today', async () => {
  const send = jest.fn(async () => ({ sent: 1, failed: 0 }));
  const r = await runGameDay(fakeSupabase({ subs: [{ member_id: 'mike' }, { member_id: 'jordan' }], picks: PICKS }), {
    now: NOW, send,
    fetchJson: fakeFetch({ '/nfl/teams': NFL_TEAMS, '/nfl/scoreboard?dates=20261227': NFL_BOARD }),
  });
  expect(r.sent).toBe(1);
  expect(r.failedReads).toEqual([]);
  expect(r.pushes).toEqual([{
    memberId: 'mike', title: 'Game day: your pick plays today', body: 'Bears vs Packers 1:00 PM ET', url: '/?tab=scoreboard',
  }]);
  expect(send.mock.calls.length).toBe(1);
  expect(send.mock.calls[0][1]).toBe('mike');
});

test('runGameDay dry run builds pushes and sends nothing', async () => {
  const send = jest.fn(async () => ({ sent: 1, failed: 0 }));
  const r = await runGameDay(fakeSupabase({ subs: [{ member_id: 'mike' }], picks: PICKS }), {
    now: NOW, send, dryRun: true,
    fetchJson: fakeFetch({ '/nfl/teams': NFL_TEAMS, '/nfl/scoreboard': NFL_BOARD }),
  });
  expect(r.pushes).toHaveLength(1);
  expect(send.mock.calls.length).toBe(0);
});

test('runGameDay skips a day with no games, and outside the season', async () => {
  const quiet = await runGameDay(fakeSupabase({ subs: [{ member_id: 'jordan' }], picks: PICKS }), {
    now: NOW, send: jest.fn(),
    fetchJson: fakeFetch({ '/nfl/teams': NFL_TEAMS, '/nfl/scoreboard': NFL_BOARD }),
  });
  expect(quiet.skipped).toBe('no_games_today');
  const off = await runGameDay(fakeSupabase({ season: { year: 2026, fy_start: '2026-03-15', fy_end: '2026-12-01' }, subs: [{ member_id: 'mike' }], picks: PICKS }), {
    now: NOW, send: jest.fn(), fetchJson: fakeFetch({}),
  });
  expect(off.skipped).toBe('offseason');
});

test('runGameDay goes on without a league whose read fails, and throws when every read fails', async () => {
  const picks = PICKS.concat([{ id: 5, member_id: 'mike', category: 'NBA', pick: 'CHI Bulls' }]);
  const partial = await runGameDay(fakeSupabase({ subs: [{ member_id: 'mike' }], picks }), {
    now: NOW, send: jest.fn(async () => ({ sent: 1, failed: 0 })),
    fetchJson: fakeFetch({ '/nfl/teams': NFL_TEAMS, '/nfl/scoreboard': NFL_BOARD, '/nba/': new Error('HTTP 503') }),
  });
  expect(partial.failedReads).toEqual(['NBA']);
  expect(partial.sent).toBe(1);

  let threw = null;
  try {
    await runGameDay(fakeSupabase({ subs: [{ member_id: 'mike' }], picks }), {
      now: NOW, send: jest.fn(), fetchJson: fakeFetch({ '/nfl/': new Error('HTTP 503'), '/nba/': new Error('HTTP 503') }),
    });
  } catch (err) { threw = err; }
  expect(threw && threw.message).toMatch('every schedule read failed');
});

test('runGameDay counts a sender that could not try as failed', async () => {
  const r = await runGameDay(fakeSupabase({ subs: [{ member_id: 'mike' }], picks: PICKS }), {
    now: NOW, send: jest.fn(async () => ({ sent: 0, failed: 0, reason: 'not_configured' })),
    fetchJson: fakeFetch({ '/nfl/teams': NFL_TEAMS, '/nfl/scoreboard': NFL_BOARD }),
  });
  expect(r.sent).toBe(0);
  expect(r.failed).toBe(1);
});

test('runGameDay matches a pick by its stored ESPN id, not a different team playing today', async () => {
  // Stored id points at the Packers (9); name still agrees ("GB Packers").
  const picks = [{ id: 1, member_id: 'mike', category: 'NFL', pick: 'GB Packers', external_id: '9', external_source: 'espn_team' }];
  const r = await runGameDay(fakeSupabase({ subs: [{ member_id: 'mike' }], picks }), {
    now: NOW, send: jest.fn(async () => ({ sent: 1, failed: 0 })),
    fetchJson: fakeFetch({ '/nfl/teams': NFL_TEAMS, '/nfl/scoreboard': NFL_BOARD }),
  });
  expect(r.pushes[0].body).toBe('Packers @ Bears 1:00 PM ET');
});
