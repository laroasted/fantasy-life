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
    let selectCols = "";
    const eqs = {};
    const q = {
      select(cols) { if (op === "select") selectCols = String(cols || ""); return q; },
      is(col, val) { filters.push((r) => (r[col] === undefined ? null : r[col]) === val); return q; },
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
      // phase26 not applied: any read or write naming the new columns fails
      // the way PostgREST does for an unknown column.
      const missingCol = { code: "42703", message: "column picks.external_id does not exist" };
      if (table === "picks" && tables.__noExternalColumns
        && ((op === "select" && /external_id/.test(selectCols)) || (op === "update" && payload && "external_id" in payload))) {
        return { data: null, error: missingCol };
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
    let m = u.pathname.match(/\/person\/(\d+)$/);
    if (m) {
      const name = Object.keys(PEOPLE).find((k) => String(PEOPLE[k]) === m[1]);
      return name ? jsonResponse(200, { id: Number(m[1]), name, also_known_as: [] }) : jsonResponse(404, {});
    }
    m = u.pathname.match(/\/person\/(\d+)\/movie_credits$/);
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

describe("stored TMDB person ids (roadmap 6b)", () => {
  const searched = () => global.fetch.mock.calls.map((c) => String(c[0])).filter((u) => u.includes("/search/person"));
  beforeEach(() => { jest.spyOn(console, "warn").mockImplementation(() => {}); });

  test("a stored id that agrees with the pick is used instead of a name search", async () => {
    Object.assign(pick("alice"), { external_id: "1001", external_source: "tmdb_person" });
    installFetch();
    await runCron();
    expect(searched().some((u) => u.includes("Star%20One"))).toBe(false);
    expect(film("Big Movie")).toMatchObject({ score: 80 });
    expect(pick("alice").base).toBe(2);
  });

  test("a stored id for someone else falls back to the name, and is never overwritten", async () => {
    // Alice's pick says "Star One" but carries Star Two's id (e.g. the pick
    // was renamed in Settings after the draft).
    Object.assign(pick("alice"), { external_id: "1002", external_source: "tmdb_person" });
    installFetch();
    await runCron();
    expect(searched().some((u) => u.includes("Star%20One"))).toBe(true);
    expect(film("Big Movie")).toMatchObject({ score: 80 }); // Star One's film, not Star Two's
    expect(pick("alice").base).toBe(2);
    expect(pick("alice").external_id).toBe("1002");
  });

  test("a stored id TMDB can't load falls back to the name", async () => {
    Object.assign(pick("alice"), { external_id: "424242", external_source: "tmdb_person" });
    installFetch();
    await runCron();
    expect(film("Big Movie")).toMatchObject({ score: 80 });
    expect(pick("alice").base).toBe(2);
  });

  test("an exact, unambiguous name match records the id on a pick that has none", async () => {
    installFetch();
    await runCron();
    expect(pick("alice")).toMatchObject({ external_id: "1001", external_source: "tmdb_person" });
    expect(pick("bob")).toMatchObject({ external_id: "1002", external_source: "tmdb_person" });
  });

  test("a fuzzy (first-result) match is used for scoring but not recorded", async () => {
    installFetch((url) => (url.includes("/search/person") && url.includes("Star%20One")
      ? jsonResponse(200, { results: [{ id: 1001, name: "Star Onesie" }] }) : null));
    await runCron();
    expect(film("Big Movie")).toMatchObject({ score: 80 });
    expect(pick("alice").external_id).toBeUndefined();
    expect(pick("bob").external_id).toBe("1002");
  });

  test("two exact-name results are ambiguous: scored as before, not recorded", async () => {
    installFetch((url) => (url.includes("/search/person") && url.includes("Star%20One")
      ? jsonResponse(200, { results: [{ id: 1001, name: "Star One" }, { id: 9999, name: "Star One" }] }) : null));
    await runCron();
    expect(pick("alice").base).toBe(2);
    expect(pick("alice").external_id).toBeUndefined();
  });

  test("phase26 not applied: picks are re-read without the new columns and scored as before", async () => {
    global.__fakeDb.tables.__noExternalColumns = true;
    installFetch();
    const res = await runCron();
    expect(res.statusCode).toBe(200);
    expect(res.body.results.Actor.status).toBe("updated");
    expect(film("Big Movie")).toMatchObject({ score: 80 });
    expect(pick("alice").base).toBe(2);
    expect(pick("alice").external_id).toBeUndefined();
  });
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

describe("speed: no fixed pauses, a few picks at a time", () => {
  const LATENCY_MS = 20;
  const PICKS = 12;
  const FILMS_PER_PICK = 4;

  // 12 Actor picks x 4 films, with a few wrinkles so the comparison with a
  // one-at-a-time run means something: a tie, a person TMDB can't find, a
  // box office outage, and a same-title film whose box office has to be
  // borrowed from the pick processed before it.
  function bigSeed() {
    const members = [];
    const picks = [];
    const filmEntries = [];
    const people = {};
    const credits = {};
    const revenue = {};
    const rt = {};
    for (let i = 0; i < PICKS; i++) {
      members.push({ id: "m" + i, name: "Member " + i });
      const star = i === 7 ? "Nobody Known" : "Star " + i;
      picks.push({ id: 100 + i, season_year: 2026, category: "Actor", member_id: "m" + i, pick: star, base: 1, bonus: 0, metric: 0 });
      if (i !== 7) people[star] = 2000 + i;
      credits[2000 + i] = [];
      for (let f = 0; f < FILMS_PER_PICK; f++) {
        const tmdbId = 3000 + i * 10 + f;
        // Picks 2 and 3 have identical films (a tie).
        const twin = i === 3 ? 2 : i;
        const title = f === 0 && i <= 1 ? "Ensemble" : "Film " + twin + "-" + f;
        credits[2000 + i].push({ id: tmdbId, title, release_date: "2026-0" + (f + 3) + "-01", genre_ids: [18], video: false, vote_count: 500 });
        revenue[tmdbId] = (twin + 1) * (f + 1) * 10000000;
        rt[title] = (50 + twin * 3 + f) + "%";
      }
    }
    // Pick 7's person isn't on TMDB: it ranks on its stored films.
    filmEntries.push({ id: 1, pick_id: 107, title: "Old Film", release_date: "03-01-26", box_office: 40, rotten_tom: 50, score: 20, note: null });
    const tables = {
      seasons: [{ year: 2026, status: "active", locks: {}, fy_start: "2026-02-13", fy_end: "2027-03-31" }],
      members, picks, film_entries: filmEntries,
    };
    return { tables, people, credits, revenue, rt };
  }

  function installSlowFetch(world, counter) {
    global.fetch = jest.fn(async (url) => {
      counter.calls++;
      if (url.includes("api.themoviedb.org")) counter.tmdbStarts.push(Date.now());
      counter.inFlight++;
      counter.maxInFlight = Math.max(counter.maxInFlight, counter.inFlight);
      await new Promise((r) => setTimeout(r, LATENCY_MS));
      counter.inFlight--;
      const u = new URL(url);
      if (u.hostname.endsWith("wikipedia.org")) return jsonResponse(404, {});
      if (u.pathname.endsWith("/search/person")) {
        const id = world.people[u.searchParams.get("query")];
        return jsonResponse(200, { results: id ? [{ id, name: u.searchParams.get("query") }] : [] });
      }
      let m = u.pathname.match(/\/person\/(\d+)\/movie_credits$/);
      if (m) return jsonResponse(200, { cast: world.credits[m[1]] || [] });
      m = u.pathname.match(/\/movie\/(\d+)$/);
      // Pick 1's "Ensemble" box office lookup fails, and so does one of pick 5's films.
      if (m && (m[1] === "3010" || m[1] === "3052")) return jsonResponse(500, {});
      if (m) return jsonResponse(200, { revenue: world.revenue[m[1]] || 0 });
      if (u.hostname === "www.omdbapi.com") {
        const v = world.rt[u.searchParams.get("t")];
        return jsonResponse(200, v ? { Response: "True", Ratings: [{ Source: "Rotten Tomatoes", Value: v }] }
          : { Response: "False", Error: "Movie not found!" });
      }
      throw new Error("unexpected fetch " + url);
    });
  }

  async function timedRun(pickConcurrency, filmConcurrency) {
    const world = bigSeed();
    global.__fakeDb = createFakeDb(world.tables);
    global.__scoreEvents = [];
    const counter = { calls: 0, inFlight: 0, maxInFlight: 0, tmdbStarts: [] };
    installSlowFetch(world, counter);
    cron.setConcurrency(pickConcurrency, filmConcurrency);
    const start = Date.now();
    const res = await runCron();
    const elapsed = Date.now() - start;
    const { timestamp, ...body } = res.body;
    return {
      elapsed, counter, body,
      picks: global.__fakeDb.tables.picks.map((p) => ({ ...p, updated_at: undefined })),
      films: global.__fakeDb.tables.film_entries.map(({ id, ...f }) => f),
      events: global.__scoreEvents,
    };
  }

  afterAll(() => cron.setConcurrency(4, 3));

  test("finishes far faster than the old pauses and matches a one-at-a-time run", async () => {
    const sequential = await timedRun(1, 1);
    const parallel = await timedRun(4, 3);

    // The old code slept 250ms after the person lookup and after the film
    // list, plus 250ms + 200ms per film: 12 x 0.5s + 48 x 0.45s = 27.6s of
    // waiting alone, before any network time.
    const oldPauseMs = PICKS * 500 + PICKS * FILMS_PER_PICK * 450;
    expect(oldPauseMs).toBe(27600);
    expect(parallel.elapsed).toBeLessThan(5000);
    expect(parallel.elapsed).toBeLessThan(sequential.elapsed);
    expect(parallel.counter.maxInFlight).toBeLessThanOrEqual(4 * 3 * 2);
    // TMDB requests start at most 40/second (25ms apart; allow 5ms timer
    // slack), however many lookups are in flight.
    const starts = parallel.counter.tmdbStarts;
    for (let i = 1; i < starts.length; i++) expect(starts[i] - starts[i - 1]).toBeGreaterThanOrEqual(20);
    // Same number of TMDB/OMDb calls (OMDb quota unchanged).
    expect(parallel.counter.calls).toBe(sequential.counter.calls);

    // Same writes, same response, same score events.
    expect(parallel.body).toEqual(sequential.body);
    expect(parallel.picks).toEqual(sequential.picks);
    expect(parallel.films).toEqual(sequential.films);
    expect(parallel.events).toEqual(sequential.events);

    // Sanity-check the wrinkles actually happened.
    const actor = parallel.body.results.Actor;
    expect(actor.status).toBe("updated");
    expect(actor.fetchFailures).toBe(2);
    const byMember = Object.fromEntries(actor.rankings.map((r) => [r.member, r]));
    expect(byMember.m2.totalScore).toBe(byMember.m3.totalScore);
    expect(byMember.m2.base).toBe(byMember.m3.base);
    expect(byMember.m7.totalScore).toBe(20);
    const ensembles = parallel.films.filter((f) => f.title === "Ensemble");
    expect(ensembles).toHaveLength(2);
    expect(ensembles[1].box_office).toBe(ensembles[0].box_office); // borrowed from pick 0
    // eslint-disable-next-line no-console
    console.info(`entertainment cron fake run: sequential ${sequential.elapsed}ms, parallel ${parallel.elapsed}ms (old pauses alone: ${oldPauseMs}ms)`);
  });

  test("mapWithConcurrency keeps input order and caps in-flight work", async () => {
    let inFlight = 0;
    let max = 0;
    const out = await cron.mapWithConcurrency([30, 5, 20, 1, 10, 2], 2, async (ms, i) => {
      inFlight++; max = Math.max(max, inFlight);
      await new Promise((r) => setTimeout(r, ms));
      inFlight--;
      return i;
    });
    expect(out).toEqual([0, 1, 2, 3, 4, 5]);
    expect(max).toBe(2);
    await expect(cron.mapWithConcurrency([], 4, async () => 1)).resolves.toEqual([]);
  });
});

describe("unmatched reporting (roadmap 6b-2)", () => {
  test("each ranking row keeps its status, so cron_runs can see 'not found on TMDB'", async () => {
    installFetch((url) => (url.includes("/search/person") && url.includes("Star%20Two") ? jsonResponse(200, { results: [] }) : null));
    const res = await runCron();
    const rows = res.body.results.Actor.rankings;
    expect(rows.find((r) => r.pick === "Star Two").status).toBe("not found on TMDB");
    expect(rows.find((r) => r.pick === "Star One").status).toBeUndefined();
    expect(res.body.results.Actor.noneMatched).toBe(false);
    const { extractUnmatched } = require("../../api/_lib/cronRuns").__testing;
    expect(extractUnmatched("update-entertainment", res.body)).toEqual([{ category: "Actor", member_id: "bob", pick: "Star Two" }]);
  });

  test("every pick not found at once is flagged as noneMatched (TMDB down), scores kept", async () => {
    installFetch((url) => (url.includes("/search/person") ? jsonResponse(200, { results: [] }) : null));
    const res = await runCron();
    expect(res.body.results.Actor.noneMatched).toBe(true);
    expect(pick("alice").base).toBe(2);
    expect(pick("bob").base).toBe(1);
  });
});
