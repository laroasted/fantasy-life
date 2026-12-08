/**
 * @jest-environment node
 */
// Runs the real api/cron/update-entertainment.js handler against an
// in-memory fake of the Supabase tables it touches and a stubbed fetch, to
// check that a failed TMDB/OMDb lookup keeps the stored numbers instead of
// scoring the film as zero. The test lives under src/ because that's the
// only folder Create React App's Jest runs.

jest.mock("@supabase/supabase-js", () => ({ createClient: () => global.__fakeDb.client }));
jest.mock("../../api/_lib/push", () => ({
  writeScoreEventsAndNotify: jest.fn(async (_db, events) => { global.__scoreEvents.push(...events); }),
}));

jest.setTimeout(30000);

// ── Minimal fake Supabase query builder ──
function createFakeDb(tables) {
  function builder(table) {
    const filters = [];
    let op = "select";
    let payload = null;
    let single = null; // "single" | "maybe"
    let limitN = null;
    const eqs = {};
    const q = {
      select() { return q; },
      eq(col, val) { eqs[col] = val; filters.push((r) => r[col] === val); return q; },
      gt(col, val) { filters.push((r) => Number(r[col]) > val); return q; },
      ilike(col, val) { filters.push((r) => String(r[col]).toLowerCase() === String(val).toLowerCase()); return q; },
      in(col, vals) { filters.push((r) => vals.includes(r[col])); return q; },
      or() { return q; },
      order() { return q; },
      limit(n) { limitN = n; return q; },
      single() { single = "single"; return q; },
      maybeSingle() { single = "maybe"; return q; },
      update(obj) { op = "update"; payload = obj; return q; },
      delete() { op = "delete"; return q; },
      insert(rows) { op = "insert"; payload = rows; return q; },
      upsert(rows) { op = "insert"; payload = rows; return q; },
      then(resolve, reject) { return Promise.resolve(run()).then(resolve, reject); },
    };
    function run() {
      const rows = tables[table] || (tables[table] = []);
      const match = (r) => filters.every((f) => f(r));
      if (op === "insert") {
        const list = Array.isArray(payload) ? payload : [payload];
        list.forEach((r) => rows.push({ ...r }));
        return { data: list, error: null };
      }
      if (op === "delete") {
        tables[table] = rows.filter((r) => !match(r));
        return { data: null, error: null };
      }
      if (op === "update") {
        const hit = rows.filter(match);
        hit.forEach((r) => Object.assign(r, payload));
        return { data: hit.map((r) => ({ ...r })), error: null };
      }
      if (tables.__failSelect && tables.__failSelect(table, eqs)) return { data: null, error: { message: "simulated read failure" } };
      let out = rows.filter(match).map((r) => ({ ...r }));
      if (limitN !== null) out = out.slice(0, limitN);
      if (single) return { data: out[0] || null, error: out[0] || single === "maybe" ? null : { message: "no rows" } };
      return { data: out, error: null };
    }
    return q;
  }
  return { tables, client: { from: builder } };
}

function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

// Two Actor picks, one film each, with stored scores from an earlier run.
function seedTables() {
  return {
    seasons: [{ year: 2026, status: "active", locks: {}, fy_start: "2026-02-13", fy_end: "2027-03-31" }],
    members: [{ id: "alice", name: "Alice" }, { id: "bob", name: "Bob" }],
    picks: [
      { id: 1, season_year: 2026, category: "Actor", member_id: "alice", pick: "Star One", base: 2, bonus: 0, metric: 80 },
      { id: 2, season_year: 2026, category: "Actor", member_id: "bob", pick: "Star Two", base: 1, bonus: 0, metric: 25 },
    ],
    film_entries: [
      { id: 10, pick_id: 1, title: "Big Movie", release_date: "06-01-26", box_office: 100, rotten_tom: 80, score: 80, note: null },
      { id: 11, pick_id: 2, title: "Small Movie", release_date: "07-01-26", box_office: 50, rotten_tom: 50, score: 25, note: null },
    ],
  };
}

const PEOPLE = { "Star One": 1001, "Star Two": 1002 };
const CREDITS = {
  1001: [{ id: 501, title: "Big Movie", release_date: "2026-06-01", genre_ids: [18], video: false, vote_count: 900 }],
  1002: [{ id: 502, title: "Small Movie", release_date: "2026-07-01", genre_ids: [18], video: false, vote_count: 300 }],
};
const REVENUE = { 501: 100000000, 502: 50000000 };
const RT = { "Big Movie": "80%", "Small Movie": "50%" };

// A healthy upstream; `overrides(url)` can return a response to inject a failure.
function installFetch(overrides) {
  global.fetch = jest.fn(async (url) => {
    const injected = overrides && overrides(url);
    if (injected) return injected;
    const u = new URL(url);
    if (u.hostname.endsWith("wikipedia.org")) return jsonResponse(404, {});
    if (u.pathname.endsWith("/search/person")) {
      const id = PEOPLE[u.searchParams.get("query")];
      return jsonResponse(200, { results: id ? [{ id, name: u.searchParams.get("query") }] : [] });
    }
    let m = u.pathname.match(/\/person\/(\d+)\/movie_credits$/);
    if (m) return jsonResponse(200, { cast: CREDITS[m[1]] || [] });
    m = u.pathname.match(/\/movie\/(\d+)$/);
    if (m) return jsonResponse(200, { revenue: REVENUE[m[1]] || 0 });
    if (u.hostname === "www.omdbapi.com") {
      const rt = RT[u.searchParams.get("t")];
      return jsonResponse(200, rt ? { Response: "True", Ratings: [{ Source: "Rotten Tomatoes", Value: rt }] }
        : { Response: "False", Error: "Movie not found!" });
    }
    throw new Error("unexpected fetch " + url);
  });
}

