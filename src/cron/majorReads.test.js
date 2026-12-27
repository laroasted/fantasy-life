/**
 * @jest-environment node
 */
// Tennis/Golf major reads in api/cron/update-events.js. A bad ESPN read
// must fail the whole read (ok: false), which leaves every stored bonus
// and breakdown row alone. If it reads as "no majors played" instead, the
// cron resets major rows to "Not yet played" and clears real bonuses.
// Lives under src/ because that's the only folder Create React App's Jest
// runs. Only the read helpers run here, so the database and push are inert.

jest.mock("@supabase/supabase-js", () => ({ createClient: () => ({}) }));
jest.mock("../../api/_lib/push", () => ({ writeScoreEventsAndNotify: jest.fn(async () => {}) }));

const { fetchGolfMajorBonus, fetchTennisMajorBonus } = require("../../api/cron/update-events").__testing;

const THIS_YEAR = new Date().getFullYear();
const WINDOW = { start: THIS_YEAR + "-01-01", end: THIS_YEAR + "-12-31" };

const masters = { id: "401", name: "Masters Tournament", date: THIS_YEAR + "-04-12T22:00Z", status: { type: { completed: true } } };
const golfer = (name, pos) => ({ athlete: { displayName: name }, status: { position: { displayValue: String(pos) } } });
const leaderboard = (competitors) => ({ events: [{ id: "401", competitions: [{ competitors }] }] });

// Answers ESPN URLs from a table: scoreboard by year, leaderboard by id.
function mockEspn({ scoreboard = {}, leaderboards = {} }) {
  global.fetch = async (url) => {
    const year = (url.match(/dates=(\d{4})/) || [])[1];
    const id = (url.match(/tournamentId=(\w+)/) || [])[1];
    const body = url.includes("/leaderboard") ? leaderboards[id] : scoreboard[year];
    if (body === undefined) return { ok: false, status: 503, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => body };
  };
}

const realFetch = global.fetch;
let errorSpy, logSpy;
beforeEach(() => {
  errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
  logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  global.fetch = realFetch;
  errorSpy.mockRestore();
  logSpy.mockRestore();
});

test("Golf: a full read scores the major and writes its row", async () => {
  mockEspn({ scoreboard: { [THIS_YEAR]: { events: [masters] } }, leaderboards: { 401: leaderboard([golfer("Scottie Scheffler", 1), golfer("Rory McIlroy", 2)]) } });
  const r = await fetchGolfMajorBonus(WINDOW);
  expect(r.ok).toBe(true);
  expect(r.byAthlete["Scottie Scheffler"].total).toBe(5);
  expect(r.events.find((e) => e.label === "Masters").rowFor("Scottie Scheffler").result).toBe("Winner");
});

test("Golf: a leaderboard HTTP error fails the whole read", async () => {
  mockEspn({ scoreboard: { [THIS_YEAR]: { events: [masters] } } });
  const r = await fetchGolfMajorBonus(WINDOW);
  expect(r).toEqual({ byAthlete: {}, events: [], ok: false });
});

test("Golf: a 200 leaderboard with no players fails the whole read", async () => {
  mockEspn({ scoreboard: { [THIS_YEAR]: { events: [masters] } }, leaderboards: { 401: { events: [] } } });
  const r = await fetchGolfMajorBonus(WINDOW);
  expect(r).toEqual({ byAthlete: {}, events: [], ok: false });
});

test("Golf: a finished major whose leaderboard shows no winner fails the whole read", async () => {
  mockEspn({ scoreboard: { [THIS_YEAR]: { events: [masters] } }, leaderboards: { 401: leaderboard([golfer("Rory McIlroy", ""), golfer("Jon Rahm", "")]) } });
  const r = await fetchGolfMajorBonus(WINDOW);
  expect(r).toEqual({ byAthlete: {}, events: [], ok: false });
});

test("Golf: a scoreboard year that has started but returns no events fails the whole read", async () => {
  mockEspn({ scoreboard: { [THIS_YEAR]: { events: [] } } });
  const r = await fetchGolfMajorBonus(WINDOW);
  expect(r).toEqual({ byAthlete: {}, events: [], ok: false });
});

