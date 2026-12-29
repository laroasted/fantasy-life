/**
 * @jest-environment node
 */
// Which MLS season each fantasy year scores (api/_lib/mlsSeason.js), run
// through the real update-sports handler on fixed dates with a fake ESPN.

jest.mock('@supabase/supabase-js', () => ({ createClient: () => global.__client }));
jest.mock('../../api/_lib/push', () => ({ writeScoreEventsAndNotify: jest.fn(async () => {}) }));
jest.mock('../../api/_lib/fantasyYear', () => ({ resolveOscarNight: async (y) => `${y + 1}-03-12`, fetchWikipediaWikitext: async () => null }));

// Set before the require: the cron reads its key when it loads.
const OLD = { CRON_SECRET: process.env.CRON_SECRET, SUPABASE_SERVICE_KEY: process.env.SUPABASE_SERVICE_KEY };
process.env.CRON_SECRET = 'test-secret';
process.env.SUPABASE_SERVICE_KEY = 'k';

const cron = require('../../api/cron/update-sports');
const { isSportBaseActive, bonusConfigFor, buildPointsRateModel } = require('../../api/cron/update-projections').__testing;
const { mlsSeason } = require('../../api/_lib/mlsSeason');
const { computePlayoffTier } = cron;

const MISSED = '__MISSED_PLAYOFFS__'; // MISSED_PLAYOFFS_ROUND_NAME
const RealDate = Date;
function setNow(iso) {
  global.Date = class extends RealDate {
    constructor(...a) { super(...(a.length ? a : [iso])); }
    static now() { return RealDate.parse(iso); }
  };
}

function fakeDb(tables) {
  return { from(table) {
    const filters = []; let op = 'select', payload, single = false;
    const q = {};
    ['select', 'order', 'limit', 'lt', 'not', 'gte', 'lte', 'is'].forEach((m) => { q[m] = () => q; });
    Object.assign(q, {
      eq(c, v) { filters.push((r) => r[c] === v); return q; }, in(c, v) { filters.push((r) => v.includes(r[c])); return q; },
      single() { single = true; return q; }, maybeSingle() { single = true; return q; },
      update(p) { op = 'update'; payload = p; return q; }, insert(p) { op = 'insert'; payload = p; return q; }, delete() { op = 'delete'; return q; },
      then(ok, bad) {
        const all = tables[table] || (tables[table] = []);
        const hit = all.filter((r) => filters.every((f) => f(r)));
        if (op === 'insert') all.push(...[].concat(payload));
        if (op === 'update') hit.forEach((r) => Object.assign(r, payload));
        if (op === 'delete') tables[table] = all.filter((r) => !hit.includes(r));
        return Promise.resolve({ data: single ? hit[0] || null : hit.map((r) => ({ ...r })), error: null }).then(ok, bad);
      },
    });
    return q;
  } };
}

const team = (id, name, pts) => ({ team: { id, displayName: name, name }, stats: [{ name: 'points', value: pts }, { name: 'wins', value: 1 }, { name: 'ties', value: 0 }, { name: 'losses', value: 0 }] });
const cupFinal = { name: 'LAFC at Inter Miami CF', competitions: [{ status: { type: { completed: true } }, altGameNote: 'MLS Cup' }] };
const game = (won, text) => ({ seasonType: { id: '6', name: text }, date: '2027-05-29T00:00Z', competitions: [{ status: { type: { completed: true } }, competitors: [{ team: { id: '1' }, winner: won }, { team: { id: '2', displayName: 'Other' }, winner: !won }] }] });

