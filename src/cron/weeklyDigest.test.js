/**
 * @jest-environment node
 */
// Monday digest (api/_lib/weeklyDigest.js): text building, standings
// parity with Scoreboard.jsx, and the skip rules.
const {
  computeOverallStandings,
  pickBiggestMover,
  buildWeeklyDigest,
  runWeeklyDigest,
  localDateString,
  ordinal,
  signedPts,
} = require('../../api/_lib/weeklyDigest');

// ─── Minimal in-memory Supabase fake: enough of the query builder for
// what runWeeklyDigest() calls, with filters actually applied.
function fakeSupabase(tables, rpcs = {}) {
  function builder(rows) {
    let out = rows.slice();
    let single = false;
    const b = {
      select() { return b; },
      eq(col, v) { out = out.filter((r) => r[col] === v); return b; },
      lte(col, v) { out = out.filter((r) => r[col] <= v); return b; },
      gte(col, v) { out = out.filter((r) => r[col] >= v); return b; },
      not(col, op, v) { if (op === 'is' && v === null) out = out.filter((r) => r[col] != null); return b; },
      order(col, opts) {
        const asc = !opts || opts.ascending !== false;
        out = out.slice().sort((a, c) => (a[col] < c[col] ? -1 : a[col] > c[col] ? 1 : 0) * (asc ? 1 : -1));
        return b;
      },
      limit(n) { out = out.slice(0, n); return b; },
      maybeSingle() { single = true; return b; },
      then(resolve, reject) {
        return Promise.resolve({ data: single ? (out[0] || null) : out, error: null }).then(resolve, reject);
      },
    };
    return b;
  }
  return {
    from: (t) => builder(tables[t] || []),
    rpc: (name) => Promise.resolve({ data: rpcs[name] || [], error: null }),
  };
}

const MEMBERS = [
  { id: 'adam', name: 'Adam' },
  { id: 'beth', name: 'Beth' },
  { id: 'carl', name: 'Carl' },
  { id: 'old', name: 'Retired' }, // all-time roster only, no picks this season
];

function picks(totals) {
  // totals: { memberId: [nflTotal, nbaTotal] }
  const rows = [];
  Object.entries(totals).forEach(([m, [nfl, nba]]) => {
    rows.push({ season_year: 2026, member_id: m, category: 'NFL', total: nfl });
    rows.push({ season_year: 2026, member_id: m, category: 'NBA', total: nba });
  });
  return rows;
}

function history(date, totals) {
  return picks(totals).map((r) => Object.assign({ snapshot_date: date }, r));
}

function baseTables(overrides = {}) {
  return Object.assign({
    seasons: [{ year: 2026, status: 'active', fy_start: '2026-02-13', fy_end: '2027-03-31', paywalls: {} }],
    members: MEMBERS,
    picks: picks({ adam: [10, 5], beth: [8, 4], carl: [20, 1] }),
    score_history: [
      ...history('2026-11-30', { adam: [5, 2], beth: [9, 4], carl: [15, 1] }),
      ...history('2026-12-07', { adam: [10, 5], beth: [8, 4], carl: [20, 1] }),
    ],
    push_subscriptions: [
      { member_id: 'adam' },
      { member_id: 'adam' }, // second device, same member: one digest
      { member_id: null }, // unclaimed: never gets the digest
      { member_id: 'beth' },
    ],
    calendar_events: [
      { season_year: 2026, title: 'Past Thing', event_date: '2026-12-06', sort_order: 0 },
      { season_year: 2026, title: 'Army-Navy', event_date: '2026-12-12', sort_order: 0 },
      { season_year: 2026, title: 'Heisman', event_date: '2026-12-12', sort_order: 1 },
      { season_year: 2026, title: 'Next Week Thing', event_date: '2026-12-15', sort_order: 0 },
    ],
  }, overrides);
}

const MOVERS = [
  { member_id: 'adam', delta: 8 },
  { member_id: 'beth', delta: -1 },
  { member_id: 'carl', delta: 5 },
];

// Monday Dec 7 2026, 12:45 UTC = 7:45am Eastern.
const MONDAY = new Date('2026-12-07T12:45:00Z');

function sendSpy() {
  const calls = [];
  const fn = async (_sb, memberId, payload) => { calls.push({ memberId, payload }); return { sent: 1, failed: 0 }; };
  fn.calls = calls;
  return fn;
}

