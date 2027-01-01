/**
 * @jest-environment node
 */
// api/push.js ?action=draft-readiness: commissioner only, and never an email.
let mockTables;
let mockIsCommissioner;
jest.mock("web-push", () => ({ setVapidDetails: jest.fn(), sendNotification: jest.fn() }));
jest.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    rpc: () => Promise.resolve({ data: mockIsCommissioner, error: null }),
    from: (t) => {
      const q = { select: () => q, not: () => q, then: (ok, no) => Promise.resolve(mockTables[t]).then(ok, no) };
      return q;
    },
  }),
}));
Object.assign(process.env, { SUPABASE_SERVICE_KEY: "k", REACT_APP_VAPID_PUBLIC_KEY: "x", VAPID_PRIVATE_KEY: "x", VAPID_SUBJECT: "mailto:a@b.c" });
const handler = require("../../api/push");

async function call(headers = { authorization: "Bearer t" }) {
  const res = { status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; }, setHeader() {} };
  await handler({ method: "POST", query: { action: "draft-readiness" }, headers, body: {} }, res);
  return res;
}

beforeEach(() => {
  mockIsCommissioner = true;
  mockTables = {
    email_member_map: { data: [{ member_id: "a", email: "A@x.com" }, { member_id: "b", email: "b@x.com" }], error: null },
    profiles: { data: [{ member_id: "a", claim_method: "auto", email: "a@x.com" }, { member_id: "c", claim_method: null, email: "b@x.com" }], error: null },
    push_subscriptions: { data: [{ member_id: "a" }, { member_id: "a" }], error: null },
  };
});

it("reports each member's sign-in and alerts", async () => {
  const res = await call();
  expect(res.code).toBe(200);
  expect(res.body.members).toEqual({
    a: { onEmailList: true, claim: "auto", emailMatches: true, devices: 2 },
    b: { onEmailList: true, claim: null, emailMatches: false, devices: 0 },
    c: { onEmailList: false, claim: "unchecked", emailMatches: false, devices: 0 },
  });
  expect(JSON.stringify(res.body)).not.toContain("@");
});

it("refuses anyone but the commissioner", async () => {
  mockIsCommissioner = false;
  expect((await call()).code).toBeGreaterThanOrEqual(401);
  expect((await call({})).code).toBeGreaterThanOrEqual(401);
});

it("says so when a read fails, rather than showing nobody ready", async () => {
  mockTables.profiles = { data: null, error: { message: "down" } };
  expect((await call()).code).toBe(500);
});
