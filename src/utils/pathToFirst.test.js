import { buildPathToFirst, classifyChase, nextBonusEvents } from "./pathToFirst";

const proj = (base, bonus, p10, p90, note = null) => ({
  projectedBase: base, projectedBonusEv: bonus, projectedTotal: base + bonus, p10, p90, note,
});
const entry = (owner, pick, base, bonus) => ({ owner, pick, base, bonus, total: base + bonus });

function season(over = {}) {
  return {
    year: 2026, locks: {},
    members: [{ id: "a", name: "Ann" }, { id: "b", name: "Bob" }, { id: "c", name: "Cy" }],
    categories: {
      NFL: [entry("Ann", "BUF", 12, 0), entry("Bob", "SEA", 8, 0), entry("Cy", "PHI", 1, 0)],
      NCAAF: [entry("Ann", "Notre Dame", 11, 2), entry("Bob", "Georgia", 12, 2), entry("Cy", "LSU", 1, 0)],
      Tennis: [entry("Ann", "Alcaraz", 10, 0), entry("Bob", "Zverev", 12, 13), entry("Cy", "Rune", 1, 0)],
    },
    detailedData: {
      NCAAF: [
        { owner: "Ann", rounds: [{ round: "CFP First Round", result: "Bye" }] },
        { owner: "Bob", rounds: [{ round: "CFP First Round", result: "Bye" }] },
        { owner: "Cy", rounds: [] },
      ],
      Tennis: ["Ann", "Bob", "Cy"].map((owner) => ({ owner, majors: [{ event: "Australian Open", result: "Not yet played" }] })),
    },
    projections: {
      NFL: { Ann: proj(12, 7, 18, 19), Bob: proj(8, 3, 10, 12), Cy: proj(1, 0, 1, 1) },
      NCAAF: { Ann: proj(11, 7, 18, 18), Bob: proj(12, 10, 22, 22), Cy: proj(1, 2, 3, 3) },
      Tennis: { Ann: proj(10, 5, 15, 15), Bob: proj(12, 13, 25, 25), Cy: proj(1, 0, 1, 1) },
    },
    ...over,
  };
}
const chance = (path, who, cat) => path[who].chances.find((c) => c.category === cat);

describe("buildPathToFirst", () => {
  test("null without projections or for an unknown member", () => {
    expect(buildPathToFirst(season({ projections: {} }), "a")).toBeNull();
    expect(buildPathToFirst(season(), "zz")).toBeNull();
  });

  test("compares a chaser with the projected leader", () => {
    const p = buildPathToFirst(season(), "a"); // Ann 52, Bob 58
    expect(p.isLeader).toBe(false);
    expect(p.target.name).toBe("Bob");
    expect(p.projectedGap).toBe(6);
    expect(p.currentGap).toBe(12);
    expect(p.projectedRank).toBe(2);
  });

  test("the projected leader is compared with the runner-up and gets threats", () => {
    const p = buildPathToFirst(season(), "b");
    expect(p.isLeader).toBe(true);
    expect(p.target.name).toBe("Ann");
    expect(p.chase).toBeNull();
    expect(p.threats.map((t) => t.name)).toEqual(["Ann"]);
  });

  test("splits a bonus into projected, extra and at-risk points", () => {
    const p = buildPathToFirst(season(), "a");
    expect(chance(p, "me", "NFL")).toMatchObject({ projectedAdd: 7, extra: 3, atRisk: 7 });
    // First-round bye: at least a quarterfinal loss (3) is certain.
    expect(chance(p, "me", "NCAAF")).toMatchObject({ projectedAdd: 5, extra: 3, atRisk: 4 });
    // Majors stack: Bob has 13 banked and nothing projected, but can win.
    expect(chance(p, "target", "Tennis")).toMatchObject({ projectedAdd: 0, extra: 5, atRisk: 0 });
  });

  test("a team outside the CFP field has no CFP chance even if projected one", () => {
    const p = buildPathToFirst(season(), "c");
    expect(chance(p, "me", "NCAAF")).toBeUndefined();
    expect(chance(p, "me", "NFL")).toBeUndefined(); // no projected playoff berth
  });

  test("decided results and locked bonuses are not chances", () => {
    const s = season();
    s.detailedData.NCAAF[0].rounds.push({ round: "CFP Quarterfinal", result: "Lost" });
    s.detailedData.Tennis[0].majors[0].result = "Before SF";
    s.locks = { "NFL|Ann|bonus": true };
    expect(buildPathToFirst(s, "a").me.chances).toEqual([]);
  });

  test("a won final leaves nothing to play for", () => {
    const s = season();
    s.detailedData.NCAAF[1].rounds.push({ round: "National Championship", result: "Won" });
    expect(chance(buildPathToFirst(s, "b"), "me", "NCAAF")).toBeUndefined();
  });

  test("a pick with no projection row counts at its current score", () => {
    const s = season();
    delete s.projections.NFL.Ann;
    expect(buildPathToFirst(s, "a").me.projected).toBe(45);
  });
});

test("classifyChase covers each level", () => {
  const leader = { projected: 100, swingDown: 3, atRisk: 10 };
  const at = (projected) => classifyChase({ projected, extra: 7, swingUp: 4 }, leader);
  expect(at(95)).toBe("close");       // gap 5 <= sqrt(16 + 9)
  expect(at(89)).toBe("own_upside");  // 11 <= 7 + 4
  expect(at(76)).toBe("needs_help");  // 24 <= 11 + 13
  expect(at(75)).toBe("long_shot");
});

test("nextBonusEvents picks the next bonus event and maps Film to both film categories", () => {
  const rows = [
    { category: "NFL", event_date: "2027-01-16", title: "Wild Card", is_bonus_eligible: true },
    { category: "NFL", event_date: "2027-01-10", title: "Season ends", is_bonus_eligible: false },
    { category: "Film", event_date: "2027-01-21", title: "Nominations", is_bonus_eligible: true },
    { category: "Tennis", event_date: "2026-09-01", title: "US Open", is_bonus_eligible: true },
  ];
  const out = nextBonusEvents(rows, "2026-12-28");
  expect(out.NFL.title).toBe("Wild Card");
  expect(out.Actor).toEqual(out.Actress);
  expect(out.Tennis).toBeUndefined();
});
