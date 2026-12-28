/**
 * @jest-environment node
 */
// Grammy bonus parsing and rows, against the real 69th Grammys article
// (nominees announced, no winners yet), trimmed to the scored categories.
import fixture from "./fixtures/wikipedia-2027-grammys.json";

jest.mock("@supabase/supabase-js", () => ({ createClient: () => global.__fakeClient }));
jest.mock("../../api/_lib/push", () => ({ writeScoreEventsAndNotify: jest.fn() }));
process.env.SUPABASE_SERVICE_KEY = "k";
const { computeGrammyCategoryResults, resolveGrammyRowsForPick, planGrammyRows } =
  require("../../api/cron/update-billboard").__testing;
const { addSingleWinnerTier } = require("../../api/cron/update-projections").__testing;

const WIKI = fixture.parse.wikitext["*"];
const nominated = computeGrammyCategoryResults(WIKI, false);
const rowsFor = (pick, results = nominated) => resolveGrammyRowsForPick(pick, results);
const plan = (pick, stored = [], locks = {}, results = nominated) => planGrammyRows(rowsFor(pick, results), stored, locks, "Jo");
const asStored = (p) => p.inserts.map((r, i) => ({ id: i + 1, ...r }));

test("scores every drafted artist's nominations before the ceremony", () => {
  expect(nominated).toHaveLength(7);
  const totals = {};
  ["Olivia Dean", "Olivia Rodrigo", "Morgan Wallen", "Drake", "Taylor Swift", "Harry Styles", "Bad Bunny", "BTS", "Lady Gaga",
    "Luke Combs", "Noah Kahan", "Bruno Mars"].forEach((p) => { const r = plan(p); if (r) totals[p] = r.tier; });
  expect(totals).toEqual({ "Olivia Dean": 4, "Olivia Rodrigo": 4, "Taylor Swift": 3, "Bruno Mars": 4 });
});

test("each row names the nominated work", () => {
  expect(rowsFor("Bruno Mars").map((r) => [r.category, r.result, r.entry, r.pts])).toEqual([
    ["Album of the Year", "nom", "The Romantic", 1],
    ["Record of the Year", "nom", "I Just Might", 1],
    ["Song of the Year", "nom", "Risk It All", 1],
    ["Best Pop Vocal Album", "nom", "The Romantic", 1],
  ]);
  expect(rowsFor("Taylor Swift").map((r) => r.entry)).toEqual(["The Life of a Showgirl", "The Fate of Ophelia", "I Knew It, I Knew You (from Toy Story 5)"]);
  expect(rowsFor("Don Toliver").map((r) => [r.category, r.entry])).toEqual([["Best Rap Album", "Octane"], ["Best New Artist", null]]);
});

test("a second run changes nothing", () => {
  const first = plan("Olivia Dean");
  expect(first.inserts).toHaveLength(4);
  expect(plan("Olivia Dean", asStored(first))).toMatchObject({ tier: 4, updates: [], inserts: [] });
});