async function run(year, now, { cup = false, rounds = [] } = {}) {
  setNow(now);
  const tables = {
    seasons: [{ id: 1, year, status: 'active', locks: {}, auto_lock_fired: {} }],
    members: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }],
    picks: [
      { id: 1, season_year: year, category: 'MLS', member_id: 'a', pick: 'LAFC', base: 0, bonus: 0 },
      { id: 2, season_year: year, category: 'MLS', member_id: 'b', pick: 'Inter Miami CF', base: 0, bonus: 0 },
    ],
    sport_rounds: rounds,
  };
  global.__client = fakeDb(tables);
  global.fetch = async (url) => ({ ok: true, status: 200, text: async () => '', json: async () => {
    if (url.includes('/standings')) return { standings: { entries: [team('1', 'LAFC', 30), team('2', 'Inter Miami CF', 20)] } };
    if (url.includes('/scoreboard')) return cup ? { leagues: [{ season: { type: { name: 'MLS Cup' } } }], events: [cupFinal] } : { events: [] };
    if (url.includes('/teams/1/')) return { events: [game(true, 'MLS Cup')] };
    return { events: [] };
  } });
  const res = { status() { return res; }, json(b) { res.body = b; return res; } };
  await cron({ headers: { authorization: 'Bearer test-secret' } }, res);
  // Proves the league was really processed, so "not scored" can't pass by default.
  expect(res.body.results.MLS).toMatchObject({ updated: 2, total: 2 });
  return tables;
}

afterAll(() => Object.entries(OLD).forEach(([k, v]) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; }));
beforeEach(() => ['log', 'warn', 'error'].forEach((m) => jest.spyOn(console, m).mockImplementation(() => {})));
afterEach(() => { global.Date = RealDate; jest.restoreAllMocks(); });

test.each([
  [2026, '2026-10-10T06:00:00Z', true, 'fall 2026 season'],
  [2026, '2027-02-25T06:00:00Z', false, 'the sprint season has started, but 2026 is still the active year'],
  [2027, '2027-03-20T06:00:00Z', true, 'sprint season, right after the draft'],
  [2027, '2027-05-20T06:00:00Z', true, 'sprint playoffs'],
  [2027, '2027-08-20T06:00:00Z', false, 'the 2027-28 season is not scored'],
  [2027, '2028-03-05T06:00:00Z', false, '2027 still active, ESPN shows 2027-28'],
  [2028, '2028-04-20T06:00:00Z', false, 'end of 2027-28: bonus only'],
  [2028, '2028-07-10T06:00:00Z', false, 'before the 2028-29 season starts'],
  [2028, '2028-09-10T06:00:00Z', true, '2028-29 season'],
  [2028, '2029-03-10T06:00:00Z', true, 'up to Oscar night'],
  [2028, '2029-03-20T06:00:00Z', false, 'after Oscar night'],
])('%i fantasy year on %s: base scored = %s (%s)', async (year, now, scored) => {
  const { picks } = await run(year, now);
  expect(picks.map((p) => p.base)).toEqual(scored ? [2, 1] : [0, 0]);
});

test.each([
  [2027, '2027-05-30T06:00:00Z', ['MLS|base', 'MLS|bonus']],
  [2028, '2028-05-30T06:00:00Z', ['MLS|bonus']],
])('%i: May MLS Cup is the bonus, and locks %s', async (year, now, locked) => {
  const { picks, seasons } = await run(year, now, { cup: true });
  expect(picks[0]).toMatchObject({ bonus: 10, bonus_note: 'Won MLS Cup' });
  expect(Object.keys(seasons[0].auto_lock_fired).filter((k) => k.startsWith('MLS')).sort()).toEqual(locked);
});

test('a 2027 "missed the playoffs" row is still there in the fall', async () => {
  const name = MISSED;
  const { sport_rounds: rows } = await run(2027, '2027-10-01T06:00:00Z', { rounds: [{ id: 9, pick_id: 2, round_name: name }] });
  expect(rows).toHaveLength(1);
});