describe('standings (mirrors Scoreboard.jsx overallStandings)', () => {
  test('sums category totals and competition-ranks ties (1, 2, 2, 4)', () => {
    const members = [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }, { id: 'c', name: 'C' }, { id: 'd', name: 'D' }];
    const rows = [
      { member_id: 'a', category: 'NFL', total: 10 },
      { member_id: 'b', category: 'NFL', total: 4 }, { member_id: 'b', category: 'NBA', total: 3 },
      { member_id: 'c', category: 'Stock', total: 7 },
      { member_id: 'd', category: 'NFL', total: 1 },
      { member_id: 'd', category: 'NotACategory', total: 100 }, // outside CATEGORY_ORDER: ignored, like Scoreboard
    ];
    const s = computeOverallStandings(members, rows);
    expect(s.map((m) => [m.id, m.totalPts, m.rank])).toEqual([['a', 10, 1], ['b', 7, 2], ['c', 7, 2], ['d', 1, 4]]);
  });

  test('a member with no rows scores 0 rather than disappearing', () => {
    const s = computeOverallStandings([{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }], [{ member_id: 'a', category: 'NFL', total: 3 }]);
    expect(s.find((m) => m.id === 'b')).toMatchObject({ totalPts: 0, rank: 2 });
  });
});

describe('text building', () => {
  const standings = computeOverallStandings(MEMBERS.slice(0, 3), picks({ adam: [10, 5], beth: [8, 4], carl: [20, 1] }));
  const lastWeek = computeOverallStandings(MEMBERS.slice(0, 3), picks({ adam: [5, 2], beth: [9, 4], carl: [15, 1] }));
  const names = { adam: 'Adam', beth: 'Beth', carl: 'Carl' };
  const events = [{ title: 'Army-Navy', event_date: '2026-12-12' }, { title: 'Heisman', event_date: '2026-12-12' }, { title: 'Bowl', event_date: '2026-12-13' }];

  test('rank, movement, points, mover and events in one push', () => {
    const d = buildWeeklyDigest({ memberId: 'adam', standings, lastWeekStandings: lastWeek, mover: { memberId: 'carl', delta: 5 }, memberNameById: names, upcomingEvents: events, paywalls: {} });
    expect(d.title).toBe("You're 2nd of 3 (up 1)");
    expect(d.body).toBe('+8 pts this week · Biggest mover: Carl +5 · This week: Army-Navy (Sat), Heisman (Sat) +1 more');
    expect(d.url).toBe('/?tab=scoreboard');
  });

  test('down / no change / "you" as mover / no events', () => {
    const beth = buildWeeklyDigest({ memberId: 'beth', standings, lastWeekStandings: lastWeek, mover: { memberId: 'beth', delta: -1 }, memberNameById: names, upcomingEvents: [], paywalls: {} });
    expect(beth.title).toBe("You're 3rd of 3 (down 1)");
    expect(beth.body).toBe('-1 pts this week · Biggest mover: you -1');
    const carl = buildWeeklyDigest({ memberId: 'carl', standings, lastWeekStandings: lastWeek, mover: null, memberNameById: names, upcomingEvents: [], paywalls: {} });
    expect(carl.title).toBe("You're 1st of 3 (no change)");
  });

  test('ties show as T-', () => {
    const tied = computeOverallStandings(MEMBERS.slice(0, 2), [{ member_id: 'adam', category: 'NFL', total: 5 }, { member_id: 'beth', category: 'NFL', total: 5 }]);
    const d = buildWeeklyDigest({ memberId: 'beth', standings: tied, lastWeekStandings: tied, mover: null, memberNameById: names, upcomingEvents: [], paywalls: {} });
    expect(d.title).toBe("You're T-1st of 2 (no change)");
    expect(d.body).toBe('±0 pts this week');
  });

  test("never leaks a paywalled member's numbers", () => {
    const paywalls = { adam: { enabled: true }, carl: { enabled: true } };
    const adam = buildWeeklyDigest({ memberId: 'adam', standings, lastWeekStandings: lastWeek, mover: { memberId: 'carl', delta: 5 }, memberNameById: names, upcomingEvents: [], paywalls });
    expect(adam.title).not.toMatch(/\d/);
    expect(adam.body).toBe('Your standing is behind the paywall · Biggest mover: Carl');
    const beth = buildWeeklyDigest({ memberId: 'beth', standings, lastWeekStandings: lastWeek, mover: { memberId: 'carl', delta: 5 }, memberNameById: names, upcomingEvents: [], paywalls });
    expect(beth.body).toContain('Biggest mover: Carl');
    expect(beth.body).not.toContain('+5');
  });

  test('null for a member not in this season', () => {
    expect(buildWeeklyDigest({ memberId: 'old', standings, lastWeekStandings: lastWeek, mover: null, memberNameById: names, upcomingEvents: [], paywalls: {} })).toBeNull();
  });

  test('helpers', () => {
    expect([1, 2, 3, 4, 11, 12, 13, 21, 22, 23].map(ordinal)).toEqual(['1st', '2nd', '3rd', '4th', '11th', '12th', '13th', '21st', '22nd', '23rd']);
    expect([2.25, -3, 0, 0.04, 10].map(signedPts)).toEqual(['+2.3', '-3', '±0', '±0', '+10']);
    expect(pickBiggestMover(MOVERS)).toEqual({ memberId: 'adam', delta: 8 });
    expect(pickBiggestMover([{ member_id: 'a', delta: 3 }, { member_id: 'b', delta: -4 }])).toEqual({ memberId: 'b', delta: -4 });
    expect(pickBiggestMover([{ member_id: 'a', delta: 0 }])).toBeNull();
    // Late Sunday night in New York is still Sunday there, though Monday in UTC.
    expect(localDateString(new Date('2026-12-07T03:00:00Z'))).toBe('2026-12-06');
  });
});

