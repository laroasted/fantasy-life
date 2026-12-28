/**
 * @jest-environment node
 */
// api/_lib/cronRuns.js: the run-log wrapper around every cron handler, and
// its alert decisions. Lives under src/ because that's the only folder
// Create React App's Jest runs.

jest.mock("@supabase/supabase-js", () => ({ createClient: () => global.__fakeDb.client }));
jest.mock("../../api/_lib/push", () => ({
  sendPushToMember: jest.fn(async () => ({ sent: 1, failed: 0 })),
}));

const { sendPushToMember } = require("../../api/_lib/push");
const { withRunLog, getLastSuccessfulRun, __testing } = require("../../api/_lib/cronRuns");
const {
  detectTrigger,
  extractUnmatched,
  extractNoneMatched,
  buildSummary,
  findNewlyNoneMatched,
  shouldAlertConsecutiveFailures,
  findNewlyStaleUnmatched,
  resetMissingTableWarning,
} = __testing;

// ── Minimal fake Supabase: every chain resolves through `respond` ──
function createFakeDb(respond) {
  const calls = [];
  function builder(table) {
    const state = { table, op: "select", payload: null, filters: [] };
    const q = {
      select() { return q; },
      insert(rows) { state.op = "insert"; state.payload = rows; return q; },
      delete() { state.op = "delete"; return q; },
      eq(col, val) { state.filters.push(["eq", col, val]); return q; },
      lt(col, val) { state.filters.push(["lt", col, val]); return q; },
      in(col, val) { state.filters.push(["in", col, val]); return q; },
      not(col, op, val) { state.filters.push(["not", col, val]); return q; },
      order() { return q; },
      limit() { return q; },
      then(resolve, reject) {
        calls.push(state);
        return Promise.resolve()
          .then(() => respond(state))
          .then((r) => r || { data: [], error: null })
          .then(resolve, reject);
      },
    };
    return q;
  }
  return { calls, client: { from: builder } };
}

function makeRes() {
  const res = {
    statusCode: 200,
    sent: null,
    status(code) { res.statusCode = code; return res; },
    json(body) { res.sent = body; return res; },
    setHeader: jest.fn(),
  };
  return res;
}

const authedReq = (extraHeaders = {}) => ({
  method: "GET",
  headers: { authorization: "Bearer test-secret", ...extraHeaders },
});

