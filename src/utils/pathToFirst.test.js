import { buildPathToFirst, nflConference, resultDate } from "./pathToFirst";

const proj = (base, bonus, note = null, swing = 0) => ({
  projectedBase: base, projectedBonusEv: bonus, projectedTotal: base + bonus, p10: base + bonus - swing, p90: base + bonus + swing, note,
});
const entry = (owner, pick, base, bonus = 0) => ({ owner, pick, base, bonus, total: base + bonus });
const NAMES = { a: "Ann", b: "Bob", c: "Cy" };

// { NFL: { a: [pick, base, banked, projectedBonus, note, swing] } }
function season(cats, { detail = {}, ...over } = {}) {
  const ids = Object.keys(NAMES).filter((id) => Object.values(cats).some((c) => c[id]));
  const s = { year: 2026, locks: {}, members: ids.map((id) => ({ id, name: NAMES[id] })), categories: {}, projections: {}, detailedData: detail, ...over };
  Object.entries(cats).forEach(([cat, rows]) => {
    s.categories[cat] = Object.entries(rows).map(([id, [pick, base, banked = 0]]) => entry(NAMES[id], pick, base, banked));
    s.projections[cat] = {};
    Object.entries(rows).forEach(([id, [, base, banked = 0, bonus = banked, note, swing]]) => { s.projections[cat][NAMES[id]] = proj(base, bonus, note, swing); });
  });
  return s;
}
const cfp = (rounds) => ({ NCAAF: Object.entries(rounds).map(([id, list]) => ({ owner: NAMES[id], rounds: list.map(([round, result]) => ({ round, result })) })) });
const texts = (path) => path.results.map((r) => `${r.pick}: ${r.text}`).sort();

test("null without projections, for an unknown member, or with nobody to pass", () => {
  const s = season({ Stock: { a: ["X", 2], b: ["Y", 1] } });
  expect(buildPathToFirst({ ...s, projections: {} }, "a")).toBeNull();
  expect(buildPathToFirst(s, "zz")).toBeNull();
  expect(buildPathToFirst(season({ Stock: { a: ["X", 2] } }), "a")).toBeNull();
});

test("asks for the earliest round that is enough, not the title", () => {
  // Ann 8 + bonus vs Bob 12: 5 (NFC title game) clears it, 3 doesn't.
  const p = buildPathToFirst(season({ NFL: { a: ["SEA Seahawks", 8, 0, 3] }, Stock: { b: ["X", 12] } }), "a");
  expect(p.place).toBe(1);
  expect(texts(p.paths[0])).toEqual(["SEA Seahawks: Reach the NFC title game"]);
});

test("asks for a rival to fall short when that's the simpler way", () => {
  const s = season({ Stock: { a: ["X", 16], b: ["Y", 10] }, NCAAF: { b: ["Notre Dame", 0, 2, 7] } }, { detail: cfp({ b: [["CFP First Round", "Bye"]] }) });
  const p = buildPathToFirst(s, "a");
  expect(texts(p.paths[0])).toEqual(["Notre Dame: Out before the title game"]);
  expect(p.paths[0].results[0]).toMatchObject({ kind: "miss", ownerName: "Bob" });
});

test("a same-conference rival can't also reach the Super Bowl", () => {
  // Ann needs 10; Bob's 49ers (projected champs) then stop at 5, unlisted.
  const p = buildPathToFirst(season({ NFL: { a: ["SEA Seahawks", 0, 0, 2], b: ["SF 49ers", 4, 0, 10] } }), "a");
  const path = [p.paths[0], ...p.paths].find((x) => x.results.every((r) => r.kind === "need"));
  expect(texts(path)).toEqual(["SEA Seahawks: Win the Super Bowl"]);
  expect(nflConference("SF 49ers")).toBe("NFC");
  expect(nflConference("BUF Bills")).toBe("AFC");
});

test("teams outside the CFP field are ignored even if projected a bonus", () => {
  const s = season({ NCAAF: { a: ["LSU", 1, 0, 2], b: ["Georgia", 5, 2, 10] } }, { detail: cfp({ a: [], b: [["CFP First Round", "Bye"]] }) });
  const p = buildPathToFirst(s, "a");
  expect(p.place).toBe(2);
  expect(p.paths[0].results).toEqual([]);
});

test("decided, locked and finished picks can't be asked for", () => {
  const cats = { NCAAF: { a: ["Texas", 1, 5, 7], b: ["Ohio", 9] } };
  const alive = cfp({ a: [["CFP First Round", "Won"], ["CFP Quarterfinal", "Won"]], b: [] });
  expect(buildPathToFirst(season(cats, { detail: alive }), "a").place).toBe(1);
  expect(buildPathToFirst(season(cats, { detail: alive, locks: { "NCAAF|Ann|bonus": true } }), "a").place).toBe(2);
  const lost = cfp({ a: [["CFP First Round", "Won"], ["CFP Quarterfinal", "Lost"]], b: [] });
  expect(buildPathToFirst(season(cats, { detail: lost }), "a").place).toBe(2);
});