describe('runWeeklyDigest', () => {
  test('sends one digest per claimed member, none to unclaimed', async () => {
    const send = sendSpy();
    const r = await runWeeklyDigest(fakeSupabase(baseTables(), { biggest_score_movers: MOVERS }), { now: MONDAY, send });
    expect(r.skipped).toBeUndefined();
    expect(send.calls.map((c) => c.memberId).sort()).toEqual(['adam', 'beth']);
    expect(r.sent).toBe(2);
    const adam = send.calls.find((c) => c.memberId === 'adam').payload;
    expect(adam.title).toBe("You're 2nd of 3 (up 1)");
    // Only this week's events (Mon Dec 7 – Sun Dec 13), not past or next week's.
    expect(adam.body).toBe('+8 pts this week · Biggest mover: you +8 · This week: Army-Navy (Sat), Heisman (Sat)');
  });

  test('memberId targets one member; dryRun sends nothing', async () => {
    const send = sendSpy();
    const r = await runWeeklyDigest(fakeSupabase(baseTables(), { biggest_score_movers: MOVERS }), { now: MONDAY, send, memberId: 'beth', dryRun: true });
    expect(send.calls).toHaveLength(0);
    expect(r.digests.map((d) => d.memberId)).toEqual(['beth']);
  });

  test("a sender that couldn't try (no VAPID keys, failed read) counts as failed", async () => {
    const send = async () => ({ sent: 0, failed: 0, reason: 'not_configured' });
    const r = await runWeeklyDigest(fakeSupabase(baseTables(), { biggest_score_movers: MOVERS }), { now: MONDAY, send });
    expect(r.sent).toBe(0);
    expect(r.failed).toBe(2);
    const lookup = await runWeeklyDigest(fakeSupabase(baseTables(), { biggest_score_movers: MOVERS }), { now: MONDAY, send: async () => ({ sent: 0, failed: 0, reason: 'lookup_failed' }) });
    expect(lookup.failed).toBe(2);
    const none = await runWeeklyDigest(fakeSupabase(baseTables(), { biggest_score_movers: MOVERS }), { now: MONDAY, send: async () => ({ sent: 0, failed: 0, reason: 'no_subscriptions' }) });
    expect(none.failed).toBe(0);
  });

  test('skips: no active season', async () => {
    const send = sendSpy();
    const r = await runWeeklyDigest(fakeSupabase(baseTables({ seasons: [] }), { biggest_score_movers: MOVERS }), { now: MONDAY, send });
    expect(r.skipped).toBe('no_active_season');
    expect(send.calls).toHaveLength(0);
  });

  test('skips: offseason (outside fy_start..fy_end)', async () => {
    const send = sendSpy();
    const seasons = [{ year: 2026, status: 'active', fy_start: '2026-02-13', fy_end: '2026-11-30', paywalls: {} }];
    const r = await runWeeklyDigest(fakeSupabase(baseTables({ seasons }), { biggest_score_movers: MOVERS }), { now: MONDAY, send });
    expect(r.skipped).toBe('offseason');
    expect(send.calls).toHaveLength(0);
  });

  test('skips: no score_history at all', async () => {
    const send = sendSpy();
    const r = await runWeeklyDigest(fakeSupabase(baseTables({ score_history: [] }), { biggest_score_movers: [] }), { now: MONDAY, send });
    expect(r.skipped).toBe('no_history');
    expect(send.calls).toHaveLength(0);
  });

  test('skips: only one snapshot so far (nothing to compare against)', async () => {
    const send = sendSpy();
    const r = await runWeeklyDigest(
      fakeSupabase(baseTables({ score_history: history('2026-12-07', { adam: [1, 1] }) }), { biggest_score_movers: [] }),
      { now: MONDAY, send });
    expect(r.skipped).toBe('no_history');
    expect(send.calls).toHaveLength(0);
  });

  test("skips: nobody's score moved all week (live picks equal the baseline)", async () => {
    const send = sendSpy();
    const flat = { adam: [5, 2], beth: [9, 4], carl: [15, 1] };
    const tables = baseTables({
      picks: picks(flat),
      score_history: [...history('2026-11-30', flat), ...history('2026-12-07', flat)],
    });
    const r = await runWeeklyDigest(fakeSupabase(tables), { now: MONDAY, send });
    expect(r.skipped).toBe('no_movement');
    expect(send.calls).toHaveLength(0);
  });

  test('a flat snapshot week still sends when live picks moved after the snapshot', async () => {
    // Codex review on #115: the latest snapshot (08:00 UTC) predates Monday's
    // update-events run, so snapshot-vs-snapshot can be flat while live picks
    // moved. Every weekly number comes from live picks minus the baseline.
    const send = sendSpy();
    const flat = { adam: [5, 2], beth: [9, 4], carl: [15, 1] };
    const tables = baseTables({
      picks: picks({ adam: [5, 2], beth: [9, 4], carl: [18, 1] }),
      score_history: [...history('2026-11-30', flat), ...history('2026-12-07', flat)],
    });
    const r = await runWeeklyDigest(fakeSupabase(tables, { biggest_score_movers: [] }), { now: MONDAY, send });
    expect(r.skipped).toBeUndefined();
    const beth = send.calls.find((c) => c.memberId === 'beth').payload;
    expect(beth.body).toBe('±0 pts this week · Biggest mover: Carl +3 · This week: Army-Navy (Sat), Heisman (Sat)');
  });

  test('skips: no claimed subscriptions', async () => {
    const send = sendSpy();
    const r = await runWeeklyDigest(
      fakeSupabase(baseTables({ push_subscriptions: [{ member_id: null }] }), { biggest_score_movers: MOVERS }),
      { now: MONDAY, send });
    expect(r.skipped).toBe('no_subscription');
    expect(send.calls).toHaveLength(0);
  });

  test('skips: claimed subscriber who is not in this season', async () => {
    const send = sendSpy();
    const r = await runWeeklyDigest(
      fakeSupabase(baseTables({ push_subscriptions: [{ member_id: 'old' }] }), { biggest_score_movers: MOVERS }),
      { now: MONDAY, send });
    expect(r.skipped).toBe('no_subscription');
    expect(send.calls).toHaveLength(0);
  });
});

describe('api/push.js ?action=weekly-digest gating', () => {
  const handler = require('../../api/push');
  function fakeRes() {
    const res = { statusCode: null, body: null };
    res.status = (c) => { res.statusCode = c; return res; };
    res.json = (b) => { res.body = b; return res; };
    return res;
  }
  const OLD = process.env.CRON_SECRET;
  beforeAll(() => { process.env.CRON_SECRET = 'test-secret'; });
  afterAll(() => { process.env.CRON_SECRET = OLD; });

  test('401 without the CRON_SECRET bearer', async () => {
    const res = fakeRes();
    await handler({ method: 'POST', query: { action: 'weekly-digest' }, headers: {}, body: {} }, res);
    expect(res.statusCode).toBe(401);
  });

  test('401 with the wrong bearer', async () => {
    const res = fakeRes();
    await handler({ method: 'POST', query: { action: 'weekly-digest' }, headers: { authorization: 'Bearer nope' }, body: {} }, res);
    expect(res.statusCode).toBe(401);
  });
});
