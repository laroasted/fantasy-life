/**
 * @jest-environment node
 */
// Runs the real api/cron/update-college.js handler against an in-memory
// Supabase fake and stubbed ESPN responses, to check how stored espn_team
// ids (roadmap 6b) are used, backfilled, and skipped when phase26 hasn't
// been applied. Asserts on the response's per-pick rankings (espnMatch /
// apRank), which are computed whether or not today's date freezes base.

jest.mock('@supabase/supabase-js', () => ({ createClient: () => global.__fakeDb.client }));
jest.mock('../../api/_lib/push', () => ({ writeScoreEventsAndNotify: jest.fn(async () => {}) }));

const apRankings = require('./fixtures/espn-ncaaf-ap-rankings.json');

// Chainable fake: filters on eq/is/in, records updates, ignores the rest.
function createFakeDb(tables) {
  function builder(table) {
    const filters = [];
    let op = 'select', payload = null, single = false, selectCols = '';
    const q = {};
    const chain = () => q;
    ['order', 'limit', 'gte', 'lte', 'lt', 'gt', 'or', 'not', 'range', 'neq', 'ilike'].forEach((m) => { q[m] = chain; });
    Object.assign(q, {
      select(cols) { if (op === 'select') selectCols = String(cols || ''); return q; },
      eq(col, val) { filters.push((r) => r[col] === val); return q; },
      is(col, val) { filters.push((r) => (r[col] === undefined ? null : r[col]) === val); return q; },
      in(col, vals) { filters.push((r) => vals.includes(r[col])); return q; },
      single() { single = true; return q; },
      maybeSingle() { single = true; return q; },
      update(obj) { op = 'update'; payload = obj; return q; },
      insert(rows) { op = 'insert'; payload = rows; return q; },
      upsert(rows) { op = 'insert'; payload = rows; return q; },
      delete() { op = 'delete'; return q; },
      then(resolve, reject) { return Promise.resolve(run()).then(resolve, reject); },
    });
    function run() {
      const rows = tables[table] || (tables[table] = []);
      const match = (r) => filters.every((f) => f(r));
      if (table === 'picks' && tables.__noExternalColumns
        && ((op === 'select' && /external_id/.test(selectCols)) || (op === 'update' && payload && 'external_id' in payload))) {
        return { data: null, error: { code: '42703', message: 'column picks.external_id does not exist' } };
      }
      if (op === 'insert') { (Array.isArray(payload) ? payload : [payload]).forEach((r) => rows.push({ ...r })); return { data: null, error: null }; }
      if (op === 'delete') { tables[table] = rows.filter((r) => !match(r)); return { data: null, error: null }; }
      if (op === 'update') { const hit = rows.filter(match); hit.forEach((r) => Object.assign(r, payload)); return { data: hit.map((r) => ({ ...r })), error: null }; }
      const out = rows.filter(match).map((r) => ({ ...r }));
      return single ? { data: out[0] || null, error: out[0] ? null : { message: 'no rows' } } : { data: out, error: null };
    }
    return q;
  }
  return { tables, client: { from: builder } };
}

// Full NCAAF team list: the AP fixture's ranked teams plus two unranked
// schools, including a second "Miami".
const FULL_TEAMS = [
  ...apRankings.rankings[0].ranks.map((r) => ({ ...r.team, displayName: r.team.location + ' ' + r.team.name })),
  { id: '193', location: 'Miami', name: 'RedHawks', nickname: 'Miami (OH)', abbreviation: 'M-OH', displayName: 'Miami (OH) RedHawks' },
  { id: '251', location: 'Texas', name: 'Longhorns', nickname: 'Texas', abbreviation: 'TEX', displayName: 'Texas Longhorns' },
];

function installFetch() {
  global.fetch = jest.fn(async (url) => {
    const ok = (body) => ({ ok: true, status: 200, json: async () => body });
    if (url.includes('college-football/rankings')) return ok(apRankings);
    if (url.includes('college-football/teams?')) return ok({ sports: [{ leagues: [{ teams: FULL_TEAMS.map((team) => ({ team })) }] }] });
    if (url.includes('/schedule')) return ok({ events: [] });
    return { ok: false, status: 404, json: async () => ({}) }; // NCAAB: no data
  });
}

function seed(picks) {
  return {
    seasons: [{ year: 2026, status: 'active', locks: {} }],
    members: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }, { id: 'c', name: 'C' }],
    picks: picks.map((p, i) => ({ id: i + 1, season_year: 2026, category: 'NCAAF', base: 0, bonus: 0, ...p })),
  };
}

let cron;
beforeAll(() => {
  process.env.CRON_SECRET = 'test-secret';
  process.env.SUPABASE_SERVICE_KEY = 'test-service-key';
  cron = require('../../api/cron/update-college');
});
beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  installFetch();
});
afterEach(() => jest.restoreAllMocks());

