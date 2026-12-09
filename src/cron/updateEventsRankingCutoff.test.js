/**
 * @jest-environment node
 */
// update-events.js: a Tennis/Golf pick missing from ESPN's rankings list
// (ATP JSON stops at 150, the golf page at 200) is checked against ESPN's
// player search. A real player ranked below the list is reported as
// below_ranking_list, not unmatched; only a name search can't find stays
// unmatched, and a failed search changes nothing (api/_lib/athleteSearch.js).

jest.mock('@supabase/supabase-js', () => ({ createClient: () => global.__fakeDb.client }));
jest.mock('../../api/_lib/push', () => ({ writeScoreEventsAndNotify: jest.fn(async () => {}) }));

const { findEspnPlayer } = require('../../api/_lib/athleteSearch');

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

const json = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });
const down = () => ({ ok: false, status: 503, json: async () => ({}), text: async () => '' });

const ATP = {
  rankings: [{ name: 'ATP', ranks: [
    { current: 1, points: 10350, athlete: { displayName: 'Alexander Zverev' } },
    { current: 150, points: 386, athlete: { displayName: 'Darwin Blanch' } },
  ] }],
};
const searchItem = (displayName, sport, league, id) => ({ id: String(id), displayName, type: 'player', sport, league });
const SEARCH = {
  'holger rune': { items: [searchItem('Holger Rune', 'tennis', 'atp', 3659)] },
  'tiger woods': { items: [searchItem('Tiger Woods', 'golf', 'pga', 462)] },
  // Same surname, different player: the strict matcher must not accept it.
  'casper rune': { items: [searchItem('Holger Rune', 'tennis', 'atp', 3659)] },
};

