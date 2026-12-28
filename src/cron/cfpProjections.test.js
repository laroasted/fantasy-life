/**
 * @jest-environment node
 */
// Teams that missed the CFP used to get a phantom +2 in projections because
// title odds still listed them (api/cron/update-projections.js).

jest.mock("@supabase/supabase-js", () => ({ createClient: jest.fn() }));

process.env.CRON_SECRET = "s";
process.env.SUPABASE_SERVICE_KEY = "k";
const { createClient } = require("@supabase/supabase-js");
const handler = require("../../api/cron/update-projections");
const { cfpDecidedPickIds } = handler.__testing;

const row = (pick_id, round_name, result) => ({ pick_id, round_name, result });
const ROWS = [
  row(1, "CFP First Round", "Bye"),
  row(2, "CFP First Round", "Won"),
  row(3, "CFP First Round", "Lost"),
  row(4, "Bowl Game", "Won"),
];
const decided = (rows, date) => [...cfpDecidedPickIds([1, 2, 3, 4, 5], rows, 2026, new Date(date))].sort();

describe("cfpDecidedPickIds", () => {
  test("after the first round: losers and teams outside the field are decided", () => {
    expect(decided(ROWS, "2026-12-28T09:00:00Z")).toEqual([3, 4, 5]);
    expect(decided(ROWS, "2027-01-15T09:00:00Z")).toEqual([3, 4, 5]);
  });
  test("before the first round ends, a missing row doesn't rule a team out", () => {
    expect(decided([row(1, "CFP First Round", "Bye")], "2026-12-10T09:00:00Z")).toEqual([]);
    expect(decided(ROWS, "2026-12-19T09:00:00Z")).toEqual([3]);
  });
  test("no CFP rows at all rules nobody out", () => {
    expect(decided([], "2026-12-28T09:00:00Z")).toEqual([]);
    expect(decided([row(4, "Bowl Game", "Won")], "2026-12-28T09:00:00Z")).toEqual([]);
    expect(decided(null, "2026-12-28T09:00:00Z")).toEqual([]);
  });
});

describe("the projections cron", () => {
  const PICKS = [["Georgia", 2], ["Miami", 2], ["Texas Tech", 2], ["Alabama", 1], ["Oregon", 0]]
    .map(([pick, bonus], i) => ({ id: i + 1, member_id: "m" + (i + 1), category: "NCAAF", pick, base: 5 - i, bonus, total: 5 - i + bonus, metric: 100 - i, record: null }));
  // Oregon missed the field but the market still lists it.
  const MARKET = { title: "NCAA Football: 2027 National Champion", active: true, closed: false,
    markets: [["Georgia", 0.4], ["Miami", 0.2], ["Texas Tech", 0.02], ["Alabama", 0.015], ["Oregon", 0.01]].map(([team, price]) => ({
      question: `Will ${team} win the 2027 College Football National Championship?`, groupItemTitle: team, active: true,
      outcomes: '["Yes","No"]', outcomePrices: JSON.stringify([String(price), String(1 - price)]),
    })) };

  async function run(sportRounds) {
    const saved = {};
    createClient.mockReturnValue({ from: (table) => {
      const data = { seasons: { year: 2026, locks: {}, fy_start: "2026-02-13", fy_end: "2027-03-31" }, picks: PICKS, members: [] }[table] || (table === "sport_rounds" ? sportRounds.data : []);
      const q = { then: (ok, bad) => Promise.resolve({ data, error: table === "sport_rounds" ? sportRounds.error || null : null }).then(ok, bad) };
      ["select", "eq", "in", "order", "limit", "lt", "gte", "lte", "single", "maybeSingle", "insert", "delete"].forEach((k) => { q[k] = () => q; });
      q.upsert = (rows) => { rows.forEach((r) => { saved[r.pick_id] = [r.projected_bonus_ev, r.note]; }); return q; };
      return q;
    } });
    global.fetch = jest.fn(async () => ({ ok: true, status: 200, headers: { get: () => "application/json" }, json: async () => ({ events: [MARKET] }), text: async () => JSON.stringify({ events: [MARKET] }) }));
    const res = { status() { return this; }, json() { return this; }, setHeader() {} };
    await handler({ headers: { authorization: "Bearer s" }, query: {} }, res);
    return saved;
  }

  beforeEach(() => {
    jest.useFakeTimers({ now: new Date("2026-12-28T09:00:00Z"), doNotFake: ["setTimeout", "setImmediate", "nextTick"] });
    jest.spyOn(console, "log").mockImplementation(() => {});
    jest.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

  test("only teams still alive get a bracket slot; the rest keep what they banked", async () => {
    const saved = await run({ data: ROWS });
    expect(saved[1]).toEqual([10, "Projected to win the CFP National Championship"]);
    expect(saved[2]).toEqual([7, "Projected to lose the CFP National Championship"]);
    expect(saved[3]).toEqual([2, null]);
    expect(saved[4]).toEqual([1, null]);
    expect(saved[5]).toEqual([0, null]);
  });

  test("falls back to odds alone if the round rows can't be read", async () => {
    const saved = await run({ data: null, error: { message: "down" } });
    expect(saved[1][0]).toBe(10);
    expect(saved[5][0]).toBe(3);
  });
});
