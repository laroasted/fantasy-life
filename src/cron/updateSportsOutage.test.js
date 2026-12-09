/**
 * @jest-environment node
 */
// api/cron/update-sports.js handler: when ESPN returns no standings, each
// league's skip is reported as an outage (noneMatched + its picks) so
// Settings → Health and the cron_runs alert see it (roadmap 6b-2, Codex P2
// on #126). Real handler, in-memory Supabase fake, every fetch failing.

jest.mock('@supabase/supabase-js', () => ({ createClient: () => global.__fakeDb.client }));
jest.mock('../../api/_lib/push', () => ({ writeScoreEventsAndNotify: jest.fn(async () => {}) }));

function createFakeDb(tables) {
  function builder(table) {
    const filters = [];
    let op = 'select', payload = null, single = false;
    const q = {};
    ['order', 'limit', 'lt', 'not', 'gte', 'lte', 'is'].forEach((m) => { q[m] = () => q; });
    Object.assign(q, {
      select() { return q; },
      eq(col, val) { filters.push((r) => r[col] === val); return q; },
      in(col, vals) { filters.push((r) => vals.includes(r[col])); return q; },
      single() { single = true; return q; },
      maybeSingle() { single = true; return q; },
      update(obj) { op = 'update'; payload = obj; return q; },
      insert(rows) { op = 'insert'; payload = rows; return q; },
      delete() { op = 'delete'; return q; },
      then(resolve, reject) { return Promise.resolve(run()).then(resolve, reject); },
    });
    function run() {
      const rows = tables[table] || (tables[table] = []);
      const match = (r) => filters.every((f) => f(r));
      if (op === 'insert' || op === 'delete') return { data: null, error: null };
      if (op === 'update') { const hit = rows.filter(match); hit.forEach((r) => Object.assign(r, payload)); return { data: hit.map((r) => ({ ...r })), error: null }; }
      const out = rows.filter(match).map((r) => ({ ...r }));
      return single ? { data: out[0] || null, error: out[0] ? null : { message: 'no rows' } } : { data: out, error: null };
    }
    return q;
  }
  return { tables, client: { from: builder } };
}

beforeAll(() => {
  process.env.CRON_SECRET = 'test-secret';
  process.env.SUPABASE_SERVICE_KEY = 'test-service-key';
});
beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

test('no ESPN standings → each league with picks is reported as an outage', async () => {
  global.__fakeDb = createFakeDb({
    seasons: [{ id: 1, year: 2026, status: 'active', locks: {}, auto_lock_fired: {} }],
    members: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }],
    picks: [
      { id: 1, season_year: 2026, category: 'MLS', member_id: 'a', pick: 'LAFC', base: 3, bonus: 0 },
      { id: 2, season_year: 2026, category: 'MLS', member_id: 'b', pick: 'LA Galaxy', base: 2, bonus: 0 },
    ],
  });
  global.fetch = jest.fn(async () => ({ ok: false, status: 503, json: async () => ({}), text: async () => '' }));
  const cron = require('../../api/cron/update-sports');
  const res = { statusCode: 200, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  await cron({ headers: { authorization: 'Bearer test-secret' } }, res);

  expect(res.statusCode).toBe(200);
  expect(res.body.results.MLS).toMatchObject({ status: 'skipped', reason: 'no ESPN data', noneMatched: true, unmatched: ['LAFC', 'LA Galaxy'] });
  expect(res.body.results.NBA).toMatchObject({ status: 'skipped', reason: 'no picks' }); // no picks: nothing to report
  const { extractNoneMatched, extractUnmatched } = require('../../api/_lib/cronRuns').__testing;
  expect(extractNoneMatched(res.body)).toEqual(['MLS']);
  expect(extractUnmatched('update-sports', res.body)).toHaveLength(2);
  expect(global.__fakeDb.tables.picks.map((p) => p.base)).toEqual([3, 2]); // scores untouched
});
