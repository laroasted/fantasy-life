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

describe("a film with no numbers of its own", () => {
  // Star Two's New Film reads 0 on TMDB and OMDb; Star Three has a row with the same title.
  const seedSharedTitle = (seasonOfOtherPick) => {
    const t = global.__fakeDb.tables;
    t.picks.push({ id: 3, season_year: seasonOfOtherPick, category: "Actress", member_id: "alice", pick: "Star Three", base: 0, bonus: 0, metric: 0 });
    t.film_entries.push({ id: 12, pick_id: 3, title: "New Film", release_date: "06-01-26", box_office: 180, rotten_tom: 50, score: 90, note: null });
    installFetch((url) => (/\/person\/1002\/movie_credits/.test(url)
      ? jsonResponse(200, { cast: [{ id: 999, title: "New Film", release_date: "2026-10-01" }] }) : null));
  };

  test("doesn't borrow from a past season's film with the same title", async () => {
    seedSharedTitle(2025);
    await runCron();
    const row = global.__fakeDb.tables.film_entries.find((f) => f.pick_id === 2 && f.title === "New Film");
    expect(row).toMatchObject({ box_office: 0, rotten_tom: 0, score: 0 });
  });

  test("still borrows from this season's picks, Actor and Actress alike", async () => {
    seedSharedTitle(2026);
    await runCron();
    const row = global.__fakeDb.tables.film_entries.find((f) => f.pick_id === 2 && f.title === "New Film");
    expect(row).toMatchObject({ box_office: 180, rotten_tom: 50, score: 90 });
  });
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

// ── Noise filter (TMDB release types), RT by IMDb id, commissioner deletions ──
// Films modelled on the real 2026 rows the owner reported. `types` is the
// list of TMDB release types across countries (1 Premiere, 2 Theatrical
// limited, 3 Theatrical, 4 Digital, 5 Physical, 6 TV); "fail" makes the
// details call return 500, and `noReleaseDates` leaves release_dates out of
// the response (unknown).
describe("noise filter, RT by IMDb id, deletions", () => {
  const FILMS = {
    601: { title: "Big Movie", date: "2026-06-01", revenue: 100e6, imdb: "tt0000601", types: [3] },
    602: { title: "Back to the Beginning: Ozzy's Final Bow", date: "2026-07-22", revenue: 0, imdb: "tt0000602", types: [1, 4] },
    603: { title: "Taskmaster: GOSH Charity Special", date: "2026-04-01", revenue: 0, imdb: null, types: [6] },
    604: { title: "Becoming Zendaya", date: "2026-05-01", revenue: 0, imdb: null, types: [] },
    605: { title: "Peaky Blinders: The Immortal Man", date: "2026-03-06", revenue: 0, imdb: "tt0000605", types: [4] },
    606: { title: "Spider-Man: Brand New Brand New Day", date: "2026-12-03", revenue: 0, imdb: null, types: [] },
    607: { title: "Dune: Part Three", date: "2026-12-18", revenue: 0, imdb: "tt0000607", types: [1, 3] },
    608: { title: "Avengers Endgame: Encore", date: "2026-09-25", revenue: 143.4e6, imdb: "tt0000608", types: [3] },
    609: { title: "Gary", date: "2026-08-01", revenue: 0, imdb: "tt0000609", types: [4] },
    610: { title: "Mystery Film", date: "2026-10-01", fail: true },
    611: { title: "Unknown Release", date: "2026-10-15", revenue: 0, imdb: "tt0000611", noReleaseDates: true },
    612: { title: "Small Movie", date: "2026-07-01", revenue: 50e6, imdb: "tt0000612", types: [2] },
    // Duplicate TMDB entries for one film, both $0 on TMDB.
    620: { title: "Foo", date: "2026-05-08", revenue: 0, imdb: null, types: [4] },
    621: { title: "Foo: Extended", date: "2026-05-15", revenue: 0, imdb: "tt0000621", types: [3] },
    // Duplicate noise entries: neither has a theatrical release.
    622: { title: "Bar", date: "2026-06-05", revenue: 0, imdb: null, types: [4] },
    623: { title: "Bar: Special Cut", date: "2026-06-12", revenue: 0, imdb: null, types: [] },
  };
  const CAST = { 1001: [601, 602, 603, 604, 605, 606, 607, 608, 609, 610, 611], 1002: [612] };
  // OMDb by IMDb id; title + year only for films without one.
  const RT_BY_IMDB = { tt0000601: "80%", tt0000608: "94%", tt0000612: "50%" };
  const RT_BY_TITLE = { "Mystery Film|2026": "70%" };
  const NOISE = [602, 603, 604, 605, 606].map((id) => FILMS[id].title);

  function seedNoise() {
    return {
      seasons: [{ year: 2026, status: "active", locks: {}, fy_start: "2026-02-13", fy_end: "2027-03-31" }],
      members: [{ id: "alice", name: "Alice" }, { id: "bob", name: "Bob" }],
      picks: [
        { id: 1, season_year: 2026, category: "Actor", member_id: "alice", pick: "Star One", base: 2, bonus: 0, metric: 0 },
        { id: 2, season_year: 2026, category: "Actor", member_id: "bob", pick: "Star Two", base: 1, bonus: 0, metric: 0 },
      ],
      film_entries: [
        { id: 10, pick_id: 1, title: "Big Movie", release_date: "06-01-26", box_office: 100, rotten_tom: 80, score: 80, note: null },
        // Stale noise rows written before this filter: blank 0/0 lines.
        { id: 11, pick_id: 1, title: "Becoming Zendaya", release_date: "05-01-26", box_office: 0, rotten_tom: 0, score: 0, note: null },
        { id: 12, pick_id: 1, title: "Taskmaster: GOSH Charity Special", release_date: "04-01-26", box_office: 0, rotten_tom: 0, score: 0, note: null },
        // A streaming title the owner filled in by hand: its box office protects it.
        { id: 13, pick_id: 1, title: "Gary", release_date: "08-01-26", box_office: 12, rotten_tom: 50, score: 6, note: null },
        { id: 14, pick_id: 2, title: "Small Movie", release_date: "07-01-26", box_office: 50, rotten_tom: 50, score: 25, note: null },
      ],
    };
  }

  function installNoiseFetch() {
    global.fetch = jest.fn(async (url) => {
      const u = new URL(url);
      if (u.hostname.endsWith("wikipedia.org")) return jsonResponse(404, {});
      if (u.pathname.endsWith("/search/person")) {
        const id = PEOPLE[u.searchParams.get("query")];
        return jsonResponse(200, { results: id ? [{ id, name: u.searchParams.get("query") }] : [] });
      }
      let m = u.pathname.match(/\/person\/(\d+)\/movie_credits$/);
      if (m) {
        return jsonResponse(200, { cast: (CAST[m[1]] || []).map((id) => ({ id, title: FILMS[id].title, release_date: FILMS[id].date, genre_ids: [18], video: false, vote_count: 10 })) });
      }
      m = u.pathname.match(/\/movie\/(\d+)$/);
      if (m) {
        const f = FILMS[m[1]];
        if (!f || f.fail) return jsonResponse(500, {});
        expect(u.searchParams.get("append_to_response")).toBe("external_ids,release_dates");
        const body = { id: Number(m[1]), revenue: f.revenue, imdb_id: f.imdb, external_ids: { imdb_id: f.imdb } };
        if (!f.noReleaseDates) body.release_dates = { results: f.types.length ? [{ iso_3166_1: "US", release_dates: f.types.map((type) => ({ type })) }] : [] };
        return jsonResponse(200, body);
      }
      if (u.hostname === "www.omdbapi.com") {
        const rt = u.searchParams.get("i") ? RT_BY_IMDB[u.searchParams.get("i")]
          : RT_BY_TITLE[u.searchParams.get("t") + "|" + u.searchParams.get("y")];
        return jsonResponse(200, rt ? { Response: "True", Ratings: [{ Source: "Rotten Tomatoes", Value: rt }] }
          : { Response: "False", Error: "Movie not found!" });
      }
      throw new Error("unexpected fetch " + url);
    });
  }
  const omdbCalls = () => global.fetch.mock.calls.map((c) => new URL(String(c[0]))).filter((u) => u.hostname === "www.omdbapi.com");
  const titlesFor = (pickId) => global.__fakeDb.tables.film_entries.filter((f) => f.pick_id === pickId).map((f) => f.title);

  beforeEach(() => {
    global.__fakeDb = createFakeDb(seedNoise());
    global.__scoreEvents = [];
    installNoiseFetch();
  });

  test("drops non-theatrical, streaming and fake credits; keeps theatrical, upcoming, re-release and unknowns", async () => {
    const res = await runCron();
    expect(res.statusCode).toBe(200);
    const titles = titlesFor(1);
    NOISE.forEach((t) => expect(titles).not.toContain(t));
    expect(titles).toEqual(expect.arrayContaining([
      "Big Movie", "Dune: Part Three", "Avengers Endgame: Encore", "Gary", "Mystery Film", "Unknown Release",
    ]));
    expect(titles).toHaveLength(6);
    // Upcoming theatrical film stays as a 0/0 row (shown as "Upcoming" in the UI).
    expect(film("Dune: Part Three")).toMatchObject({ release_date: "12-18-26", box_office: 0, rotten_tom: 0, score: 0 });
    // League rule: a re-release with its own title and theatrical date counts.
    expect(film("Avengers Endgame: Encore")).toMatchObject({ box_office: 143.4, rotten_tom: 94, score: 134.8 });
  });

  test("the filter never changes a score", async () => {
    await runCron();
    const total = global.__fakeDb.tables.film_entries.filter((f) => f.pick_id === 1).reduce((s, f) => s + f.score, 0);
    // Big Movie 80 + Encore 134.8 + Gary 6 (stored $12M x stored 50%: a
    // likely-noise credit spends no OMDb call); everything dropped scored 0.
    expect(Math.round(total * 100) / 100).toBe(220.8);
    expect(pick("alice").metric).toBe(220.8);
  });

  test("a credit kept for its box office still gets RT when none is stored", async () => {
    RT_BY_IMDB.tt0000609 = "40%";
    try {
      film("Gary").rotten_tom = 0;
      await runCron();
      expect(film("Gary")).toMatchObject({ box_office: 12, rotten_tom: 40, score: 4.8 });
      expect(omdbCalls().filter((u) => u.searchParams.get("i") === "tt0000609")).toHaveLength(1);
    } finally {
      delete RT_BY_IMDB.tt0000609;
    }
  });

  test("box office protects a credit with no theatrical release", async () => {
    await runCron();
    // Gary is digital-only on TMDB with $0 revenue there, but the stored row has $12M.
    expect(film("Gary")).toMatchObject({ box_office: 12, rotten_tom: 50, score: 6 });
  });

  test("a failed or partial details lookup keeps the film (unknown, not noise)", async () => {
    const res = await runCron();
    expect(film("Mystery Film")).toMatchObject({ box_office: 0, rotten_tom: 70 });
    expect(film("Unknown Release")).toBeTruthy();
    expect(res.body.results.Actor.fetchFailures).toBe(1);
  });

  test("RT is looked up by IMDb id, title + year only without one, and never for noise", async () => {
    await runCron();
    const calls = omdbCalls();
    const byId = calls.filter((u) => u.searchParams.get("i")).map((u) => u.searchParams.get("i")).sort();
    expect(byId).toEqual(["tt0000601", "tt0000607", "tt0000608", "tt0000611", "tt0000612"]);
    calls.filter((u) => u.searchParams.get("i")).forEach((u) => expect(u.searchParams.get("t")).toBeNull());
    const byTitle = calls.filter((u) => !u.searchParams.get("i")).map((u) => u.searchParams.get("t") + "|" + u.searchParams.get("y"));
    expect(byTitle).toEqual(["Mystery Film|2026"]);
    // One OMDb call per kept film at most (Gary keeps its stored RT): fewer than before.
    expect(calls.length).toBeLessThanOrEqual(Object.keys(FILMS).length - NOISE.length);
  });

  test("stale noise rows are removed, but never a locked one", async () => {
    // Row 1 ("Becoming Zendaya") is row-locked in Settings.
    global.__fakeDb.tables.seasons[0].locks = { "Actor|Alice|row1": { by: "commissioner" } };
    await runCron();
    const titles = titlesFor(1);
    expect(titles).toContain("Becoming Zendaya");
    expect(titles.indexOf("Becoming Zendaya")).toBe(1); // lock still points at it
    expect(titles).not.toContain("Taskmaster: GOSH Charity Special");
  });

  test("when every credit is noise, stale rows are cleared without touching rows with box office", async () => {
    CAST.__saved = CAST[1001];
    CAST[1001] = [603, 604, 609];
    try {
      await runCron();
    } finally {
      CAST[1001] = CAST.__saved;
      delete CAST.__saved;
    }
    // Gary has stored box office, so it's kept as a real film.
    expect(titlesFor(1).sort()).toEqual(["Big Movie", "Gary"]);
  });

  describe("duplicate credits keep box office filed under the dropped title", () => {
    beforeEach(() => { CAST.__saved = CAST[1001]; CAST[1001] = [620, 621]; });
    afterEach(() => { CAST[1001] = CAST.__saved; delete CAST.__saved; });

    test("borrowed from a sibling pick's row under the other title", async () => {
      global.__fakeDb.tables.film_entries = global.__fakeDb.tables.film_entries.filter((f) => f.pick_id !== 1);
      global.__fakeDb.tables.film_entries.push({ id: 30, pick_id: 2, title: "Foo", release_date: "05-08-26", box_office: 40, rotten_tom: 50, score: 20, note: null });
      await runCron();
      const rows = global.__fakeDb.tables.film_entries.filter((f) => f.pick_id === 1);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ title: "Foo: Extended", box_office: 40, score: 20 });
    });

    test("a deletion of one title also excludes its duplicate copies", async () => {
      global.__fakeDb.tables.film_entries = global.__fakeDb.tables.film_entries.filter((f) => f.pick_id !== 1);
      global.__fakeDb.tables.film_entries.push({ id: 30, pick_id: 2, title: "Foo", release_date: "05-08-26", box_office: 40, rotten_tom: 50, score: 20, note: null });
      // The commissioner deleted "Foo"; TMDB also lists it as "Foo: Extended".
      global.__fakeDb.tables.seasons[0].locks = { "Actor|Alice|exclude|foo": { by: "commissioner", title: "Foo" } };
      await runCron();
      expect(titlesFor(1)).toEqual([]);
    });

    test("from the pick's own stored row, which is replaced, not counted twice", async () => {
      global.__fakeDb.tables.film_entries = global.__fakeDb.tables.film_entries.filter((f) => f.pick_id !== 1);
      global.__fakeDb.tables.film_entries.push({ id: 31, pick_id: 1, title: "Foo", release_date: "05-08-26", box_office: 40, rotten_tom: 50, score: 20, note: null });
      await runCron();
      const rows = global.__fakeDb.tables.film_entries.filter((f) => f.pick_id === 1);
      expect(rows.map((f) => f.title)).toEqual(["Foo: Extended"]);
      expect(rows[0]).toMatchObject({ box_office: 40, rotten_tom: 50, score: 20 });
      expect(pick("alice").metric).toBe(20);
    });
  });

  test("a stale noise row stored under a duplicate title is cleaned up too", async () => {
    CAST.__saved = CAST[1001];
    CAST[1001] = [601, 622, 623];
    global.__fakeDb.tables.film_entries.push({ id: 40, pick_id: 1, title: "Bar", release_date: "06-05-26", box_office: 0, rotten_tom: 0, score: 0, note: null });
    try {
      await runCron();
    } finally {
      CAST[1001] = CAST.__saved;
      delete CAST.__saved;
    }
    const titles = titlesFor(1);
    expect(titles).not.toContain("Bar");
    expect(titles).not.toContain("Bar: Special Cut");
    expect(titles).toContain("Big Movie");
  });

  test("a film the commissioner deleted in Settings is not re-imported", async () => {
    global.__fakeDb.tables.film_entries = global.__fakeDb.tables.film_entries.filter((f) => f.title !== "Dune: Part Three");
    global.__fakeDb.tables.seasons[0].locks = { "Actor|Alice|exclude|dune: part three": { by: "commissioner", title: "Dune: Part Three" } };
    await runCron();
    expect(titlesFor(1)).not.toContain("Dune: Part Three");
    expect(omdbCalls().some((u) => u.searchParams.get("i") === "tt0000607")).toBe(false);
    // Only Alice's pick: Bob's identical title would still be imported.
    expect(cron.excludedFilmTitles(global.__fakeDb.tables.seasons[0].locks, "Actor", "Bob")).toEqual({});
  });
});

