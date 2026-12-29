import { saveFinalizedDraft } from "./finalizeDraft";

// Just enough of supabase-js over plain arrays. `fail` names one request
// ("upsert seasons") to break; `lost` runs it but loses the reply.
function fakeDb({ seasons, picks = [], fail, lost, failOnCall = 1 }) {
  const db = { seasons, picks, members: [] };
  const calls = {};
  const run = (op, table, apply) => {
    const key = op + " " + table;
    calls[key] = (calls[key] || 0) + 1;
    const hit = calls[key] === failOnCall;
    if (fail === key && hit) return Promise.resolve({ data: null, error: { message: "Failed to fetch" } });
    const data = apply();
    if (lost === key && hit) return Promise.resolve({ data: null, error: { message: "Failed to fetch" } });
    return Promise.resolve({ data, error: null });
  };
  db.from = (table) => ({
    select: () => {
      const all = run("select", table, () => db[table].map((r) => ({ ...r })));
      all.eq = (col, val) => all.then(({ data, error }) => ({ data: data && data.filter((r) => r[col] === val), error }));
      return all;
    },
    insert: (rows) => run("insert", table, () => { db[table].push(...rows); }),
    upsert: (rows, { onConflict }) => run("upsert", table, () => [].concat(rows).forEach((row) => {
      const old = db[table].find((r) => r[onConflict] === row[onConflict]);
      if (old) Object.assign(old, row); else db[table].push({ ...row });
    })),
  });
  return db;
}

const pickRows = [
  { season_year: 2027, member_id: "a", category: "NFL", pick: "Bears" },
  { season_year: 2027, member_id: "b", category: "NFL", pick: "Packers" },
];
const args = {
  year: 2027, pickRows, draftBoard: {}, draftedAt: new Date(2027, 2, 14, 18),
  memberRows: [{ id: "a", name: "A" }, { id: "b", name: "B" }],
};
const setup = (extra) => fakeDb({ seasons: [{ year: 2026, status: "active", locks: {} }], ...extra });
const statuses = (db) => Object.fromEntries(db.seasons.map((s) => [s.year, s.status]));
const FINISHED = { 2026: "archived", 2027: "active" };

describe("saveFinalizedDraft", () => {
  it("archives the old season and starts the new one on draft day", async () => {
    const db = setup();
    await saveFinalizedDraft(db, args);
    expect(statuses(db)).toEqual(FINISHED);
    expect(db.picks).toHaveLength(2);
    expect(db.seasons[1]).toMatchObject({ fy_start: "2027-03-14", fy_end: "2028-03-31" });
  });

  it.each([
    ["select picks", 1], ["select seasons", 1], ["upsert members", 1],
    ["upsert seasons", 1], ["insert picks", 1], ["upsert seasons", 2],
  ])("keeps the old season active when %s (call %i) fails, and a retry finishes", async (fail, failOnCall) => {
    const db = setup({ fail, failOnCall });
    await expect(saveFinalizedDraft(db, args)).rejects.toThrow("Failed to fetch");
    expect(db.seasons.filter((s) => s.status === "active").map((s) => s.year)).toEqual([2026]);
    await saveFinalizedDraft(db, args);
    expect(statuses(db)).toEqual(FINISHED);
    expect(db.picks).toHaveLength(2);
  });

  it.each([["insert picks", 1], ["upsert seasons", 2]])(
    "can be retried when %s (call %i) worked but the reply was lost", async (lost, failOnCall) => {
      const db = setup({ lost, failOnCall });
      await expect(saveFinalizedDraft(db, args)).rejects.toThrow("Failed to fetch");
      await saveFinalizedDraft(db, args);
      expect(statuses(db)).toEqual(FINISHED);
      expect(db.picks).toHaveLength(2);
    });

  it("refuses a year that already has different picks, changing nothing", async () => {
    const db = setup({ picks: [{ ...pickRows[0], pick: "Lions" }] });
    await expect(saveFinalizedDraft(db, args)).rejects.toThrow("already has 1 picks");
    expect(statuses(db)).toEqual({ 2026: "active" });
  });

  it("keeps locks and dates already on the new season's row", async () => {
    const db = setup();
    db.seasons.push({ year: 2027, status: "archived", locks: { x: true }, fy_start: "2027-03-01", fy_end: "2028-03-05" });
    expect(await saveFinalizedDraft(db, args)).toEqual({ locks: { x: true } });
    expect(db.seasons[1]).toMatchObject({ status: "active", locks: { x: true }, fy_start: "2027-03-01", fy_end: "2028-03-05" });
  });
});
