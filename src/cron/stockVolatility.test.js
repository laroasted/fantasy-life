/**
 * @jest-environment node
 */
// Stock used to be runStatic'd: p10/p50/p90 always null, zero modeled
// movement in either direction (api/cron/update-projections.js). This
// covers the replacement — a real, zero-centered spread from each pick's
// own historical daily volatility (Yahoo Finance), unclamped so a stock
// can be projected to fall, not just rise.

jest.mock("@supabase/supabase-js", () => ({ createClient: jest.fn() }));

process.env.CRON_SECRET = "s";
process.env.SUPABASE_SERVICE_KEY = "k";
const handler = require("../../api/cron/update-projections");
const { buildStockVolatilityModel, fetchDailyVolatility, tradingDaysRemaining } = handler.__testing;

const ownerNameById = { m1: "Alice" };
const pick = (ticker, metric) => ({ id: 1, member_id: "m1", pick: ticker, metric });
const at = (s) => new Date(s);

afterEach(() => { jest.restoreAllMocks(); delete global.fetch; });

function chartJson(closes) {
  return { chart: { result: [{ indicators: { quote: [{ close: closes }] } }] } };
}

describe("tradingDaysRemaining", () => {
  test("approximates trading days (5/7 of calendar days) until fyEnd", () => {
    expect(tradingDaysRemaining("2026-02-15", at("2026-02-01"))).toBeCloseTo(14 * 5 / 7, 1);
  });
  test("never negative once the season is over", () => {
    expect(tradingDaysRemaining("2026-01-01", at("2026-06-01"))).toBe(0);
  });
});

describe("fetchDailyVolatility", () => {
  test("computes a real stdev of daily log returns from historical closes", async () => {
    // A clean, large, alternating swing so the stdev is unambiguously > 0.
    const closes = Array.from({ length: 60 }, (_, i) => (i % 2 === 0 ? 100 : 110));
    global.fetch = jest.fn(async () => ({ ok: true, json: async () => chartJson(closes) }));
    const vol = await fetchDailyVolatility("TEST");
    expect(vol).toBeGreaterThan(0);
  });

  test("a flat, unmoving price has ~zero volatility, not null", async () => {
    const closes = Array.from({ length: 60 }, () => 100);
    global.fetch = jest.fn(async () => ({ ok: true, json: async () => chartJson(closes) }));
    expect(await fetchDailyVolatility("FLAT")).toBeCloseTo(0, 5);
  });

  test("too little history: returns null so the caller holds flat instead of guessing", async () => {
    global.fetch = jest.fn(async () => ({ ok: true, json: async () => chartJson([100, 101, 102]) }));
    expect(await fetchDailyVolatility("NEW")).toBeNull();
  });

  test("fetch failure: returns null, never throws", async () => {
    global.fetch = jest.fn(async () => { throw new Error("network down"); });
    expect(await fetchDailyVolatility("DOWN")).toBeNull();
  });
});

describe("buildStockVolatilityModel", () => {
  test("season over: held flat, zero variance, confidence low", async () => {
    const [model] = await buildStockVolatilityModel([pick("AAPL", 5)], "2026-01-01", ownerNameById, at("2026-06-01"));
    expect(model.sourceNote).toBe("static:season_over_no_trading_days_remaining");
    expect(model.deltaSampler()).toBe(0);
    expect(model.confidence).toBe("low");
  });

  test("no historical volatility available: held flat, not an invented guess", async () => {
    global.fetch = jest.fn(async () => { throw new Error("network down"); });
    const [model] = await buildStockVolatilityModel([pick("AAPL", 5)], "2026-12-31", ownerNameById, at("2026-06-01"));
    expect(model.sourceNote).toBe("fallback:no_historical_volatility(held_flat)");
    expect(model.deltaSampler()).toBe(0);
  });

  test("real volatility available: unclamped delta, zero-centered (no invented direction)", async () => {
    const closes = Array.from({ length: 60 }, (_, i) => (i % 2 === 0 ? 100 : 108));
    global.fetch = jest.fn(async () => ({ ok: true, json: async () => chartJson(closes) }));
    const [model] = await buildStockVolatilityModel([pick("AAPL", 5)], "2026-12-31", ownerNameById, at("2026-06-01"));
    expect(model.sourceNote).toMatch(/^real_historical_volatility\(dailyVol=\d/);
    // gaussian(rng) draws u1 then u2 (api/cron/update-projections.js);
    // u2 near 0 -> cos near +1, u2 = 0.5 -> cos(pi) = -1. A stock has to
    // be allowed to move down, unlike every accumulation-style model
    // above, which clamps at 0.
    const rngSeq = (seq) => { let i = 0; return () => seq[i++ % seq.length]; };
    const up = model.deltaSampler(rngSeq([0.5, 0.001]));
    const down = model.deltaSampler(rngSeq([0.5, 0.5]));
    expect(up).toBeGreaterThan(0);
    expect(down).toBeLessThan(0);
  });
});