async function runCron() {
  const res = { statusCode: 200, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  await cron({ headers: { authorization: 'Bearer test-secret' } }, res);
  return res;
}
const row = (res, member) => res.body.results.NCAAF.rankings.find((r) => r.member === member);
const pickOf = (member) => global.__fakeDb.tables.picks.find((p) => p.member_id === member);

test('a stored id picks the right one of two same-named schools; name matching would not', async () => {
  global.__fakeDb = createFakeDb(seed([
    { member_id: 'a', pick: 'Miami', external_id: '193', external_source: 'espn_team' }, // Miami (OH), unranked
    { member_id: 'b', pick: 'Miami' }, // name only → ranked Miami Hurricanes, as before
  ]));
  const res = await runCron();
  expect(res.statusCode).toBe(200);
  expect(row(res, 'a')).toMatchObject({ espnMatch: 'Unranked', apRank: 'Unranked', apPoints: 0 });
  expect(row(res, 'b').espnMatch).toBe('Miami Hurricanes');
  // "Miami" is ambiguous in the full list, so b's match is not recorded.
  expect(pickOf('b').external_id).toBeUndefined();
});

test('a stored id that disagrees with the pick falls back to the name', async () => {
  global.__fakeDb = createFakeDb(seed([
    { member_id: 'a', pick: 'Ohio State', external_id: '251', external_source: 'espn_team' }, // Texas's id
  ]));
  const res = await runCron();
  expect(row(res, 'a').espnMatch).toBe('Ohio State Buckeyes');
  expect(pickOf('a').external_id).toBe('251'); // never overwritten
  expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("doesn't match the pick"));
});

test('an exact, unique name match records its id; ranked by id on the next run', async () => {
  global.__fakeDb = createFakeDb(seed([{ member_id: 'a', pick: 'Ohio State' }, { member_id: 'b', pick: 'Texas' }]));
  await runCron();
  expect(pickOf('a')).toMatchObject({ external_id: '7', external_source: 'espn_team' });
  expect(pickOf('b')).toMatchObject({ external_id: '251', external_source: 'espn_team' });
  const res = await runCron();
  expect(row(res, 'a')).toMatchObject({ espnMatch: 'Ohio State Buckeyes', apRank: 1 });
  expect(row(res, 'b').espnMatch).toBe('Unranked');
});

test('phase26 not applied: same results as before, nothing recorded', async () => {
  global.__fakeDb = createFakeDb(seed([{ member_id: 'a', pick: 'Ohio State' }, { member_id: 'b', pick: 'Miami' }]));
  global.__fakeDb.tables.__noExternalColumns = true;
  const res = await runCron();
  expect(res.statusCode).toBe(200);
  expect(row(res, 'a').espnMatch).toBe('Ohio State Buckeyes');
  expect(row(res, 'b').espnMatch).toBe('Miami Hurricanes');
  expect(pickOf('a').external_id).toBeUndefined();
});

describe('unmatched reporting (roadmap 6b-2)', () => {
  const { extractUnmatched, extractNoneMatched } = require('../../api/_lib/cronRuns').__testing;

  test('a pick in no team list is unmatched; unranked and id-resolved picks are not', async () => {
    global.__fakeDb = createFakeDb(seed([
      { member_id: 'a', pick: 'Texas' }, // unranked but a real team
      { member_id: 'b', pick: 'Texass Longhornz' }, // misspelled
      { member_id: 'c', pick: 'Miami', external_id: '193', external_source: 'espn_team' },
    ]));
    const res = await runCron();
    expect(res.body.results.NCAAF.unmatched).toEqual([{ member: 'b', pick: 'Texass Longhornz' }]);
    expect(res.body.results.NCAAF.noneMatched).toBe(false);
    expect(extractUnmatched('update-college', res.body)).toEqual([{ category: 'NCAAF', member_id: 'b', pick: 'Texass Longhornz' }]);
  });

  test('every pick missing from the team list → noneMatched (list came back wrong)', async () => {
    global.__fakeDb = createFakeDb(seed([{ member_id: 'a', pick: 'Nowhere U' }, { member_id: 'b', pick: 'Fake State' }]));
    const res = await runCron();
    expect(res.body.results.NCAAF.noneMatched).toBe(true);
    expect(extractNoneMatched(res.body)).toEqual(['NCAAF']);
  });

  test('team list unavailable → nothing reported (unknown, not unmatched)', async () => {
    global.__fakeDb = createFakeDb(seed([{ member_id: 'a', pick: 'Nowhere U' }]));
    const base = global.fetch;
    global.fetch = jest.fn(async (url) => (url.includes('/teams?') ? { ok: false, status: 503, json: async () => ({}) } : base(url)));
    const res = await runCron();
    expect(res.body.results.NCAAF.unmatched).toEqual([]);
    expect(res.body.results.NCAAF.noneMatched).toBe(false);
  });
});