test("Golf: next year's empty calendar is not a failure", async () => {
  const win = { start: THIS_YEAR + "-01-01", end: THIS_YEAR + 1 + "-03-15" };
  mockEspn({ scoreboard: { [THIS_YEAR]: { events: [masters] }, [THIS_YEAR + 1]: { events: [] } }, leaderboards: { 401: leaderboard([golfer("Scottie Scheffler", 1)]) } });
  const r = await fetchGolfMajorBonus(win);
  expect(r.ok).toBe(true);
  expect(r.byAthlete["Scottie Scheffler"].total).toBe(5);
});

const match = (round, a, b) => ({ status: { type: { completed: true } }, round: { id: round }, competitors: [{ athlete: { displayName: a }, winner: true }, { athlete: { displayName: b }, winner: false }] });
const tennisMajor = (groupings) => ({ id: "t1", name: "Wimbledon", date: THIS_YEAR + "-07-12T14:00Z", status: { type: { completed: true } }, groupings });
const singles = (competitions) => ({ grouping: { slug: "mens-singles" }, competitions });

test("Tennis: a full read scores the major and writes its row", async () => {
  mockEspn({ scoreboard: { [THIS_YEAR]: { events: [tennisMajor([singles([match("6", "Jannik Sinner", "Novak Djokovic"), match("7", "Jannik Sinner", "Carlos Alcaraz")])])] } } });
  const r = await fetchTennisMajorBonus(WINDOW);
  expect(r.ok).toBe(true);
  expect(r.byAthlete["Jannik Sinner"].total).toBe(5);
  expect(r.byAthlete["Carlos Alcaraz"].total).toBe(3);
  expect(r.events.find((e) => e.label === "Wimbledon").rowFor("Novak Djokovic").result).toBe("Semifinal");
});

test("Tennis: a finished major with no singles draw fails the whole read", async () => {
  mockEspn({ scoreboard: { [THIS_YEAR]: { events: [tennisMajor([])] } } });
  const r = await fetchTennisMajorBonus(WINDOW);
  expect(r).toEqual({ byAthlete: {}, events: [], ok: false });
});

test("Tennis: a finished major with no completed final fails the whole read", async () => {
  mockEspn({ scoreboard: { [THIS_YEAR]: { events: [tennisMajor([singles([match("6", "Jannik Sinner", "Novak Djokovic")])])] } } });
  const r = await fetchTennisMajorBonus(WINDOW);
  expect(r).toEqual({ byAthlete: {}, events: [], ok: false });
});

test("Tennis: a completed final with no players fails the whole read", async () => {
  const emptyFinal = { ...match("7", "x", "y"), competitors: [] };
  mockEspn({ scoreboard: { [THIS_YEAR]: { events: [tennisMajor([singles([match("6", "Jannik Sinner", "Novak Djokovic"), emptyFinal])])] } } });
  const r = await fetchTennisMajorBonus(WINDOW);
  expect(r).toEqual({ byAthlete: {}, events: [], ok: false });
});

test("Tennis: a completed final with no winner marked fails the whole read", async () => {
  const noWinner = match("7", "Jannik Sinner", "Carlos Alcaraz");
  noWinner.competitors[0].winner = false;
  mockEspn({ scoreboard: { [THIS_YEAR]: { events: [tennisMajor([singles([match("6", "Jannik Sinner", "Novak Djokovic"), noWinner])])] } } });
  const r = await fetchTennisMajorBonus(WINDOW);
  expect(r).toEqual({ byAthlete: {}, events: [], ok: false });
});

test("Tennis: a completed semifinal with no players fails the whole read", async () => {
  const emptySemi = { ...match("6", "x", "y"), competitors: [] };
  mockEspn({ scoreboard: { [THIS_YEAR]: { events: [tennisMajor([singles([emptySemi, match("7", "Jannik Sinner", "Carlos Alcaraz")])])] } } });
  const r = await fetchTennisMajorBonus(WINDOW);
  expect(r).toEqual({ byAthlete: {}, events: [], ok: false });
});

test("Tennis: a scoreboard year that has started but returns no events fails the whole read", async () => {
  mockEspn({ scoreboard: { [THIS_YEAR]: { events: [] } } });
  const r = await fetchTennisMajorBonus(WINDOW);
  expect(r).toEqual({ byAthlete: {}, events: [], ok: false });
});
