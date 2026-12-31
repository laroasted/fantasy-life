/**
 * @jest-environment node
 */
// A cron that can't read the season, members or picks must fail (so the run
// log and Settings → Health show it) and write no scores.

jest.mock("@supabase/supabase-js", () => ({ createClient: () => global.__db }));
jest.mock("../../api/_lib/push", () => ({ writeScoreEventsAndNotify: jest.fn(async () => {}), sendPushToMember: jest.fn(async () => ({})) }));

const JOBS = ["snapshot-scores", "update-billboard", "update-college", "update-country", "update-entertainment", "update-events", "update-projections", "update-sports", "update-stocks"];
const SEASON = { id: 1, year: 2026, status: "active", locks: {}, auto_lock_fired: {}, fy_start: "2026-02-13", fy_end: "2027-03-31", draft_date: "2026-03-15",
  gdp_forecasts: { source: "IMF", year: 2026, data: { USA: 2 }, fetched_at: "2026-12-01T00:00:00Z" } };

// `failing` is the table whose reads fail; no other table has rows but these.
function fakeDb(failing, { season = SEASON } = {}) {
  const db = { writes: [], runs: [], from(table) {
    let op = "select", payload, single = false;
    const q = new Proxy({}, { get: (_, m) => {
      if (m === "then") return (ok, bad) => Promise.resolve().then(() => {
        if (table === "cron_runs") { if (op === "insert") db.runs.push(payload); return { data: [], error: null }; }
        if (op !== "select") { db.writes.push(table); return { data: [], error: null }; }
        if (table === failing) return { data: null, error: { message: "connection lost" } };
        const rows = table === "seasons" && season ? [season] : table === "members" ? [{ id: "a", name: "Ann" }] : [];
        return { data: single ? rows[0] || null : rows, error: null };
      }).then(ok, bad);
      return (arg) => {
        if (["insert", "update", "upsert", "delete"].includes(m)) { op = m; payload = arg; }
        if (m === "maybeSingle") single = true;
        return q;
      };
    } });
    return q;
  } };
  return db;
}

async function run(job, failing, options) {
  global.__db = fakeDb(failing, options);
  const res = { code: 200, status: (c) => { res.code = c; return res; }, json: (b) => { res.body = b; return res; } };
  try { await require(`../../api/cron/${job}`)({ headers: { authorization: "Bearer s" } }, res); } catch (e) { res.code = 500; }
  const { writes, runs } = global.__db;
  return { code: res.code, logged: runs.map((r) => [r.job, r.ok]), error: runs[0] && runs[0].error, scoreWrites: writes.filter((t) => ["picks", "score_history", "projections"].includes(t)) };
}

const saved = { ...process.env };
beforeAll(() => {
  Object.assign(process.env, { CRON_SECRET: "s", SUPABASE_SERVICE_KEY: "k", TMDB_API_KEY: "t", OMDB_API_KEY: "o" });
});
afterAll(() => { process.env = saved; });
beforeEach(() => {
  ["log", "warn", "error"].forEach((m) => jest.spyOn(console, m).mockImplementation(() => {}));
  // Skip the crons' pauses and retries; leave long timers (the log budget) alone.
  const realTimeout = global.setTimeout;
  jest.spyOn(global, "setTimeout").mockImplementation((fn, ms) => realTimeout(fn, ms < 5000 ? 0 : ms));
  global.fetch = jest.fn(async () => ({ ok: false, status: 404, json: async () => ({}), text: async () => "" }));
});
afterEach(() => jest.restoreAllMocks());

const cases = JOBS.flatMap((job) => ["seasons", "members", "picks"].filter((t) => !(job === "snapshot-scores" && t === "members")).map((t) => [job, t]));
test.each(cases)("%s fails when it can't read %s", async (job, table) => {
  const r = await run(job, table);
  expect(r).toMatchObject({ code: 500, logged: [[job, false]], scoreWrites: [] });
  expect(r.error).toMatch(/connection lost/);
});

test("a league past its freeze date reports an unreadable picks table too", async () => {
  jest.useFakeTimers({ now: new Date("2026-12-29T12:00:00Z"), doNotFake: ["setTimeout", "clearTimeout", "setImmediate", "nextTick", "queueMicrotask"] });
  try {
    expect((await run("update-events", "picks")).error).toMatch(/Golf picks read failed/);
  } finally { jest.useRealTimers(); }
});

test.each(JOBS)("%s still skips quietly when there is no active season", async (job) => {
  expect(await run(job, null, { season: null })).toMatchObject({ code: 200, logged: [[job, true]], scoreWrites: [] });
});

test("one unreadable category fails the run but keeps the others' results", () => {
  const { finishRun, picksReadFailed } = require("../../api/_lib/scoring");
  const res = { status: (c) => { res.code = c; return res; }, json: (b) => { res.body = b; return res; } };
  finishRun(res, {}, { message: "done", results: { NFL: { status: "updated" }, NBA: picksReadFailed({ message: "timeout" }), MLB: { status: "error", error: "bad data" } } });
  expect(res.code).toBe(500);
  expect(res.body).toMatchObject({ error: "NBA picks read failed: timeout; MLB bad data", results: { NFL: { status: "updated" } } });
});
