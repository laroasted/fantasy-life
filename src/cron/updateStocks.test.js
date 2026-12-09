/**
 * @jest-environment node
 */
// api/cron/update-stocks.js: unknown tickers are reported as unmatched
// (roadmap 6b-2) instead of only logged, while transient Yahoo failures
// still just preserve the stored score. Real handler, in-memory Supabase
// fake, stubbed fetch.

jest.mock('@supabase/supabase-js', () => ({ createClient: () => global.__fakeDb.client }));
jest.mock('../../api/_lib/push', () => ({ writeScoreEventsAndNotify: jest.fn(async () => {}) }));

function createFakeDb(tables) {
  function builder(table) {
    const filters = [];
    let op = 'select', payload = null, single = false;
    const q = {};
    ['order', 'limit', 'lt', 'not', 'gte', 'lte'].forEach((m) => { q[m] = () => q; });
    Object.assign(q, {
      select() { return q; },
      eq(col, val) { filters.push((r) => r[col] === val); return q; },
      in(col, vals) { filters.push((r) => vals.includes(r[col])); return q; },
      single() { single = true; return q; },
      update(obj) { op = 'update'; payload = obj; return q; },
      insert(rows) { op = 'insert'; payload = rows; return q; },
      delete() { op = 'delete'; return q; },
      then(resolve, reject) { return Promise.resolve(run()).then(resolve, reject); },
    });
    function run() {
      const rows = tables[table] || (tables[table] = []);
      const match = (r) => filters.every((f) => f(r));
      if (op === 'insert') { (Array.isArray(payload) ? payload : [payload]).forEach((r) => rows.push({ ...r })); return { data: null, error: null }; }
      if (op === 'delete') return { data: null, error: null };
      if (op === 'update') { const hit = rows.filter(match); hit.forEach((r) => Object.assign(r, payload)); return { data: hit.map((r) => ({ ...r })), error: null }; }
      const out = rows.filter(match).map((r) => ({ ...r }));
      return single ? { data: out[0] || null, error: out[0] ? null : { message: 'no rows' } } : { data: out, error: null };
    }
    return q;
  }
  return { tables, client: { from: builder } };
}

const PRICES = { AAPL: 220, MSFT: 500 };

// Yahoo chart stub: known symbols get a price, unknown ones Yahoo's 404.
function installFetch({ status } = {}) {
  global.fetch = jest.fn(async (url) => {
    const symbol = decodeURIComponent(url.split('/chart/')[1].split('?')[0]);
    if (status) return { ok: false, status, json: async () => ({}) };
    if (PRICES[symbol] == null) {
      return { ok: false, status: 404, json: async () => ({ chart: { result: null, error: { code: 'Not Found', description: 'No data found, symbol may be delisted' } } }) };
    }
    return { ok: true, status: 200, json: async () => ({ chart: { result: [{ meta: { regularMarketPrice: PRICES[symbol] }, events: {} }], error: null } }) };
  });
}

function seed(tickers) {
  return {
    seasons: [{ year: 2026, status: 'active', locks: {}, draft_date: '2026-02-13' }],
    members: tickers.map((_, i) => ({ id: 'm' + i, name: 'M' + i })),
    picks: tickers.map((t, i) => ({ id: i + 1, season_year: 2026, category: 'Stock', member_id: 'm' + i, pick: t, base: 5 })),
    stock_prices: tickers.map((_, i) => ({ pick_id: i + 1, open_price: 100, split_adjusted_through: null, pre_split_open_price: null })),
  };
}

let cron, extractUnmatched, extractNoneMatched;
beforeAll(() => {
  process.env.CRON_SECRET = 'test-secret';
  process.env.SUPABASE_SERVICE_KEY = 'test-service-key';
  cron = require('../../api/cron/update-stocks');
  ({ extractUnmatched, extractNoneMatched } = require('../../api/_lib/cronRuns').__testing);
});
beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

async function runCron() {
  const res = { statusCode: 200, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  await cron({ headers: { authorization: 'Bearer test-secret' } }, res);
  return res;
}

test('fetchPrice: Yahoo 404 is notFound; a 5xx is a plain failure (null)', async () => {
  installFetch();
  expect(await cron.fetchPrice('NOPE', null)).toEqual({ notFound: true });
  expect((await cron.fetchPrice('AAPL', null)).price).toBe(220);
  installFetch({ status: 503 });
  expect(await cron.fetchPrice('AAPL', null)).toBeNull();
});

test('an unknown ticker is reported as unmatched and keeps its score', async () => {
  global.__fakeDb = createFakeDb(seed(['AAPL', 'MSFT', 'APPLE']));
  installFetch();
  const res = await runCron();
  expect(res.statusCode).toBe(200);
  expect(res.body.results.Stock).toMatchObject({ status: 'updated', total: 3, unmatched: [{ member: 'm2', pick: 'APPLE' }] });
  expect(Array.isArray(res.body.rankings)).toBe(true); // existing shape kept
  expect(global.__fakeDb.tables.picks.find((p) => p.pick === 'APPLE').base).toBe(5);
  expect(extractUnmatched('update-stocks', res.body)).toEqual([{ category: 'Stock', member_id: 'm2', pick: 'APPLE' }]);
});

test('every ticker unknown → noneMatched; a Yahoo outage is not reported as unmatched', async () => {
  global.__fakeDb = createFakeDb(seed(['XXXX', 'YYYY']));
  installFetch();
  let res = await runCron();
  expect(res.body.results.Stock).toMatchObject({ status: 'skipped', noneMatched: true });
  expect(extractNoneMatched(res.body)).toEqual(['Stock']);

  global.__fakeDb = createFakeDb(seed(['AAPL', 'MSFT']));
  installFetch({ status: 503 });
  res = await runCron();
  expect(res.body.results.Stock).toMatchObject({ status: 'skipped', unmatched: [], noneMatched: false });
  expect(extractUnmatched('update-stocks', res.body)).toEqual([]);
});

// api/_lib/refreshCooldowns.js treats an HTTP-200 run whose summary.message
// matches NO_DATA_MESSAGES[job] as "got nothing" (it doesn't start a
// Refresh cooldown). These keep each cron's no-data message in step with
// its pattern so a wording change can't silently break that.
describe('no-data messages still match refreshCooldowns patterns', () => {
  const fs = require('fs');
  const path = require('path');
  const { NO_DATA_MESSAGES } = require('../../api/_lib/refreshCooldowns');

  test('update-stocks: the real all-failed run', async () => {
    global.__fakeDb = createFakeDb(seed(['AAPL']));
    installFetch({ status: 503 });
    const res = await runCron();
    expect(res.statusCode).toBe(200);
    expect(res.body.message).toMatch(NO_DATA_MESSAGES['update-stocks']);
  });

  test.each([
    ['update-country', /message: '(IMF live fetch failed[^']*)'/],
    ['update-billboard', /message: '(No chart data cached yet[^']*)'/],
  ])('%s: the message literal in the cron source', (job, literal) => {
    const src = fs.readFileSync(path.join(__dirname, '../../api/cron', job + '.js'), 'utf8');
    const m = src.match(literal);
    expect(m).not.toBeNull();
    expect(m[1]).toMatch(NO_DATA_MESSAGES[job]);
  });
});