beforeEach(() => {
  process.env.CRON_SECRET = "test-secret";
  process.env.SUPABASE_SERVICE_KEY = "service-key";
  sendPushToMember.mockClear();
  resetMissingTableWarning();
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("withRunLog wrapper", () => {
  test("passes status and body through unchanged and logs one row", async () => {
    global.__fakeDb = createFakeDb(() => null);
    const body = { message: "Sports standings update complete", results: { NFL: { status: "updated", updated: 12, total: 12, unmatched: ["Jets"], rankings: [{ big: "x" }] } } };
    const handler = jest.fn(async (req, res) => res.status(207).json(body));
    const wrapped = withRunLog("update-sports", handler);
    const res = makeRes();

    await wrapped(authedReq(), res);

    expect(res.statusCode).toBe(207);
    expect(res.sent).toBe(body);
    const inserts = global.__fakeDb.calls.filter((c) => c.op === "insert");
    expect(inserts).toHaveLength(1);
    const row = inserts[0].payload;
    expect(row).toMatchObject({ job: "update-sports", trigger: "schedule", ok: true, http_status: 207, error: null });
    expect(row.unmatched).toEqual([{ category: "NFL", member_id: null, pick: "Jets" }]);
    expect(row.summary.results.NFL).toEqual({ status: "updated", updated: 12, total: 12, unmatched: 1 });
    expect(JSON.stringify(row.summary)).not.toContain("rankings");
    // Retention prune runs per job.
    expect(global.__fakeDb.calls.some((c) => c.op === "delete" && c.filters.some((f) => f[1] === "job"))).toBe(true);
  });

  test("keeps properties attached to the original export", () => {
    const handler = async () => {};
    handler.fetchESPNStandings = () => "helper";
    const wrapped = withRunLog("update-sports", handler);
    expect(wrapped.fetchESPNStandings()).toBe("helper");
  });

  test("records a failed run for a 500 response", async () => {
    global.__fakeDb = createFakeDb(() => null);
    const wrapped = withRunLog("update-billboard", async (req, res) => res.status(500).json({ error: "Could not read music_songs", detail: "timeout" }));
    const res = makeRes();
    await wrapped(authedReq(), res);
    expect(res.statusCode).toBe(500);
    const row = global.__fakeDb.calls.find((c) => c.op === "insert").payload;
    expect(row.ok).toBe(false);
    expect(row.error).toBe("Could not read music_songs: timeout");
    expect(row.unmatched).toEqual([]);
  });

  test("a throwing handler is logged and still throws", async () => {
    global.__fakeDb = createFakeDb(() => null);
    const wrapped = withRunLog("update-stocks", async () => { throw new Error("boom"); });
    await expect(wrapped(authedReq(), makeRes())).rejects.toThrow("boom");
    const row = global.__fakeDb.calls.find((c) => c.op === "insert").payload;
    expect(row).toMatchObject({ ok: false, error: "boom", http_status: 500 });
  });

  test("missing table doesn't throw, warns once, and skips prune/alerts", async () => {
    global.__fakeDb = createFakeDb((state) =>
      state.op === "insert" ? { data: null, error: { code: "PGRST205", message: "Could not find the table 'public.cron_runs' in the schema cache" } } : null
    );
    const wrapped = withRunLog("update-sports", async (req, res) => res.status(200).json({ ok: 1 }));
    const res1 = makeRes();
    await wrapped(authedReq(), res1);
    await wrapped(authedReq(), makeRes());
    expect(res1.sent).toEqual({ ok: 1 });
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(global.__fakeDb.calls.filter((c) => c.op !== "insert")).toHaveLength(0);
  });

  test("a DB that rejects outright doesn't break the response", async () => {
    global.__fakeDb = createFakeDb(() => { throw new Error("network down"); });
    const wrapped = withRunLog("update-events", async (req, res) => res.status(200).json({ fine: true }));
    const res = makeRes();
    await expect(wrapped(authedReq(), res)).resolves.toBeDefined();
    expect(res.sent).toEqual({ fine: true });
  });

  test("a hung DB is abandoned after the logging budget", async () => {
    global.__fakeDb = createFakeDb(() => new Promise(() => {}));
    const wrapped = withRunLog("update-events", async (req, res) => res.status(200).json({ fine: true }), { budgetMs: 50 });
    const res = makeRes();
    await wrapped(authedReq(), res);
    expect(res.sent).toEqual({ fine: true });
  });

  test("unauthorized calls are passed through without logging", async () => {
    global.__fakeDb = createFakeDb(() => null);
    const wrapped = withRunLog("update-sports", async (req, res) => res.status(401).json({ error: "Unauthorized" }));
    const res = makeRes();
    await wrapped({ headers: { authorization: "Bearer wrong" } }, res);
    expect(res.statusCode).toBe(401);
    expect(global.__fakeDb.calls).toHaveLength(0);
  });

  test("no service key: runs the cron, logs nothing", async () => {
    delete process.env.SUPABASE_SERVICE_KEY;
    global.__fakeDb = createFakeDb(() => null);
    const wrapped = withRunLog("update-sports", async (req, res) => res.status(200).json({ ok: 1 }));
    const res = makeRes();
    await wrapped(authedReq(), res);
    expect(res.sent).toEqual({ ok: 1 });
    expect(global.__fakeDb.calls).toHaveLength(0);
  });

  test("Refresh button runs are logged as manual_refresh", async () => {
    global.__fakeDb = createFakeDb(() => null);
    const wrapped = withRunLog("update-sports", async (req, res) => res.status(200).json({}));
    await wrapped(authedReq({ "x-fl-trigger": "manual_refresh" }), makeRes());
    expect(global.__fakeDb.calls.find((c) => c.op === "insert").payload.trigger).toBe("manual_refresh");
  });

  test("works with api/refresh-all.js's fake res (status/json only)", async () => {
    global.__fakeDb = createFakeDb(() => null);
    const captured = { statusCode: 200, body: null };
    const fakeRes = {
      status(code) { captured.statusCode = code; return fakeRes; },
      json(body) { captured.body = body; return fakeRes; },
    };
    const wrapped = withRunLog("update-college", async (req, res) => res.status(200).json({ message: "done" }));
    await wrapped(authedReq({ "x-fl-trigger": "manual_refresh" }), fakeRes);
    expect(captured).toEqual({ statusCode: 200, body: { message: "done" } });
  });
});

describe("trigger detection", () => {
  test("defaults to schedule", () => {
    expect(detectTrigger({ headers: {} })).toBe("schedule");
    expect(detectTrigger({ headers: { "user-agent": "vercel-cron/1.0" } })).toBe("schedule");
    expect(detectTrigger(undefined)).toBe("schedule");
  });
  test("refresh-all header means manual_refresh", () => {
    expect(detectTrigger({ headers: { "x-fl-trigger": "manual_refresh" } })).toBe("manual_refresh");
  });
});

describe("unmatched extractors", () => {
  test("update-events reads espnMatch: 'Not found'", () => {
    const body = { results: { Golf: { rankings: [
      { member: "adam", pick: "Tiger Woods", espnMatch: "Not found" },
      { member: "ben", pick: "Scottie Scheffler", espnMatch: "Scottie Scheffler" },
    ] }, F1: { status: "skipped", reason: "no picks" } } };
    expect(extractUnmatched("update-events", body)).toEqual([{ category: "Golf", member_id: "adam", pick: "Tiger Woods" }]);
  });
  test("update-country reads GDP 'No data'", () => {
    const body = { results: { gdp: { rankings: [{ member: "cal", country: "Narnia", gdpGrowth: "No data" }, { member: "dan", country: "India", gdpGrowth: "6.5%" }] } } };
    expect(extractUnmatched("update-country", body)).toEqual([{ category: "Country", member_id: "cal", pick: "Narnia" }]);
  });
  test("update-entertainment reads status 'not found on TMDB' when present", () => {
    const body = { results: { Actor: { rankings: [{ member: "eve", pick: "Tom Hankz", status: "not found on TMDB" }] } } };
    expect(extractUnmatched("update-entertainment", body)).toEqual([{ category: "Actor", member_id: "eve", pick: "Tom Hankz" }]);
  });
  test("jobs without an extractor, or odd bodies, give []", () => {
    expect(extractUnmatched("update-stocks", { results: {} })).toEqual([]);
    expect(extractUnmatched("update-sports", null)).toEqual([]);
    expect(extractUnmatched("update-sports", { results: "nope" })).toEqual([]);
  });
  test("update-sports: results[league].unmatched pick strings", () => {
    const body = { results: { NBA: { status: "updated", unmatched: ["CHI Bulls"] }, MLS: { status: "skipped", reason: "no matches", unmatched: ["Austin FC"], noneMatched: true } } };
    expect(extractUnmatched("update-sports", body)).toEqual([
      { category: "NBA", member_id: null, pick: "CHI Bulls" },
      { category: "MLS", member_id: null, pick: "Austin FC" },
    ]);
  });
  test("generic { member, pick } entries, with a category override (college, stocks, early returns)", () => {
    expect(extractUnmatched("update-college", { results: { NCAAF: { unmatched: [{ member: "amy", pick: "Texass" }] } } }))
      .toEqual([{ category: "NCAAF", member_id: "amy", pick: "Texass" }]);
    expect(extractUnmatched("update-stocks", { rankings: [], results: { Stock: { unmatched: [{ member: "bo", pick: "ZZZZ" }] } } }))
      .toEqual([{ category: "Stock", member_id: "bo", pick: "ZZZZ" }]);
    expect(extractUnmatched("update-country", { results: { gdp: { status: "skipped", category: "Country", noneMatched: true, unmatched: [{ member: "cal", pick: "India", category: "Country" }] } } }))
      .toEqual([{ category: "Country", member_id: "cal", pick: "India" }]);
  });
  test("update-events: an early-return skip still reports its unmatched picks, deduped against rankings", () => {
    const body = { results: {
      Tennis: { status: "skipped", reason: "no pick matched the rankings", noneMatched: true, unmatched: [{ member: "a", pick: "Rafa" }, { member: "b", pick: "Novak" }] },
      Golf: { status: "updated", unmatched: [], rankings: [{ member: "c", pick: "Tiger", espnMatch: "Not found" }] },
    } };
    expect(extractUnmatched("update-events", body)).toEqual([
      { category: "Tennis", member_id: "a", pick: "Rafa" },
      { category: "Tennis", member_id: "b", pick: "Novak" },
      { category: "Golf", member_id: "c", pick: "Tiger" },
    ]);
    const dup = { results: { Golf: { unmatched: [{ member: "c", pick: "Tiger" }], rankings: [{ member: "c", pick: "Tiger", espnMatch: "Not found" }] } } };
    expect(extractUnmatched("update-events", dup)).toHaveLength(1);
  });
  test("update-events: a 'no data from any source' skip is an outage with every pick reported", () => {
    const body = { results: { F1: { status: "skipped", reason: "no data from any source", noneMatched: true, unmatched: [{ member: "a", pick: "Max Verstappen" }] } } };
    expect(extractNoneMatched(body)).toEqual(["F1"]);
    expect(extractUnmatched("update-events", body)).toEqual([{ category: "F1", member_id: "a", pick: "Max Verstappen" }]);
  });
  test("none-matched categories land in the summary", () => {
    const body = { message: "m", results: {
      Tennis: { status: "skipped", noneMatched: true, unmatched: [] },
      gdp: { status: "skipped", category: "Country", noneMatched: true },
      F1: { status: "updated", noneMatched: false },
    } };
    expect(extractNoneMatched(body)).toEqual(["Tennis", "Country"]);
    expect(buildSummary(body).none_matched).toEqual(["Tennis", "Country"]);
    expect(buildSummary({ message: "m", results: { F1: { status: "updated" } } }).none_matched).toBeUndefined();
    expect(extractNoneMatched(null)).toEqual([]);
  });
  test("stock picks missing an open price are counted apart from unmatched", () => {
    const body = { message: "m", results: { Stock: { status: "updated", unmatched: [], missingOpenPrice: [{ member: "m2", pick: "NVDA" }] } } };
    expect(buildSummary(body).results.Stock).toEqual({ status: "updated", unmatched: 0, missing_open_price: 1 });
    expect(extractUnmatched("update-stocks", body)).toEqual([]);
    expect(buildSummary({ message: "m", results: { Stock: { status: "updated", missingOpenPrice: [] } } }).results.Stock).toEqual({ status: "updated" });
  });
  test("entertainment's OMDb cache hits are kept in the summary", () => {
    const body = { message: "m", results: { Actor: { status: "updated", updated: 4, omdbCached: 3 } } };
    expect(buildSummary(body).results.Actor).toEqual({ status: "updated", updated: 4, omdbCached: 3 });
  });
  test("summary is capped", () => {
    const results = {};
    for (let i = 0; i < 500; i++) results["cat" + i] = { status: "updated", reason: "x".repeat(20) };
    const summary = buildSummary({ message: "m", results });
    expect(summary.results).toBeUndefined();
    expect(summary.message).toBe("m");
  });
});

const day = 24 * 60 * 60 * 1000;
const at = (offsetDays) => new Date(Date.UTC(2026, 11, 10) + offsetDays * day).toISOString();
const run = (ok, offsetDays, unmatched = []) => ({ ok, started_at: at(offsetDays), unmatched });

describe("consecutive-failure alert dedupe", () => {
  test("fires when the 2nd failure in a row lands", () => {
    expect(shouldAlertConsecutiveFailures([run(false, 2), run(false, 1), run(true, 0)])).toBe(true);
    expect(shouldAlertConsecutiveFailures([run(false, 1), run(false, 0)])).toBe(true);
  });
  test("doesn't repeat on the 3rd+ failure", () => {
    expect(shouldAlertConsecutiveFailures([run(false, 3), run(false, 2), run(false, 1), run(true, 0)])).toBe(false);
  });
  test("doesn't fire on a single failure or a success", () => {
    expect(shouldAlertConsecutiveFailures([run(false, 1), run(true, 0)])).toBe(false);
    expect(shouldAlertConsecutiveFailures([run(true, 1), run(false, 0)])).toBe(false);
    expect(shouldAlertConsecutiveFailures([run(false, 0)])).toBe(false);
  });
  test("re-arms after a success", () => {
    expect(shouldAlertConsecutiveFailures([run(false, 5), run(false, 4), run(true, 3), run(false, 2), run(false, 1)])).toBe(true);
  });
});

describe("unmatched-for-3-days alert dedupe", () => {
  const jets = { category: "NFL", member_id: null, pick: "Jets" };
  test("fires on the run where the streak first spans 3 days", () => {
    const runs = [run(true, 3, [jets]), run(true, 2, [jets]), run(true, 1, [jets]), run(true, 0, [jets])];
    expect(findNewlyStaleUnmatched(runs)).toEqual([jets]);
  });
  test("not yet at 2 days, and not again at 4 days", () => {
    expect(findNewlyStaleUnmatched([run(true, 2, [jets]), run(true, 1, [jets]), run(true, 0, [jets])])).toEqual([]);
    expect(findNewlyStaleUnmatched([run(true, 4, [jets]), run(true, 3, [jets]), run(true, 2, [jets]), run(true, 1, [jets]), run(true, 0, [jets])])).toEqual([]);
  });
  test("many same-day manual refreshes don't re-alert", () => {
    const runs = [run(true, 3.2, [jets]), run(true, 3.1, [jets]), run(true, 3, [jets]), run(true, 1.5, [jets]), run(true, 0, [jets])];
    expect(findNewlyStaleUnmatched(runs)).toEqual([]);
  });
  test("a successful run without the pick resets the streak; failed runs don't", () => {
    expect(findNewlyStaleUnmatched([run(true, 3, [jets]), run(true, 2, []), run(true, 1, [jets]), run(true, 0, [jets])])).toEqual([]);
    expect(findNewlyStaleUnmatched([run(true, 3, [jets]), run(false, 2), run(true, 1, [jets]), run(true, 0, [jets])])).toEqual([jets]);
  });
  test("weekly job crosses on its 2nd run", () => {
    expect(findNewlyStaleUnmatched([run(true, 7, [jets]), run(true, 0, [jets])])).toEqual([jets]);
  });
  test("nothing when the current run failed", () => {
    expect(findNewlyStaleUnmatched([run(false, 3), run(true, 2, [jets]), run(true, 0, [jets])])).toEqual([]);
  });
});

describe("nothing-matched alert dedupe", () => {
  const nm = (ok, offsetDays, cats) => ({ ...run(ok, offsetDays), summary: cats ? { none_matched: cats } : {} });
  test("fires on the first run with no match in a category", () => {
    expect(findNewlyNoneMatched([nm(true, 1, ["Tennis"]), nm(true, 0)])).toEqual(["Tennis"]);
    expect(findNewlyNoneMatched([nm(true, 0, ["Tennis"])])).toEqual(["Tennis"]);
  });
  test("doesn't repeat while the outage lasts; failed runs in between don't re-arm it", () => {
    expect(findNewlyNoneMatched([nm(true, 2, ["Tennis"]), nm(true, 1, ["Tennis"])])).toEqual([]);
    expect(findNewlyNoneMatched([nm(true, 2, ["Tennis"]), nm(false, 1), nm(true, 0, ["Tennis"])])).toEqual([]);
  });
  test("a new category alerts on its own; nothing when the current run failed", () => {
    expect(findNewlyNoneMatched([nm(true, 1, ["Tennis", "Golf"]), nm(true, 0, ["Tennis"])])).toEqual(["Golf"]);
    expect(findNewlyNoneMatched([nm(false, 1, ["Tennis"]), nm(true, 0)])).toEqual([]);
  });
});

describe("alerts end to end", () => {
  test("second failure in a row pushes each commissioner once", async () => {
    const history = [
      { ok: false, started_at: at(1), unmatched: [], http_status: 500, error: "ESPN down" },
      { ok: false, started_at: at(0), unmatched: [], http_status: 500, error: "ESPN down" },
      { ok: true, started_at: at(-1), unmatched: [] },
    ];
    global.__fakeDb = createFakeDb((state) => {
      if (state.table === "cron_runs" && state.op === "select") return { data: history, error: null };
      if (state.table === "profiles" && state.filters.some((f) => f[0] === "in")) return { data: [{ member_id: "duke" }], error: null };
      if (state.table === "commissioner_emails") return { data: [{ email: "Comm@Example.com" }], error: null };
      if (state.table === "profiles") return { data: [{ member_id: "duke", email: "comm@example.com" }, { member_id: "sam", email: "sam@example.com" }], error: null };
      return null;
    });
    const wrapped = withRunLog("update-sports", async (req, res) => res.status(500).json({ error: "ESPN down" }));
    await wrapped(authedReq(), makeRes());
    expect(sendPushToMember).toHaveBeenCalledTimes(1);
    expect(sendPushToMember.mock.calls[0][1]).toBe("duke");
    expect(sendPushToMember.mock.calls[0][2].title).toMatch(/update-sports failed twice/);
  });
});

describe("alerts end to end: nothing matched", () => {
  const tennisPicks = [{ category: "Tennis", member_id: "a", pick: "Rafa" }];
  test("pushes a source-outage alert, and no 'check spelling' alert for that category", async () => {
    // Current run: nothing matched in Tennis, for the 3rd day running
    // (which would otherwise also trip the 3-day unmatched alert).
    global.__fakeDb = createFakeDb((state) => {
      if (state.table === "cron_runs" && state.op === "select") return { data: [
        { ok: true, started_at: at(3), unmatched: tennisPicks, summary: { none_matched: ["Tennis"] } },
        { ok: true, started_at: at(2), unmatched: tennisPicks, summary: {} },
        { ok: true, started_at: at(0), unmatched: tennisPicks, summary: {} },
      ], error: null };
      if (state.table === "profiles" && state.filters.some((f) => f[0] === "in")) return { data: [{ member_id: "duke" }], error: null };
      if (state.table === "commissioner_emails") return { data: [], error: null };
      return { data: [], error: null };
    });
    const wrapped = withRunLog("update-events", async (req, res) => res.status(200).json({
      results: { Tennis: { status: "skipped", noneMatched: true, unmatched: [{ member: "a", pick: "Rafa" }] } },
    }));
    await wrapped(authedReq(), makeRes());
    const titles = sendPushToMember.mock.calls.map((c) => c[2].title);
    expect(titles).toEqual(["No Tennis pick matched (update-events)"]);
    expect(sendPushToMember.mock.calls[0][2].body).toMatch(/probably down or changed, not misspelled/);
    const inserted = global.__fakeDb.calls.find((c) => c.table === "cron_runs" && c.op === "insert").payload;
    expect(inserted.summary.none_matched).toEqual(["Tennis"]);
    expect(inserted.unmatched).toEqual(tennisPicks);
  });
});

describe("getLastSuccessfulRun", () => {
  test("queries ok runs for the job and returns the newest", async () => {
    const db = createFakeDb(() => ({ data: [{ started_at: at(0), finished_at: at(0), trigger: "schedule" }], error: null }));
    const result = await getLastSuccessfulRun(db.client, "update-stocks");
    expect(result.started_at).toBe(at(0));
    expect(db.calls[0].filters).toEqual(expect.arrayContaining([["eq", "job", "update-stocks"], ["eq", "ok", true]]));
  });
  test("null when nothing (or the table is missing)", async () => {
    const db = createFakeDb(() => ({ data: null, error: { code: "PGRST205", message: "missing" } }));
    expect(await getLastSuccessfulRun(db.client, "update-stocks")).toBeNull();
  });
});
