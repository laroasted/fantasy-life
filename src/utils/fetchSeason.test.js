import { raw } from "./seasonPayload.fixture";
import { shapeSeasonPayload } from "./seasonPayload";

// Minimal in-memory stand-in for the two supabase-js clients storage.js
// builds at import. Only the query-builder calls fetchSeasonFromSupabase
// makes are implemented: select / eq / in / order / single, plus rpc().
const mockDb = {
  tables: {},
  rpcImpl: null,
  rpcCalls: [],
  fromCalls: [],
};

jest.mock("@supabase/supabase-js", () => {
  function builder(table) {
    const state = { filters: [], order: null, single: false };
    const b = {
      select: () => b,
      eq: (col, val) => { state.filters.push((r) => r[col] === val); return b; },
      in: (col, vals) => { state.filters.push((r) => vals.includes(r[col])); return b; },
      order: (col) => { state.order = col; return b; },
      single: () => { state.single = true; return b; },
      then: (resolve, reject) => {
        let rows = (mockDb.tables[table] || []).filter((r) => state.filters.every((f) => f(r)));
        if (state.order) {
          const c = state.order;
          rows = [...rows].sort((x, y) => (x[c] < y[c] ? -1 : x[c] > y[c] ? 1 : 0));
        }
        let res = { data: rows, error: null };
        if (state.single) {
          res = rows.length === 1
            ? { data: rows[0], error: null }
            : { data: null, error: { message: `expected 1 row, got ${rows.length}` } };
        }
        return Promise.resolve(res).then(resolve, reject);
      },
    };
    return b;
  }
  const client = {
    from: (table) => { mockDb.fromCalls.push(table); return builder(table); },
    rpc: (name, args) => {
      mockDb.rpcCalls.push({ name, args });
      return Promise.resolve(mockDb.rpcImpl(name, args));
    },
    auth: { onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }) },
  };
  return { createClient: () => client };
});

// Fixture rows in table form, with pick_id-bearing detail rows. Detail rows
// are stored deliberately out of order so the fallback's .order() matters.
function seedTables() {
  const withYear = raw.picks.map((p) => ({ ...p, season_year: 2026 }));
  mockDb.tables = {
    seasons: [raw.season, { ...raw.season, year: 2025, status: "archived" }],
    members: [...raw.members].reverse(),
    picks: withYear,
    sport_rounds: [...raw.sportRounds].reverse(),
    film_entries: [...raw.filmEntries].reverse(),
    music_songs: [...raw.musicSongs].reverse(),
    music_grammys: raw.musicGrammys,
    event_majors: raw.eventMajors,
    country_olympics: raw.countryOlympics,
    stock_prices: raw.stockPrices,
  };
}

// What get_season_payload returns for the fixture (already ordered).
const rpcPayload = () => ({
  season: raw.season,
  members: raw.members,
  picks: raw.picks.map((p) => ({ ...p, season_year: 2026 })),
  sport_rounds: raw.sportRounds,
  film_entries: raw.filmEntries,
  music_songs: raw.musicSongs,
  music_grammys: raw.musicGrammys,
  event_majors: raw.eventMajors,
  country_olympics: raw.countryOlympics,
  stock_prices: raw.stockPrices,
});