describe("noise helpers", () => {
  test("getMovieDetails reads release types and the IMDb id from one call", async () => {
    global.fetch = jest.fn(async () => jsonResponse(200, {
      revenue: 2500000, imdb_id: "tt1234567",
      release_dates: { results: [{ iso_3166_1: "GB", release_dates: [{ type: 4 }] }, { iso_3166_1: "US", release_dates: [{ type: 2 }] }] },
    }));
    await expect(cron.getMovieDetails(9)).resolves.toEqual({ boxOffice: 2.5, imdbId: "tt1234567", theatrical: true });
    expect(global.fetch).toHaveBeenCalledTimes(1);
    global.fetch = jest.fn(async () => jsonResponse(200, { revenue: 0, imdb_id: "", release_dates: { results: [] } }));
    await expect(cron.getMovieDetails(9)).resolves.toEqual({ boxOffice: 0, imdbId: null, theatrical: false });
    global.fetch = jest.fn(async () => jsonResponse(200, { revenue: 0, external_ids: { imdb_id: "tt7" } }));
    await expect(cron.getMovieDetails(9)).resolves.toEqual({ boxOffice: 0, imdbId: "tt7", theatrical: null });
    global.fetch = jest.fn(async () => jsonResponse(404, {}));
    await expect(cron.getMovieDetails(9)).resolves.toBeNull();
  });

  test("getRTScore uses i= with an IMDb id and t=&y= without", async () => {
    global.fetch = jest.fn(async () => jsonResponse(200, { Response: "True", Ratings: [{ Source: "Rotten Tomatoes", Value: "91%" }] }));
    await expect(cron.getRTScore("Weird: Title", 2026, "tt42")).resolves.toBe(91);
    let u = new URL(global.fetch.mock.calls[0][0]);
    expect(u.searchParams.get("i")).toBe("tt42");
    expect(u.searchParams.get("t")).toBeNull();
    await cron.getRTScore("Weird: Title", 2026, null);
    u = new URL(global.fetch.mock.calls[1][0]);
    expect([u.searchParams.get("t"), u.searchParams.get("y"), u.searchParams.get("i")]).toEqual(["Weird: Title", "2026", null]);
    // A bad id is a failed lookup (keep stored), not a real "no rating".
    global.fetch = jest.fn(async () => jsonResponse(200, { Response: "False", Error: "Incorrect IMDb ID." }));
    await expect(cron.getRTScore("X", 2026, "tt0")).resolves.toBeNull();
  });

  test("dedup keeps the real film over a longer junk duplicate", () => {
    const real = { tmdbId: 1, title: "Spider-Man: Brand New Day", releaseDate: "2026-07-31", details: { boxOffice: 0, theatrical: true } };
    const junk = { tmdbId: 2, title: "Spider-Man: Brand New Day Fan Event", releaseDate: "2026-07-20", details: { boxOffice: 0, theatrical: false } };
    expect(cron.dedupeFilms([real, junk]).map((f) => f.tmdbId)).toEqual([1]);
    expect(cron.dedupeFilms([junk, real]).map((f) => f.tmdbId)).toEqual([1]);
    // Box office beats everything else: a revenue-bearing non-theatrical
    // copy wins over a $0 theatrical one, so dedup never loses revenue.
    const paid = { tmdbId: 5, title: "Some Film", releaseDate: "2026-04-03", details: { boxOffice: 12, theatrical: false } };
    const unpaid = { tmdbId: 6, title: "Some Film: Extended", releaseDate: "2026-04-03", details: { boxOffice: 0, theatrical: true } };
    expect(cron.dedupeFilms([paid, unpaid]).map((f) => f.tmdbId)).toEqual([5]);
    expect(cron.dedupeFilms([unpaid, paid]).map((f) => f.tmdbId)).toEqual([5]);
    // Two real releases: the longer title still wins, as before.
    const a = { tmdbId: 3, title: "The Mandalorian and Grogu", releaseDate: "2026-05-22", details: { boxOffice: 1, theatrical: true } };
    const b = { tmdbId: 4, title: "Star Wars: The Mandalorian and Grogu", releaseDate: "2026-05-22", details: { boxOffice: 1, theatrical: true } };
    expect(cron.dedupeFilms([a, b]).map((f) => f.tmdbId)).toEqual([4]);
  });

  test("dedup matches whole words only, in any alphabet", () => {
    const f = (tmdbId, title, releaseDate) => ({ tmdbId, title, releaseDate, details: { boxOffice: 50, theatrical: true } });
    const ids = (...films) => cron.dedupeFilms(films).map((x) => x.tmdbId);
    const her = f(1, "Her", "2027-05-01"), brothers = f(2, "Brothers", "2027-09-01"), tokyo = f(3, "東京", "2027-06-01");
    expect(ids(her, brothers, tokyo)).toEqual([1, 2, 3]);
    expect(ids(tokyo, brothers, her)).toEqual([3, 2, 1]);
    // Real duplicates still fold, whatever the accents and punctuation.
    expect(ids(tokyo, f(4, "東京", "2027-06-02"))).toHaveLength(1);
    expect(ids(f(5, "Amélie", "2027-06-01"), f(6, "Amelie - A Sneak Peek", "2027-07-01"))).toHaveLength(1);
    expect(ids(f(7, "Spider-Man", "2027-06-01"), f(8, "Making 'Spider-Man'", "2027-07-01"))).toHaveLength(1);
  });

  test("isLikelyNoise", () => {
    expect(cron.isLikelyNoise({ title: "X", details: { boxOffice: 0, theatrical: false } })).toBe(true);
    expect(cron.isLikelyNoise({ title: "X", details: { boxOffice: 3, theatrical: false } })).toBe(false);
    expect(cron.isLikelyNoise({ title: "X", details: { boxOffice: 0, theatrical: null } })).toBe(false);
    expect(cron.isLikelyNoise({ title: "X", details: null })).toBe(false);
    expect(cron.isLikelyNoise({ title: "X Red Carpet", titleNoise: true, details: { boxOffice: 0, theatrical: true } })).toBe(true);
  });
});