// In March ESPN still shows the playoffs that ended just before the draft.
test.each([
  ['the last Super Bowl', '2027-02-14T23:30Z', '2027-03-16T06:00:00Z', 0, []],
  ["this season's Super Bowl", '2028-02-13T23:30Z', '2028-02-15T06:00:00Z', 10, ['NFL|base', 'NFL|bonus']],
])('NFL picks and %s', async (_, date, now, bonus, locked) => {
  setNow(now);
  const superBowl = { date, name: 'Super Bowl', season: { type: 3 }, competitions: [{ status: { type: { completed: true } }, notes: [{ headline: 'Super Bowl' }],
    competitors: [{ team: { id: '1' }, winner: true }, { team: { id: '2', displayName: 'Other' }, winner: false }] }] };
  const tables = {
    seasons: [{ id: 1, year: 2027, status: 'active', locks: {}, auto_lock_fired: {}, fy_start: '2027-03-14' }],
    members: [{ id: 'a', name: 'A' }],
    picks: [{ id: 1, season_year: 2027, category: 'NFL', member_id: 'a', pick: 'Bears', base: 0, bonus: 0 }],
  };
  global.__client = fakeDb(tables);
  global.fetch = async (url) => ({ ok: true, status: 200, text: async () => '', json: async () => (
    url.includes('/standings') ? { standings: { entries: [team('1', 'Chicago Bears', 0)] } } : { events: [superBowl] }) });
  const res = { status() { return res; }, json(b) { res.body = b; return res; } };
  await cron({ headers: { authorization: 'Bearer test-secret' } }, res);
  expect(res.body.results.NFL).toMatchObject({ updated: 1 });
  expect(tables.picks[0].bonus).toBe(bonus);
  expect(Object.keys(tables.seasons[0].auto_lock_fired).sort()).toEqual(locked);
});

describe('playoff rounds', () => {
  const g = (text, won) => ({ completed: true, won, text, dateMs: 1, opponent: 'X' });
  test('2027: one loss in Round One is out, one win moves on', () => {
    const { rounds } = mlsSeason(2027);
    expect(computePlayoffTier([g('Eastern Conference Playoffs - Round One', false)], rounds)).toEqual({ tier: 2, label: 'Lost Round One' });
    expect(computePlayoffTier([g('Eastern Conference Playoffs - Round One', true)], rounds).label).toBe('Won Round One — advancing');
    expect(computePlayoffTier([g('Western Conference Playoffs - Semifinals', false)], rounds).tier).toBe(3);
    expect(computePlayoffTier([g('Western Conference Playoffs - Conference Final', false)], rounds).tier).toBe(5);
  });
  test('2028: quarterfinal losers get 3, semifinal losers 5', () => {
    const { rounds } = mlsSeason(2028);
    expect(computePlayoffTier([g('MLS Playoffs - Quarterfinals', false)], rounds).tier).toBe(3);
    expect(computePlayoffTier([g('MLS Playoffs - Semifinals', false)], rounds)).toEqual({ tier: 5, label: 'Lost Semifinals' });
  });
});

describe('projections agree', () => {
  const at = (s) => new Date(s);
  test('active windows', () => {
    expect(isSportBaseActive('MLS', 2026, at('2026-12-10'))).toBe(true);
    expect(isSportBaseActive('MLS', 2027, at('2027-04-10'))).toBe(true);
    expect(isSportBaseActive('MLS', 2027, at('2027-09-10'))).toBe(false);
    expect(isSportBaseActive('MLS', 2027, at('2028-03-05'))).toBe(false);
    expect(isSportBaseActive('MLS', 2028, at('2028-09-10'))).toBe(true);
  });
  test('the sprint season projects a 14-game season and a 16-team bracket', () => {
    const cfg = bonusConfigFor('MLS', 2027, at('2027-04-10'));
    expect(cfg.targetYear).toBe(2027);
    expect(cfg.tierValues.filter((v) => v === 2)).toHaveLength(8);
    expect(bonusConfigFor('MLS', 2026, at('2026-11-10')).tierValues.filter((v) => v === 2)).toHaveLength(10);
    expect(bonusConfigFor('MLS', 2028, at('2028-09-10'))).toBeNull(); // cup already decided in May
    const [m] = buildPointsRateModel([{ id: 1, member_id: 'a', pick: 'LAFC', metric: 28, record: '9-1-4 · 28 pts' }], 'MLS', 2027, {});
    expect(m.sourceNote).toBe('static:regular_season_complete_no_games_remaining');
  });
});
