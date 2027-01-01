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
      maybeSingle() { single = true; return q; },
      update(obj) { op = 'update'; payload = obj; return q; },
      insert(rows) { op = 'insert'; payload = rows; return q; },
      upsert(row) { op = 'upsert'; payload = row; return q; },
      delete() { op = 'delete'; return q; },
      then(resolve, reject) { return Promise.resolve(run()).then(resolve, reject); },
    });
    function run() {
      // tables.__errors[table]: that table's reads fail with this error.
      if (op === 'select' && tables.__errors && tables.__errors[table]) return { data: null, error: tables.__errors[table] };
      const rows = tables[table] || (tables[table] = []);
      const match = (r) => filters.every((f) => f(r));
      if (op === 'insert') { (Array.isArray(payload) ? payload : [payload]).forEach((r) => rows.push({ ...r })); return { data: null, error: null }; }
      if (op === 'upsert') { const hit = rows.find((r) => r.pick_id === payload.pick_id); if (hit) Object.assign(hit, payload); else rows.push({ ...payload }); return { data: null, error: null }; }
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

test('a 200 reply whose body says Not Found is notFound for both prices', async () => {
  global.fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ chart: { result: null, error: { code: 'Not Found' } } }) }));
  expect(await cron.fetchPrice('NOPE', null)).toEqual({ notFound: true });
  expect(await cron.fetchOpeningPrice('NOPE', '2027-03-14')).toEqual({ notFound: true });
});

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

// A read error or a stock_prices table with no usable open price used to
// end as a 200 "No prices fetched" skip, so Stock froze with nothing in
// the run log or Health saying so. Now those runs fail (500) and write
// nothing; a few picks missing a price are reported as missingOpenPrice,
// not unmatched (that list means an unknown ticker and alerts "check spelling").
describe('stock_prices problems fail the run instead of skipping quietly', () => {
  test('a stock_prices read error (phase23 columns missing) is a 500 and touches nothing', async () => {
    const tables = seed(['AAPL', 'MSFT']);
    tables.__errors = { stock_prices: { code: '42703', message: 'column stock_prices.split_adjusted_through does not exist' } };
    global.__fakeDb = createFakeDb(tables);
    installFetch();
    const res = await runCron();
    expect(res.statusCode).toBe(500);
    expect(res.body.error).toBe('update-stocks: stock_prices read failed');
    expect(res.body.detail).toMatch(/split_adjusted_through/);
    expect(res.body.detail).toMatch(/phase23_stock_split_adjustments\.sql/);
    expect(global.fetch).not.toHaveBeenCalled();
    expect(global.__fakeDb.tables.picks.map((p) => p.base)).toEqual([5, 5]);
  });

  test('a picks read error is a 500, not "No Stock picks found"', async () => {
    const tables = seed(['AAPL']);
    tables.__errors = { picks: { code: '57014', message: 'canceling statement due to statement timeout' } };
    global.__fakeDb = createFakeDb(tables);
    installFetch();
    const res = await runCron();
    expect(res.statusCode).toBe(500);
    expect(res.body.error).toBe('update-stocks: picks read failed');
    expect(res.body.detail).not.toMatch(/phase23/);
  });

  test('no pick has an open price → 500, nothing written', async () => {
    const tables = seed(['AAPL', 'MSFT']);
    tables.stock_prices = [];
    global.__fakeDb = createFakeDb(tables);
    installFetch();
    const res = await runCron();
    expect(res.statusCode).toBe(500);
    expect(res.body.error).toBe('update-stocks: no Stock pick has an open price');
    expect(global.__fakeDb.tables.picks.map((p) => p.base)).toEqual([5, 5]);
  });

  test('one pick missing its open price is reported apart from unmatched; the rest still score', async () => {
    const tables = seed(['AAPL', 'MSFT', 'NVDA']);
    PRICES.NVDA = 150;
    tables.stock_prices = tables.stock_prices.filter((r) => r.pick_id !== 3);
    global.__fakeDb = createFakeDb(tables);
    installFetch();
    const res = await runCron();
    delete PRICES.NVDA;
    expect(res.statusCode).toBe(200);
    expect(res.body.results.Stock).toMatchObject({ status: 'updated', total: 3, unmatched: [], missingOpenPrice: [{ member: 'm2', pick: 'NVDA' }] });
    expect(global.__fakeDb.tables.picks.find((p) => p.pick === 'NVDA').base).toBe(5);
  });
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

describe('opening prices for a newly drafted season', () => {
  // Thu Mar 11, Fri Mar 12, then Mon Mar 15 2027, at the 13:30Z open. The draft is
  // Sunday evening Eastern, which is already Monday in UTC.
  const bars = [['2027-03-11', 90], ['2027-03-12', 100], ['2027-03-15', 130]];
  const yahoo = () => { global.fetch = jest.fn(async (url) => {
    const symbol = url.split('/chart/')[1].split('?')[0];
    if (symbol === 'NOPE') return { ok: false, status: 404, json: async () => ({}) };
    const result = url.includes('interval=1d')
      ? { meta: {}, timestamp: bars.map(([d]) => Date.parse(d + 'T13:30:00Z') / 1000), indicators: { quote: [{ close: bars.map(([, c]) => c) }], adjclose: [{ adjclose: bars.map(([, c]) => (symbol === 'DIV' ? c / 1.1 : c)) }] } }
      : { meta: { regularMarketPrice: symbol === 'MSFT' ? 120 : 110 }, events: {} };
    return { ok: true, status: 200, json: async () => ({ chart: { result: [result] } }) };
  }); };
  const newSeason = (tickers) => {
    const tables = seed(tickers);
    tables.seasons[0].draft_date = '2027-03-15T01:00:00Z';
    tables.stock_prices = [];
    return tables;
  };

  test('the first run uses the last close before draft day, and later runs keep it', async () => {
    global.__fakeDb = createFakeDb(newSeason(['AAPL', 'MSFT']));
    yahoo();
    expect((await runCron()).statusCode).toBe(200);
    const { picks, stock_prices: prices } = global.__fakeDb.tables;
    expect(prices.map((p) => [p.open_price, p.close_price])).toEqual([[100, 110], [100, 120]]);
    expect(picks.map((p) => p.metric)).toEqual([10, 20]);
    bars[1][1] = 50;
    await runCron();
    bars[1][1] = 100;
    expect(prices.map((p) => p.open_price)).toEqual([100, 100]);
  });

  test('a price already entered is kept, and an unknown ticker is reported as unmatched', async () => {
    const tables = newSeason(['AAPL', 'MSFT', 'NOPE']);
    tables.stock_prices = [{ pick_id: 1, open_price: 55, split_adjusted_through: null, pre_split_open_price: null }];
    global.__fakeDb = createFakeDb(tables);
    yahoo();
    const res = await runCron();
    expect(tables.stock_prices.map((p) => p.open_price)).toEqual([55, 100]);
    expect(res.body.results.Stock).toMatchObject({ unmatched: [{ member: 'm2', pick: 'NOPE' }], missingOpenPrice: [] });
  });

  test('dividends count from 2027, not before', async () => {
    const run = async (year) => {
      const tables = newSeason(['AAPL', 'DIV']);
      tables.seasons[0].year = year;
      tables.picks.forEach((p) => { p.season_year = year; });
      global.__fakeDb = createFakeDb(tables);
      yahoo();
      await runCron();
      return tables.picks.map((p) => p.metric);
    };
    expect(await run(2026)).toEqual([10, 10]);
    expect(await run(2027)).toEqual([10, 21]); // 110 × 1.1 / 100
  });
});