test("a small gap can be closed with extra base points, within the simulated swing", () => {
  const p = buildPathToFirst(season({ NBA: { a: ["X", 5, 0, 0, null, 3], b: ["Y", 6] } }), "a");
  expect(texts(p.paths[0])).toEqual(["Base points: Beat projection by 2+"]);
  expect(buildPathToFirst(season({ NBA: { a: ["X", 5, 0, 0, null, 3], b: ["Y", 9] } }), "a").place).toBe(2);
});

test("a rival's still-live base points can fall short too, not just mine beat projection", () => {
  // Ann 10 (no swing of her own), Bob 12 with a real simulated downside
  // (an in-season NBA team, say) — within reach only via Bob's own slip.
  const p = buildPathToFirst(season({ NBA: { a: ["X", 10], b: ["Y", 12, 0, 0, null, 3] } }), "a");
  expect(p.place).toBe(1);
  expect(texts(p.paths[0])).toEqual(["Base points: Falls short of projection by 3+"]);
  expect(p.paths[0].results[0]).toMatchObject({ kind: "miss", ownerName: "Bob", category: "base" });
});

test("a rival's base downside has a real limit — too big a gap stays out of reach", () => {
  const p = buildPathToFirst(season({ NBA: { a: ["X", 10], b: ["Y", 20, 0, 0, null, 3] } }), "a");
  expect(p.place).toBe(2);
});

test("someone who needs nothing gets the rival who could still pass them", () => {
  const s = season({ Stock: { a: ["X", 14], b: ["Y", 10], c: ["Z", 1] }, Actor: { b: ["Star", 0, 0, 3] } });
  const p = buildPathToFirst(s, "a");
  expect(p.paths).toHaveLength(1);
  expect(p.paths[0].results).toEqual([]);
  expect(p.threat).toMatchObject({ name: "Bob" });
  expect(texts(p.threat)).toEqual(["Star: Win Best Actor"]);
  expect(buildPathToFirst({ ...s, paywalls: { b: { enabled: true } } }, "a").threat).toBeNull();
});

test("offers another way when one exists", () => {
  const s = season({ NFL: { a: ["SEA Seahawks", 0, 0, 2] }, Actor: { a: ["Star", 0, 0, 3] }, Stock: { b: ["Y", 9] } });
  const p = buildPathToFirst(s, "a");
  expect(p.paths.length).toBeGreaterThan(1);
  expect(texts(p.paths[0])).not.toEqual(texts(p.paths[1]));
});

test("two projected Grammys can be needed one at a time", () => {
  const note = "Projected to win Song of the Year, Projected to win Record of the Year";
  const one = buildPathToFirst(season({ Musician: { a: ["Olivia Dean", 0, 0, 14, note] }, Stock: { b: ["Y", 6] } }), "a");
  expect(texts(one.paths[0])).toEqual(["Olivia Dean: Win Song of the Year or Record of the Year"]);
  const both = buildPathToFirst(season({ Musician: { a: ["Olivia Dean", 0, 0, 14, note] }, Stock: { b: ["Y", 10] } }), "a");
  expect(texts(both.paths[0])).toEqual(["Olivia Dean: Win Song of the Year and Record of the Year"]);
});

test("resultDate finds the event that settles a result", () => {
  const events = [
    { category: "Tennis", title: "Australian Open", event_date: "2027-01-17" },
    { category: "Tennis", title: "Australian Open Final", event_date: "2027-01-31" },
    { category: "Film", title: "99th Academy Awards (Oscars)", event_date: "2027-03-14" },
  ];
  expect(resultDate({ category: "Tennis", when: /australian open final/i }, events)).toBe("2027-01-31");
  expect(resultDate({ category: "Actor", when: /academy awards/i }, events)).toBe("2027-03-14");
  expect(resultDate({ category: "base" }, events)).toBeNull();
});

test("reaching a round is dated by the game that decides it", () => {
  const p = buildPathToFirst(season({ NFL: { a: ["SEA Seahawks", 8, 0, 3] }, Stock: { b: ["X", 12] } }), "a");
  const events = [["NFL Divisional Round", "2027-01-23"], ["NFL Conference Championships", "2027-01-31"]]
    .map(([title, event_date]) => ({ category: "NFL", title, event_date }));
  expect(resultDate(p.paths[0].results[0], events)).toBe("2027-01-23");
});
