/**
 * @jest-environment node
 */
// api/push.js ?action=game-day writes to the cron run log (job "game-day")
// so Settings → Health can show a missed or failed morning push. Test calls
// (dryRun, memberId) are not logged.

const OLD_ENV = { CRON_SECRET: process.env.CRON_SECRET, SUPABASE_SERVICE_KEY: process.env.SUPABASE_SERVICE_KEY };
process.env.CRON_SECRET = "test-secret";
process.env.SUPABASE_SERVICE_KEY = "test-service-key";
afterAll(() => {
  Object.entries(OLD_ENV).forEach(([k, v]) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; });
});

global.__runRows = [];
jest.mock("@supabase/supabase-js", () => ({
  createClient: () => {
    function builder(table) {
      let op = "select";
      let payload = null;
      const q = {
        select() { return q; },
        insert(row) { op = "insert"; payload = row; return q; },
        delete() { op = "delete"; return q; },
        eq() { return q; },
        lt() { return q; },
        in() { return q; },
        not() { return q; },
        order() { return q; },
        limit() { return q; },
        then(resolve, reject) {
          if (table === "cron_runs" && op === "insert") global.__runRows.push(payload);
          return Promise.resolve({ data: [], error: null }).then(resolve, reject);
        },
      };
      return q;
    }
    return { from: builder, rpc: async () => ({ data: [], error: null }) };
  },
}));
jest.mock("../../api/_lib/push", () => ({
  sendPushToAllSubscribers: jest.fn(async () => ({ sent: 0, failed: 0 })),
  sendPushToMember: jest.fn(async () => ({ sent: 0, failed: 0 })),
  isAllowedPushEndpoint: () => true,
}));
jest.mock("../../api/_lib/gameDay", () => ({ runGameDay: jest.fn() }));

const { runGameDay } = require("../../api/_lib/gameDay");
const handler = require("../../api/push");

function fakeRes() {
  const res = { statusCode: null, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  res.setHeader = () => {};
  return res;
}

function call(body = {}) {
  const res = fakeRes();
  const req = {
    method: "POST",
    query: { action: "game-day" },
    headers: { authorization: "Bearer test-secret" },
    body,
  };
  return handler(req, res).then(() => res);
}

beforeEach(() => {
  global.__runRows = [];
});

test("a scheduled run that sends is logged as ok", async () => {
  runGameDay.mockImplementation(async () => ({ ok: true, sent: 2, failed: 0, pushes: [{}, {}], failedReads: [] }));
  const res = await call();
  expect(res.statusCode).toBe(200);
  expect(res.body.message).toBe("Sent 2 pushes to 2 members, 0 failed");
  expect(global.__runRows).toHaveLength(1);
  expect(global.__runRows[0]).toMatchObject({ job: "game-day", ok: true });
});

test("a league that couldn't be read is named in the message, and the run stays ok", async () => {
  runGameDay.mockImplementation(async () => ({ ok: true, sent: 1, failed: 0, pushes: [{}], failedReads: ["NHL", "Golf"] }));
  const res = await call();
  expect(res.statusCode).toBe(200);
  expect(res.body.message).toBe("Sent 1 push to 1 member, 0 failed; couldn't read NHL, Golf");
  expect(global.__runRows[0]).toMatchObject({ job: "game-day", ok: true });
});

test("a day with no games is logged as ok with the reason", async () => {
  runGameDay.mockImplementation(async () => ({ ok: true, skipped: "no_games_today", sent: 0, failed: 0, pushes: [], failedReads: [] }));
  const res = await call();
  expect(res.statusCode).toBe(200);
  expect(res.body.message).toBe("Skipped: no_games_today");
  expect(global.__runRows[0]).toMatchObject({ job: "game-day", ok: true });
});

test("every send failing is a 500 and a failed run", async () => {
  runGameDay.mockImplementation(async () => ({ ok: true, sent: 0, failed: 2, pushes: [{}, {}], failedReads: [] }));
  const res = await call();
  expect(res.statusCode).toBe(500);
  expect(res.body.error).toBe("Game-day push: no push was delivered");
  expect(global.__runRows[0]).toMatchObject({ job: "game-day", ok: false });
  expect(global.__runRows[0].error).toBe("Game-day push: no push was delivered: 2 sends failed for 2 members");
});

test("a thrown error (every schedule read failed) is a 500 and a failed run", async () => {
  runGameDay.mockImplementation(async () => { throw new Error("every schedule read failed"); });
  const res = await call();
  expect(res.statusCode).toBe(500);
  expect(res.body).toMatchObject({ error: "Game-day push failed", detail: "every schedule read failed" });
  expect(global.__runRows[0]).toMatchObject({ job: "game-day", ok: false });
});

test("dryRun and memberId test calls are not logged", async () => {
  runGameDay.mockImplementation(async () => ({ ok: true, sent: 0, failed: 0, pushes: [{}], failedReads: [] }));
  const dry = await call({ dryRun: true });
  expect(dry.statusCode).toBe(200);
  expect(dry.body.message).toBe("Dry run: built 1 push, sent nothing");
  await call({ memberId: "adam" });
  expect(global.__runRows).toHaveLength(0);
});

test("an unauthorized call is refused", async () => {
  const res = fakeRes();
  await handler({ method: "POST", query: { action: "game-day" }, headers: {}, body: {} }, res);
  expect(res.statusCode).toBe(401);
});
