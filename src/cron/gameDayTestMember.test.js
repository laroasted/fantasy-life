/**
 * @jest-environment node
 */
// Settings → Push Test's "Game-day test" (api/push.js ?action=test-member
// with kind "game-day"): builds today's game-day pushes for everyone as a dry
// run, then sends the chosen member their own push for real. On a day none of
// their picks play it sends nothing, like the real run, and says why.

const OLD_ENV = { SUPABASE_SERVICE_KEY: process.env.SUPABASE_SERVICE_KEY };
process.env.SUPABASE_SERVICE_KEY = "test-service-key";
afterAll(() => {
  Object.entries(OLD_ENV).forEach(([k, v]) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; });
});

global.__isCommish = true;
jest.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    from: () => { throw new Error("no table reads expected"); },
    rpc: async () => ({ data: global.__isCommish, error: null }),
  }),
}));
jest.mock("../../api/_lib/push", () => ({
  sendPushToAllSubscribers: jest.fn(async () => ({ sent: 0, failed: 0 })),
  sendPushToMember: jest.fn(async () => ({ sent: 1, failed: 0 })),
  isAllowedPushEndpoint: () => true,
}));
jest.mock("../../api/_lib/gameDay", () => ({ runGameDay: jest.fn() }));

const { runGameDay } = require("../../api/_lib/gameDay");
const { sendPushToMember } = require("../../api/_lib/push");
const handler = require("../../api/push");

function fakeRes() {
  const res = { statusCode: null, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  res.setHeader = () => {};
  return res;
}

function call(body) {
  const res = fakeRes();
  const req = {
    method: "POST",
    query: { action: "test-member" },
    headers: { authorization: "Bearer user-session-token" },
    body,
  };
  return handler(req, res).then(() => res);
}

const PUSH = { memberId: "duke", title: "Game day: 2 of your picks play today", body: "Bears at Packers 1:00 PM · Bulls vs Knicks 7:00 PM", url: "/?tab=scoreboard" };

beforeEach(() => {
  global.__isCommish = true;
  runGameDay.mockClear();
  runGameDay.mockImplementation(async () => { throw new Error("runGameDay not set up"); });
  sendPushToMember.mockClear();
  // CRA's jest config resets mock implementations before each test.
  sendPushToMember.mockImplementation(async () => ({ sent: 1, failed: 0 }));
});

test("sends the member their real game-day lines from a dry run of everyone", async () => {
  runGameDay.mockImplementation(async () => ({ ok: true, sent: 0, failed: 0, pushes: [PUSH, { memberId: "other", title: "t", body: "b", url: "/" }], failedReads: ["NHL"] }));
  const res = await call({ memberId: "duke", kind: "game-day" });
  expect(res.statusCode).toBe(200);
  expect(runGameDay).toHaveBeenCalledTimes(1);
  expect(runGameDay.mock.calls[0][1]).toEqual({ dryRun: true });
  expect(sendPushToMember).toHaveBeenCalledTimes(1);
  expect(sendPushToMember.mock.calls[0][1]).toBe("duke");
  expect(sendPushToMember.mock.calls[0][2]).toEqual({ title: PUSH.title, body: PUSH.body, url: PUSH.url });
  expect(res.body.sent).toBe(1);
  expect(res.body.gameDay).toEqual({ hasGames: true, title: PUSH.title, body: PUSH.body, members: 2, failedReads: ["NHL"], skipped: null });
});

test("sends nothing when none of the member's picks play today", async () => {
  runGameDay.mockImplementation(async () => ({ ok: true, sent: 0, failed: 0, pushes: [{ memberId: "other", title: "t", body: "b", url: "/" }], failedReads: [] }));
  const res = await call({ memberId: "duke", kind: "game-day" });
  expect(res.statusCode).toBe(200);
  expect(sendPushToMember).not.toHaveBeenCalled();
  expect(res.body.sent).toBe(0);
  expect(res.body.gameDay.hasGames).toBe(false);
  expect(res.body.gameDay.members).toBe(1);
  expect(res.body.gameDay.reason).toBe("none of this member's picks play today");
});

test("an unread league with no push for the member sends nothing and names the league", async () => {
  runGameDay.mockImplementation(async () => ({ ok: true, sent: 0, failed: 0, pushes: [], failedReads: ["NHL"], skipped: "no_games_today" }));
  const res = await call({ memberId: "duke", kind: "game-day" });
  expect(res.statusCode).toBe(200);
  expect(sendPushToMember).not.toHaveBeenCalled();
  expect(res.body.gameDay.reason).toBe("none of this member's picks play today in the leagues that could be read (couldn't read NHL)");
  expect(res.body.gameDay.failedReads).toEqual(["NHL"]);
});

test("a skipped run sends nothing and says why", async () => {
  runGameDay.mockImplementation(async () => ({ ok: true, sent: 0, failed: 0, pushes: [], failedReads: [], skipped: "offseason" }));
  const res = await call({ memberId: "duke", kind: "game-day" });
  expect(sendPushToMember).not.toHaveBeenCalled();
  expect(res.body.gameDay.skipped).toBe("offseason");
  expect(res.body.gameDay.reason).toBe("the season is between fantasy years");
});

test("a failed read of every league is a 500 with the reason, and sends nothing", async () => {
  runGameDay.mockImplementation(async () => { throw new Error("every schedule read failed (NFL, NBA)"); });
  const res = await call({ memberId: "duke", kind: "game-day" });
  expect(res.statusCode).toBe(500);
  expect(res.body).toEqual({ error: "Game-day test failed", detail: "every schedule read failed (NFL, NBA)" });
  expect(sendPushToMember).not.toHaveBeenCalled();
});

test("still commissioner only", async () => {
  global.__isCommish = false;
  const res = await call({ memberId: "duke", kind: "game-day" });
  expect(res.statusCode).toBe(403);
  expect(runGameDay).not.toHaveBeenCalled();
  expect(sendPushToMember).not.toHaveBeenCalled();
});

test("the plain test push is unchanged", async () => {
  const res = await call({ memberId: "duke" });
  expect(res.statusCode).toBe(200);
  expect(runGameDay).not.toHaveBeenCalled();
  expect(sendPushToMember.mock.calls[0][2].title).toBe("Test notification");
});
