/**
 * @jest-environment node
 */
// api/push.js ?action=calendar-sync: the schedule and the commissioner may run
// it, nobody else, and only scheduled runs are logged as job "calendar-sync".
const OLD_ENV = { CRON_SECRET: process.env.CRON_SECRET, SUPABASE_SERVICE_KEY: process.env.SUPABASE_SERVICE_KEY };
process.env.CRON_SECRET = "test-secret";
process.env.SUPABASE_SERVICE_KEY = "test-service-key";
afterAll(() => Object.entries(OLD_ENV).forEach(([k, v]) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; }));

global.__isCommissioner = false;
jest.mock("@supabase/supabase-js", () => ({ createClient: () => ({ rpc: async () => ({ data: global.__isCommissioner, error: null }) }) }));
jest.mock("../../api/_lib/push", () => ({ sendPushToAllSubscribers: jest.fn(), sendPushToMember: jest.fn(), isAllowedPushEndpoint: () => true }));
jest.mock("../../api/_lib/calendarSync", () => ({ runCalendarSync: jest.fn() }));
jest.mock("../../api/_lib/cronRuns", () => ({ withRunLog: jest.fn((job, fn) => fn), notifyCommissioners: jest.fn() }));

const { runCalendarSync } = require("../../api/_lib/calendarSync");
const { withRunLog, notifyCommissioners } = require("../../api/_lib/cronRuns");
const handler = require("../../api/push");
const OK = { season: 2027, held: [], events_added: 50, films_added: 1, films_updated: 0, films_removed: 0, dates_set: 2, espn_failed: ["hockey/nhl"] };

async function call(authorization) {
  const res = { statusCode: null, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
  await handler({ method: "POST", query: { action: "calendar-sync" }, headers: authorization ? { authorization } : {}, body: {} }, res);
  return res;
}
beforeEach(() => { jest.clearAllMocks(); global.__isCommissioner = false; withRunLog.mockImplementation((job, fn) => fn); runCalendarSync.mockResolvedValue({ ...OK }); jest.spyOn(console, "error").mockImplementation(() => {}); });
afterEach(() => jest.restoreAllMocks());

test("anonymous and ordinary members are refused", async () => {
  expect((await call()).statusCode).toBe(401);
  expect((await call("Bearer member-token")).statusCode).toBe(403);
  expect(runCalendarSync).not.toHaveBeenCalled();
});
test("a commissioner can run it, unlogged", async () => {
  global.__isCommissioner = true;
  expect((await call("Bearer boss-token")).statusCode).toBe(200);
  expect(withRunLog).not.toHaveBeenCalled();
});
test("the schedule runs it, logged; a failure is a 500", async () => {
  expect((await call("Bearer test-secret")).body.message).toBe("Added 50 events; films: 1 added, 0 updated, 0 removed; dates set: 2; ESPN read failed: hockey/nhl");
  expect(withRunLog).toHaveBeenCalledWith("calendar-sync", expect.any(Function));
  runCalendarSync.mockRejectedValue(new Error("down"));
  expect((await call("Bearer test-secret")).statusCode).toBe(500);
});
test("a held date alerts commissioners on Mondays only", async () => {
  runCalendarSync.mockResolvedValue({ ...OK, held: [{ title: "Oscars", from: "2028-03-05", to: "2028-04-30" }] });
  const day = jest.spyOn(Date.prototype, "getUTCDay").mockReturnValue(2); // Tuesday
  await call("Bearer test-secret");
  expect(notifyCommissioners).not.toHaveBeenCalled();
  day.mockReturnValue(1); // Monday
  await call("Bearer test-secret");
  expect(notifyCommissioners).toHaveBeenCalledTimes(1);
});