const WON = WIKI.replace(/^\* (\[\[The Romantic \(album\).*)$/m, "* '''$1'''"); // Album of the Year is first
test("a win replaces its nomination, and only once the ceremony has happened", () => {
  const stored = asStored(plan("Bruno Mars"));
  const early = plan("Bruno Mars", stored, {}, computeGrammyCategoryResults(WON, false));
  expect(early.tier).toBe(4);
  const after = computeGrammyCategoryResults(WON, true);
  const won = plan("Bruno Mars", stored, {}, after);
  expect(won).toMatchObject({ tier: 10, inserts: [], updates: [{ id: 1, patch: { result: "win", pts: 7 } }] });
  expect(won.label).toMatch(/^Won Album of the Year \| Nominated Record/);
  expect(plan("Olivia Dean", [], {}, after).tier).toBe(4);
  // The page losing its winner mark doesn't take the win back.
  const wonRows = stored.map((r, i) => (i === 0 ? { ...r, result: "win", pts: 7 } : r));
  expect(plan("Bruno Mars", wonRows)).toMatchObject({ tier: 10, updates: [] });
});

test("locked and hand-added rows are kept and counted", () => {
  const stored = [
    { id: 9, category: "Best Rap Song", result: "win", entry: "X", pts: 3 },
    { id: 10, category: "Album of the Year", result: "nom", entry: "The Art of Loving", pts: 2 },
  ];
  expect(plan("Olivia Dean", stored).tier).toBe(3 + 1 + 3);
  expect(plan("Olivia Dean", stored, { "Musician|Jo|grammys|row1": true }).tier).toBe(3 + 2 + 3);
  expect(plan("Olivia Dean", stored, { "Musician|Jo|d1|pts": true }).tier).toBe(3 + 2 + 3);
});

test("a duplicate category row is zeroed, so the rows add up to the bonus", () => {
  const stored = asStored(plan("Olivia Dean")).concat({ id: 5, category: "Album of the Year", result: "nom", entry: "", pts: 1 });
  expect(plan("Olivia Dean", stored)).toMatchObject({ tier: 4, inserts: [], updates: [{ id: 5, patch: { pts: 0 } }] });
  expect(plan("Olivia Dean", stored, { "Musician|Jo|grammys|row4": true })).toMatchObject({ tier: 5, updates: [] });
});

test("a projected win adds only what the nomination hasn't already paid", () => {
  const models = [{ id: 1, bonusSampler: () => 4 }, { id: 2, bonusSampler: () => 0 }];
  const total = (banked) => addSingleWinnerTier(models, { 1: 0.6, 2: 0.1 }, 7, "Projected", banked).map((m) => m.bonusSampler());
  expect(total({ 1: 1, 2: 1 })).toEqual([10, 0]);
  expect(total({ 1: 7 })).toEqual([4, 0]); // already won and scored
});

test("the cron writes the bonus, its note and the rows, and leaves a locked bonus alone", async () => {
  process.env.CRON_SECRET = "s";
  const tables = {
    seasons: [{ year: 2026, status: "active", locks: { "Musician|Bo|bonus": true }, fy_start: "2026-02-13", fy_end: "2026-02-20" }],
    members: [{ id: "jo", name: "Jo" }, { id: "bo", name: "Bo" }],
    picks: [
      { id: 1, season_year: 2026, category: "Musician", member_id: "jo", pick: "Olivia Dean", base: 2, bonus: 0 },
      { id: 2, season_year: 2026, category: "Musician", member_id: "bo", pick: "Bruno Mars", base: 1, bonus: 0 },
    ],
    // Every chart week already cached, so nothing is fetched.
    billboard_weeks: Array.from({ length: 60 }, (_, i) => ({
      chart_date: new Date(Date.UTC(2026, 1, 14 + 7 * i)).toISOString().slice(0, 10), rank: 1, title: "Man I Need", artist: "Olivia Dean",
    })),
    music_songs: [], music_grammys: [], cron_runs: [],
  };
  global.__fakeClient = { from(table) {
    const eqs = []; let op = "select"; let payload; let one = false;
    const q = new Proxy({}, { get: (_t, m) => {
      if (m === "then") return (ok) => {
        const rows = tables[table] || (tables[table] = []);
        const hit = rows.filter((r) => eqs.every(([c, v]) => r[c] === v));
        if (op === "insert") rows.push(...[].concat(payload));
        if (op === "update") hit.forEach((r) => Object.assign(r, payload));
        if (op === "delete") tables[table] = rows.filter((r) => !hit.includes(r));
        return ok({ data: one ? hit[0] : hit.map((r) => ({ ...r })), error: null });
      };
      return (a, b) => {
        if (m === "eq") eqs.push([a, b]);
        if (["insert", "update", "delete"].includes(m)) { op = m; payload = a; }
        if (m === "single" || m === "maybeSingle") one = true;
        return q;
      };
    } });
    return q;
  } };
  // The season window comes from the Oscars article; give it one past the Grammys.
  global.fetch = jest.fn(async (url) => {
    const page = decodeURIComponent(String(url));
    if (/2027 Grammy Awards/.test(page)) return { ok: true, status: 200, json: async () => fixture };
    if (/Academy Awards/.test(page)) return { ok: true, status: 200, json: async () => ({ parse: { wikitext: { "*": "{{Infobox film awards\n| date = March 14, 2027\n}}" } } }) };
    return { ok: false, status: 404, json: async () => ({}), text: async () => "" };
  });
  const res = { status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; }, setHeader() {} };
  await require("../../api/cron/update-billboard")({ headers: { authorization: "Bearer s" }, query: {} }, res);
  expect(res.code).toBe(200);
  expect(tables.picks[0]).toMatchObject({ bonus: 4, bonus_note: "Nominated Album of the Year | Nominated Record of the Year | Nominated Song of the Year | Nominated Best Pop Vocal Album" });
  expect(tables.picks[1].bonus).toBe(0);
  expect(tables.music_grammys).toHaveLength(4);
  expect(tables.music_grammys[0]).toEqual({ pick_id: 1, category: "Album of the Year", result: "nom", entry: "The Art of Loving", pts: 1, note: null });
});