let cron;
beforeAll(() => {
  process.env.CRON_SECRET = "test-secret";
  process.env.SUPABASE_SERVICE_KEY = "test-service-key";
  process.env.TMDB_API_KEY = "test-tmdb";
  process.env.OMDB_API_KEY = "test-omdb";
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
  cron = require("../../api/cron/update-entertainment");
});

async function runCron() {
  const res = { statusCode: 200, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  await cron({ headers: { authorization: "Bearer test-secret" } }, res);
  return res;
}

beforeEach(() => {
  global.__fakeDb = createFakeDb(seedTables());
  global.__scoreEvents = [];
});

const film = (title) => global.__fakeDb.tables.film_entries.find((f) => f.title === title);
const pick = (memberId) => global.__fakeDb.tables.picks.find((p) => p.member_id === memberId);

test("healthy run leaves matching stored scores unchanged", async () => {
  installFetch();
  const res = await runCron();
  expect(res.statusCode).toBe(200);
  expect(film("Big Movie")).toMatchObject({ box_office: 100, rotten_tom: 80, score: 80 });
  expect(pick("alice").base).toBe(2);
  expect(global.__scoreEvents).toEqual([]);
});

test("TMDB box office outage keeps the stored box office instead of scoring 0", async () => {
  installFetch((url) => (url.includes("/movie/501?") ? jsonResponse(500, {}) : null));
  const res = await runCron();
  expect(res.statusCode).toBe(200);
  expect(film("Big Movie")).toMatchObject({ box_office: 100, score: 80 });
  // Without the fix Alice's film scored 0, she fell below Bob, lost a base
  // point, and got a push saying her score dropped.
  expect(pick("alice").base).toBe(2);
  expect(pick("bob").base).toBe(1);
  expect(global.__scoreEvents).toEqual([]);
  expect(res.body.results.Actor.fetchFailures).toBe(1);
});

test("OMDb daily limit keeps the stored RT score", async () => {
  installFetch((url) => (url.includes("omdbapi.com") && url.includes("Big%20Movie")
    ? jsonResponse(200, { Response: "False", Error: "Request limit reached!" }) : null));
  await runCron();
  expect(film("Big Movie")).toMatchObject({ rotten_tom: 80, score: 80 });
  expect(pick("alice").base).toBe(2);
  expect(global.__scoreEvents).toEqual([]);
});

test("film list outage leaves the pick's films and rank untouched", async () => {
  installFetch((url) => (url.includes("/person/1001/movie_credits") ? jsonResponse(503, {}) : null));
  await runCron();
  expect(film("Big Movie")).toMatchObject({ box_office: 100, rotten_tom: 80, score: 80 });
  expect(pick("alice").base).toBe(2);
  expect(global.__scoreEvents).toEqual([]);
});

test("film list outage plus a failed stored-film read skips the category's rank writes", async () => {
  installFetch((url) => (url.includes("/person/1001/movie_credits") ? jsonResponse(503, {}) : null));
  // Only Alice's stored-film reads fail; Bob's pick processes normally.
  global.__fakeDb.tables.__failSelect = (table, eqs) => table === "film_entries" && eqs.pick_id === 1;
  const res = await runCron();
  // Ranking Alice on an unreadable (treated-as-0) total would have demoted her.
  expect(pick("alice").base).toBe(2);
  expect(pick("bob").base).toBe(1);
  expect(global.__scoreEvents).toEqual([]);
  expect(res.body.results.Actor.status).toBe("skipped");
});

test("a real zero from TMDB is still scored as zero", async () => {
  // A brand-new film with no stored row. (For a film that already has a
  // stored box office, the existing same-title borrow also matches the
  // pick's own row and keeps it, which predates this change.)
  global.__fakeDb.tables.film_entries = global.__fakeDb.tables.film_entries.filter((f) => f.title !== "Big Movie");
  installFetch((url) => (url.includes("/movie/501?") ? jsonResponse(200, { revenue: 0 }) : null));
  await runCron();
  expect(film("Big Movie")).toMatchObject({ box_office: 0, score: 0 });
  expect(pick("alice").base).toBe(1);
  expect(pick("bob").base).toBe(2);
});

describe("lookup helpers", () => {
  test("getBoxOffice retries once on 429 and then succeeds", async () => {
    let calls = 0;
    global.fetch = jest.fn(async () => (++calls === 1 ? jsonResponse(429, {}) : jsonResponse(200, { revenue: 7000000 })));
    await expect(cron.getBoxOffice(1)).resolves.toBe(7);
    expect(calls).toBe(2);
  });

  test("getBoxOffice returns null after two server errors", async () => {
    global.fetch = jest.fn(async () => jsonResponse(502, {}));
    await expect(cron.getBoxOffice(1)).resolves.toBeNull();
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  test("getRTScore: not found is 0, other OMDb errors are null", async () => {
    global.fetch = jest.fn(async () => jsonResponse(200, { Response: "False", Error: "Movie not found!" }));
    await expect(cron.getRTScore("X", 2026)).resolves.toBe(0);
    global.fetch = jest.fn(async () => jsonResponse(401, { Response: "False", Error: "Request limit reached!" }));
    await expect(cron.getRTScore("X", 2026)).resolves.toBeNull();
  });

  test("resolveFilmValue keeps the stored value only on a failed lookup", () => {
    expect(cron.resolveFilmValue(null, 42)).toBe(42);
    expect(cron.resolveFilmValue(null, undefined)).toBe(0);
    expect(cron.resolveFilmValue(0, 42)).toBe(0);
    expect(cron.resolveFilmValue(12, 42)).toBe(12);
  });
});