// Routes the cron's fetches: ATP rankings, player search (by query), and
// everything else (majors, Wikipedia, F1, golf) down.
function installFetch({ searchDown = false } = {}) {
  global.fetch = jest.fn(async (url) => {
    const u = String(url);
    if (u.includes('/tennis/atp/rankings')) return json(ATP);
    if (u.startsWith('https://site.web.api.espn.com/apis/common/v3/search')) {
      if (searchDown) return down();
      const q = decodeURIComponent(new URL(u).searchParams.get('query')).toLowerCase();
      return json(SEARCH[q] || { items: [] });
    }
    return down();
  });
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

async function runTennis(picks, fetchOpts) {
  global.__fakeDb = createFakeDb({
    seasons: [{ id: 1, year: 2026, status: 'active', locks: {}, fy_start: null, fy_end: null }],
    members: picks.map((p) => ({ id: p.member_id, name: p.member_id.toUpperCase() })),
    picks: picks.map((p, i) => ({ id: i + 1, season_year: 2026, category: 'Tennis', bonus: 0, bonus_note: null, ...p })),
  });
  installFetch(fetchOpts);
  const cron = require('../../api/cron/update-events');
  const res = { statusCode: 200, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  await cron({ headers: { authorization: 'Bearer test-secret' } }, res);
  return res;
}

const rowFor = (res, pick) => res.body.results.Tennis.rankings.find((r) => r.pick === pick);

describe('update-events Tennis ranking cutoff', () => {
  const PICKS = [
    { member_id: 'adam', pick: 'Alexander Zverev', base: 1 },
    { member_id: 'beth', pick: 'Darwin Blanch', base: 1 },
    { member_id: 'alan', pick: 'Holger Rune', base: 1 },
    { member_id: 'cara', pick: 'Holgr Rnue', base: 1 },
  ];

  test('ranked in the list: scored from its points, no search', async () => {
    const res = await runTennis(PICKS);
    expect(rowFor(res, 'Alexander Zverev')).toMatchObject({ espnMatch: 'Alexander Zverev', metric: 10350, record: '10,350 pts' });
    expect(rowFor(res, 'Alexander Zverev').status).toBeUndefined();
    const searched = global.fetch.mock.calls.map((c) => String(c[0])).filter((u) => u.includes('/common/v3/search'));
    expect(searched.some((u) => /Zverev|Blanch/.test(u))).toBe(false);
  });

  test('real player below the list: below_ranking_list, last-place metric, not unmatched', async () => {
    const res = await runTennis(PICKS);
    expect(rowFor(res, 'Holger Rune')).toMatchObject({ espnMatch: 'Holger Rune', status: 'below_ranking_list', metric: 0, record: 'Outside ESPN top 2' });
    const { extractUnmatched } = require('../../api/_lib/cronRuns').__testing;
    expect(extractUnmatched('update-events', res.body)).toEqual([{ category: 'Tennis', member_id: 'cara', pick: 'Holgr Rnue' }]);
    const db = global.__fakeDb.tables.picks;
    expect(db.find((p) => p.pick === 'Holger Rune').record).toBe('Outside ESPN top 2');
  });

  test('truly unknown name stays unmatched ("Not found")', async () => {
    const res = await runTennis(PICKS);
    expect(rowFor(res, 'Holgr Rnue')).toMatchObject({ espnMatch: 'Not found', metric: 0, record: 'Not found' });
    expect(rowFor(res, 'Holgr Rnue').status).toBeUndefined();
  });

  test('a same-surname search hit is not accepted', async () => {
    const res = await runTennis([PICKS[0], { member_id: 'dan', pick: 'Casper Rune', base: 1 }]);
    expect(rowFor(res, 'Casper Rune')).toMatchObject({ espnMatch: 'Not found' });
  });

  test('search failing: pick stays unmatched and every score matches the no-search result', async () => {
    const ok = await runTennis(PICKS);
    const okScores = global.__fakeDb.tables.picks.map((p) => [p.pick, p.base, p.metric]);
    const res = await runTennis(PICKS, { searchDown: true });
    expect(rowFor(res, 'Holger Rune')).toMatchObject({ espnMatch: 'Not found', record: 'Not found' });
    const { extractUnmatched } = require('../../api/_lib/cronRuns').__testing;
    expect(extractUnmatched('update-events', res.body).map((u) => u.pick).sort()).toEqual(['Holger Rune', 'Holgr Rnue']);
    expect(global.__fakeDb.tables.picks.map((p) => [p.pick, p.base, p.metric])).toEqual(okScores);
    expect(ok.statusCode).toBe(200);
  });

  test('nothing in the list matched (outage): no searches, still flagged noneMatched', async () => {
    const res = await runTennis([{ member_id: 'alan', pick: 'Holger Rune', base: 5 }, { member_id: 'cara', pick: 'Holgr Rnue', base: 4 }]);
    expect(res.body.results.Tennis).toMatchObject({ status: 'skipped', noneMatched: true });
    expect(res.body.results.Tennis.unmatched).toHaveLength(2);
    expect(global.fetch.mock.calls.some((c) => String(c[0]).includes('/common/v3/search'))).toBe(false);
    expect(global.__fakeDb.tables.picks.map((p) => p.base)).toEqual([5, 4]);
  });
});

describe('findEspnPlayer', () => {
  const strict = (name, list) => list.find((c) => c.name.toLowerCase() === name.toLowerCase()) || null;

  test('finds a golfer by sport, with any league', async () => {
    installFetch();
    await expect(findEspnPlayer('Tiger Woods', { sport: 'golf', match: strict })).resolves.toEqual({ status: 'found', name: 'Tiger Woods', id: '462' });
  });
  test('ignores a same-name player in another sport or league', async () => {
    installFetch();
    await expect(findEspnPlayer('Tiger Woods', { sport: 'tennis', match: strict })).resolves.toEqual({ status: 'not_found' });
    await expect(findEspnPlayer('Holger Rune', { sport: 'tennis', league: 'wta', match: strict })).resolves.toEqual({ status: 'not_found' });
  });
  test('HTTP failure, thrown fetch and a bad body are errors, not not_found', async () => {
    global.fetch = jest.fn(async () => down());
    await expect(findEspnPlayer('Holger Rune', { sport: 'tennis', match: strict })).resolves.toMatchObject({ status: 'error', error: 'HTTP 503' });
    global.fetch = jest.fn(async () => { throw new Error('The operation was aborted due to timeout'); });
    await expect(findEspnPlayer('Holger Rune', { sport: 'tennis', match: strict })).resolves.toMatchObject({ status: 'error' });
    global.fetch = jest.fn(async () => json({ unexpected: true }));
    await expect(findEspnPlayer('Holger Rune', { sport: 'tennis', match: strict })).resolves.toMatchObject({ status: 'error' });
  });
});
