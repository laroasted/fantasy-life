/**
 * @jest-environment node
 */
// api/_lib/scoring.js and api/_lib/breakdownRows.js: what every scoring cron shares.

jest.mock("@supabase/supabase-js", () => ({ createClient: () => ({ client: true }) }));
const { startCron, assignRankPoints, updatePickScore, scoreDelta, finishRun } = require("../../api/_lib/scoring");
const { syncBreakdownRows, roundsWanted, SPORT_ROUNDS } = require("../../api/_lib/breakdownRows");

beforeEach(() => ["log", "error"].forEach((m) => jest.spyOn(console, m).mockImplementation(() => {})));
afterEach(() => jest.restoreAllMocks());

// In-memory stand-in for one Supabase table.
function fakeTable(rows) {
  let nextId = 100;
  const db = { rows, from: () => {
    let op = "select", payload;
    const filters = [];
    const q = {
      select: () => q, delete: () => { op = "delete"; return q; },
      insert: (p) => { op = "insert"; payload = p; return q; }, update: (p) => { op = "update"; payload = p; return q; },
      // SQL: "= null" matches nothing.
      eq: (k, v) => { filters.push((r) => v !== null && r[k] === v); return q; },
      is: (k, v) => { filters.push((r) => r[k] === v); return q; }, in: (k, v) => { filters.push((r) => v.includes(r[k])); return q; },
      then: (ok, bad) => Promise.resolve().then(() => {
        const hit = db.rows.filter((r) => filters.every((f) => f(r)));
        if (op === "insert") db.rows.push({ id: nextId++, ...payload });
        if (op === "update") hit.forEach((r) => Object.assign(r, payload));
        if (op === "delete") db.rows = db.rows.filter((r) => !hit.includes(r));
        return { data: hit.map((r) => ({ ...r })), error: null };
      }).then(ok, bad),
    };
    return q;
  } };
  return db;
}

describe("startCron", () => {
  const saved = { ...process.env };
  afterEach(() => { process.env = { ...saved }; });
  const call = (authorization) => {
    const res = { status: (c) => { res.code = c; return res; }, json: () => res };
    return { client: startCron({ headers: { authorization } }, res), code: res.code };
  };
  test("refuses a wrong or unset secret, then a missing service key", () => {
    delete process.env.CRON_SECRET;
    expect(call("Bearer undefined")).toEqual({ client: null, code: 401 });
    process.env.CRON_SECRET = "s";
    delete process.env.SUPABASE_SERVICE_KEY;
    expect(call("Bearer nope")).toEqual({ client: null, code: 401 });
    expect(call("Bearer s")).toEqual({ client: null, code: 500 });
    process.env.SUPABASE_SERVICE_KEY = "k";
    expect(call("Bearer s")).toEqual({ client: { client: true }, code: undefined });
  });
});

describe("assignRankPoints", () => {
  test("ties share the average; a null metric is skipped", () => {
    const rows = [5, 5, 3, null].map((gdp) => ({ gdp }));
    assignRankPoints(rows, 12, { metricKey: "gdp" });
    expect(rows).toEqual([{ gdp: 5, newBase: 11.5, rank: 1 }, { gdp: 5, newBase: 11.5, rank: 1 }, { gdp: 3, newBase: 10, rank: 3 }, { gdp: null }]);
  });
  test("a NaN metric doesn't hang", () => {
    expect(assignRankPoints([{ m: NaN }, { m: NaN }], 12, { metricKey: "m" }).map((r) => r.newBase)).toEqual([12, 11]);
  });
});

describe("finishRun", () => {
  const finish = (client, body) => {
    const res = { status: (c) => { res.code = c; return res; }, json: (b) => { res.body = b; return res; } };
    finishRun(res, client, body);
    return res;
  };
  const failingDb = () => {
    const q = { update: () => q, eq: () => q, select: async () => ({ data: null, error: { message: "timeout" } }) };
    return { from: () => q };
  };

  test("a failed score write fails that run and no other", async () => {
    const run = failingDb(), otherRun = fakeTable([{ id: 1, base: 5 }]);
    expect(await updatePickScore(run, 7, { base: 7 }, { base: 5 })).toMatchObject({ ok: false, raced: false });
    await updatePickScore(otherRun, 1, { base: 7 }, { base: 5 });
    expect(finish(run, { message: "done", rankings: [1] })).toMatchObject({ code: 500, body: { error: "1 failed write(s), first: picks 7: timeout", rankings: [1] } });
    expect(finish(otherRun, { message: "done" })).toMatchObject({ code: 200, body: { message: "done" } });
  });
  test("losing a race to another run is not a failure", async () => {
    const db = fakeTable([{ id: 1, base: 9 }]);
    expect(await updatePickScore(db, 1, { base: 7 }, { base: 5 })).toMatchObject({ raced: true });
    expect(finish(db, { message: "done" }).code).toBe(200);
  });
});
describe("updatePickScore", () => {
  test("two runs that read the same score: only the first counts", async () => {
    const db = fakeTable([{ id: 1, base: 5, bonus: null }]);
    expect(await updatePickScore(db, 1, { base: 7 }, { base: 5 })).toMatchObject({ ok: true });
    expect(await updatePickScore(db, 1, { base: 7 }, { base: 5 })).toMatchObject({ ok: false, raced: true });
  });
  test("an unset score can still be written", async () => {
    const db = fakeTable([{ id: 1, base: 5, bonus: null }]);
    expect(await updatePickScore(db, 1, { bonus: 3 }, { bonus: null })).toMatchObject({ ok: true });
    expect(db.rows[0].bonus).toBe(3);
  });
  test("scoreDelta treats a missing score as 0", () => {
    expect(scoreDelta({ base: "5.5", bonus: null }, { base: 7, bonus: 2 })).toBe(3.5);
  });
});

describe("syncBreakdownRows", () => {
  const run = (db, wanted, over = {}) => syncBreakdownRows(db, {
    ...SPORT_ROUNDS, league: "NFL", picks: [{ id: 1, member_id: "a" }], locks: {}, memberNameById: { a: "Ann" }, wantedFor: () => roundsWanted(wanted), ...over,
  });
  const round = (round_name, pts) => ({ round_name, opponent: null, result: "Won", series: null, pts, note: null });
  const stored = () => [{ id: 1, pick_id: 1, round_order: 1, ...round("Divisional", 3) }];

  test("orderFollowsWanted puts an earlier round added late in front", async () => {
    const db = fakeTable(stored());
    await run(db, [round("Wild Card", 2), round("Divisional", 3)], { orderFollowsWanted: true });
    expect(db.rows.map((r) => [r.round_name, r.round_order]).sort()).toEqual([["Divisional", 2], ["Wild Card", 1]]);
    const appended = fakeTable(stored());
    await run(appended, [round("Wild Card", 2), round("Divisional", 3)]);
    expect(appended.rows.map((r) => [r.round_name, r.round_order])).toEqual([["Divisional", 1], ["Wild Card", 2]]);
  });
  test("bonus, row and field locks are respected", async () => {
    for (const key of ["bonus", "row0", "d0|pts"]) {
      const db = fakeTable(stored());
      await run(db, [round("Divisional", 9)], { locks: { ["NFL|Ann|" + key]: true } });
      expect([key, db.rows[0].pts]).toEqual([key, 3]);
    }
  });
});
