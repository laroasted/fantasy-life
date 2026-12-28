/**
 * @jest-environment node
 */
// api/push.js ?action=weekly-digest writes to the cron run log (job
// "weekly-digest") so Settings → Health can show a missed or failed Monday
// digest. Test calls (dryRun, memberId) are not logged.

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
jest.mock("../../api/_lib/weeklyDigest", () => ({ runWeeklyDigest: jest.fn() }));

const { runWeeklyDigest } = require("../../api/_lib/weeklyDigest");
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
    query: { action: "weekly-digest" },
    headers: { authorization: "Bearer test-secret" },
    body,
  };
  return handler(req, res).then(() => res);
}

beforeEach(() => {
  global.__runRows = [];
});

test("a scheduled run that sends is logged as ok", async () => {
  runWeeklyDigest.mockImplementation(async () => ({ ok: true, sent: 3, failed: 0, digests: [{}, {}, {}] }));
  const res = await call();
  expect(res.statusCode).toBe(200);
  expect(res.body.message).toBe("Sent 3 pushes to 3 members, 0 failed");
  expect(global.__runRows).toHaveLength(1);
  expect(global.__runRows[0]).toMatchObject({ job: "weekly-digest", ok: true });
});

test("a skipped week is logged as ok with the reason", async () => {
  runWeeklyDigest.mockImplementation(async () => ({ ok: true, skipped: "offseason", sent: 0, failed: 0, digests: [] }));
  const res = await call();
  expect(res.statusCode).toBe(200);
  expect(res.body.message).toBe("Skipped: offseason");
  expect(global.__runRows[0]).toMatchObject({ job: "weekly-digest", ok: true });
});

test("every send failing is a 500 and a failed run", async () => {
  runWeeklyDigest.mockImplementation(async () => ({ ok: true, sent: 0, failed: 2, digests: [{}, {}] }));
  const res = await call();
  expect(res.statusCode).toBe(500);
  expect(res.body.error).toBe("Weekly digest: no push was delivered");
  expect(global.__runRows[0]).toMatchObject({ job: "weekly-digest", ok: false });
  expect(global.__runRows[0].error).toBe("Weekly digest: no push was delivered: 2 sends failed for 2 members");
});

test("a thrown error is a 500 and a failed run", async () => {
  runWeeklyDigest.mockImplementation(async () => { throw new Error("standings read failed"); });
  const res = await call();
  expect(res.statusCode).toBe(500);
  expect(res.body).toMatchObject({ error: "Weekly digest failed", detail: "standings read failed" });
  expect(global.__runRows[0]).toMatchObject({ job: "weekly-digest", ok: false });
});

test("dryRun and memberId test calls are not logged", async () => {
  runWeeklyDigest.mockImplementation(async () => ({ ok: true, sent: 0, failed: 0, digests: [{}] }));
  const dry = await call({ dryRun: true });
  expect(dry.statusCode).toBe(200);
  expect(dry.body.message).toBe("Dry run: built 1 digest, sent nothing");
  await call({ memberId: "adam" });
  expect(global.__runRows).toHaveLength(0);
});