// Manual Refresh can run entertainment every few hours, one OMDb call per
// film against a 1,000/day free tier. On a Refresh a film released 60+
// days ago reuses its stored RT; scheduled runs still look every film up.
describe("OMDb cache on manual Refresh", () => {
  const omdbCalls = () => global.fetch.mock.calls.filter(([u]) => String(u).includes("omdbapi.com")).length;
  async function runRefresh() {
    const res = { statusCode: 200, body: null };
    res.status = (c) => { res.statusCode = c; return res; };
    res.json = (b) => { res.body = b; return res; };
    await cron({ headers: { authorization: "Bearer test-secret", "x-fl-trigger": "manual_refresh" } }, res);
    return res;
  }

  test("a Refresh reuses stored RT for older films and makes no OMDb call", async () => {
    installFetch();
    const res = await runRefresh();
    expect(res.statusCode).toBe(200);
    expect(omdbCalls()).toBe(0);
    expect(res.body.results.Actor.omdbCached).toBe(2);
    expect(film("Big Movie")).toMatchObject({ rotten_tom: 80, score: 80 });
    expect(film("Small Movie")).toMatchObject({ rotten_tom: 50, score: 25 });
    expect(global.__scoreEvents).toEqual([]);
  });

  test("a scheduled run still looks every film up", async () => {
    installFetch();
    const res = await runCron();
    expect(omdbCalls()).toBe(2);
    expect(res.body.results.Actor.omdbCached).toBe(0);
  });

  test("a stored 0 is looked up, not reused", async () => {
    film("Small Movie").rotten_tom = 0;
    film("Small Movie").score = 0;
    installFetch();
    const res = await runRefresh();
    expect(omdbCalls()).toBe(1);
    expect(res.body.results.Actor.omdbCached).toBe(1);
    expect(film("Small Movie")).toMatchObject({ rotten_tom: 50, score: 25 });
  });

  test("if the stored RT read fails, every film is looked up", async () => {
    global.__fakeDb.tables.__failSelect = (table, eqs) => table === "film_entries" && !("pick_id" in eqs);
    installFetch();
    const res = await runRefresh();
    expect(res.statusCode).toBe(200);
    expect(omdbCalls()).toBe(2);
    expect(res.body.results.Actor.omdbCached).toBe(0);
  });

  test("cachedRTFor: only 60+ day old films with a positive stored value", () => {
    const now = Date.UTC(2026, 11, 28);
    const stored = { "big movie": 80, "old alias": 70, "zero film": 0 };
    expect(cron.cachedRTFor({ title: "Big Movie", releaseDate: "2026-06-01" }, stored, now)).toBe(80);
    expect(cron.cachedRTFor({ title: "Big Movie", releaseDate: "2026-11-15" }, stored, now)).toBeNull();
    expect(cron.cachedRTFor({ title: "Renamed", aliases: ["Old Alias"], releaseDate: "2026-06-01" }, stored, now)).toBe(70);
    expect(cron.cachedRTFor({ title: "Zero Film", releaseDate: "2026-06-01" }, stored, now)).toBeNull();
    expect(cron.cachedRTFor({ title: "Unknown", releaseDate: "2026-06-01" }, stored, now)).toBeNull();
    expect(cron.cachedRTFor({ title: "Big Movie", releaseDate: "" }, stored, now)).toBeNull();
    expect(cron.cachedRTFor({ title: "Big Movie", releaseDate: "2026-06-01" }, null, now)).toBeNull();
  });
});