let fetchSeasonFromSupabase;
beforeEach(() => {
  jest.resetModules(); // fresh storage.js => fresh "RPC missing" memo
  ({ fetchSeasonFromSupabase } = require("./storage"));
  seedTables();
  mockDb.rpcCalls = [];
  mockDb.fromCalls = [];
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

const expected = () => shapeSeasonPayload({ ...raw, picks: raw.picks.map((p) => ({ ...p, season_year: 2026 })) });

test("RPC path: one call, no table queries, shaped output", async () => {
  mockDb.rpcImpl = () => ({ data: rpcPayload(), error: null });
  const out = await fetchSeasonFromSupabase();
  expect(mockDb.rpcCalls).toEqual([{ name: "get_season_payload", args: { p_year: null } }]);
  expect(mockDb.fromCalls).toEqual([]);
  expect(out).toEqual(expected());
});

test("uses the request the page head started, once, for the active season only", async () => {
  mockDb.rpcImpl = () => ({ data: rpcPayload(), error: null });
  window.__EARLY_SEASON_FETCH__ = Promise.resolve(rpcPayload());
  await fetchSeasonFromSupabase(2025);
  expect(mockDb.rpcCalls).toHaveLength(1); // an archived year never uses it
  expect(await fetchSeasonFromSupabase()).toEqual(expected());
  expect(mockDb.rpcCalls).toHaveLength(1);
  await fetchSeasonFromSupabase();
  expect(mockDb.rpcCalls).toHaveLength(2); // a reload asks again
});

test("a failed early request falls back to the normal one", async () => {
  mockDb.rpcImpl = () => ({ data: rpcPayload(), error: null });
  window.__EARLY_SEASON_FETCH__ = Promise.resolve(undefined);
  expect(await fetchSeasonFromSupabase()).toEqual(expected());
  expect(mockDb.rpcCalls).toHaveLength(1);
});

test("passes the year through to the RPC", async () => {
  mockDb.rpcImpl = () => ({ data: rpcPayload(), error: null });
  await fetchSeasonFromSupabase(2026);
  expect(mockDb.rpcCalls[0].args).toEqual({ p_year: 2026 });
});

test("function missing (SQL not applied): falls back, same output, and stops asking", async () => {
  mockDb.rpcImpl = () => ({ data: null, error: { code: "PGRST202", message: "Could not find the function" } });
  const out = await fetchSeasonFromSupabase();
  expect(out).toEqual(expected());
  expect(mockDb.fromCalls).toEqual(expect.arrayContaining(["seasons", "members", "picks", "film_entries"]));

  await fetchSeasonFromSupabase(2026);
  expect(mockDb.rpcCalls).toHaveLength(1); // memoized: no second RPC attempt
});

test("RPC and fallback produce identical output for the same data", async () => {
  mockDb.rpcImpl = () => ({ data: rpcPayload(), error: null });
  const viaRpc = await fetchSeasonFromSupabase();
  mockDb.rpcImpl = () => ({ data: null, error: { code: "PGRST202", message: "missing" } });
  jest.resetModules();
  ({ fetchSeasonFromSupabase } = require("./storage"));
  const viaFallback = await fetchSeasonFromSupabase();
  expect(viaFallback).toEqual(viaRpc);
});

test("other RPC errors fall back but retry the RPC next time", async () => {
  mockDb.rpcImpl = () => ({ data: null, error: { code: "57014", message: "timeout" } });
  expect(await fetchSeasonFromSupabase()).toEqual(expected());
  await fetchSeasonFromSupabase();
  expect(mockDb.rpcCalls).toHaveLength(2);
});

test("RPC throwing falls back", async () => {
  mockDb.rpcImpl = () => { throw new Error("network down"); };
  expect(await fetchSeasonFromSupabase()).toEqual(expected());
});

test("unexpected RPC shape falls back", async () => {
  mockDb.rpcImpl = () => ({ data: { season: raw.season }, error: null });
  expect(await fetchSeasonFromSupabase()).toEqual(expected());
});

test("RPC null (no matching season) returns null without the fallback", async () => {
  mockDb.rpcImpl = () => ({ data: null, error: null });
  expect(await fetchSeasonFromSupabase(1999)).toBeNull();
  expect(mockDb.fromCalls).toEqual([]);
});

test("fallback still returns null for an unknown year", async () => {
  mockDb.rpcImpl = () => ({ data: null, error: { code: "PGRST202", message: "missing" } });
  expect(await fetchSeasonFromSupabase(1999)).toBeNull();
});
