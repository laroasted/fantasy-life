import { shapeSeasonPayload } from "./seasonPayload";
import { season, members, picks, raw } from "./seasonPayload.fixture";

describe("shapeSeasonPayload", () => {
  const out = shapeSeasonPayload(raw);

  test("season-level fields", () => {
    expect(out.year).toBe(2026);
    expect(out.name).toBe("2026 Season");
    expect(out.draftDate).toBe("2026-02-13");
    expect(out.status).toBe("active");
    expect(out.locks).toEqual({ NFL: { base: true } });
    expect(out.paywalls).toEqual({ adam: { enabled: true, message: "pay up" } });
  });

  test("members are scoped to people with a pick this season", () => {
    expect(out.memberCount).toBe(2);
    expect(out.members).toEqual([
      { id: "adam", name: "Adam", full: "Adam A" },
      { id: "beth", name: "Beth", full: "Beth B" },
    ]);
  });

  test("categories summary for every category", () => {
    expect(Object.keys(out.categories).sort()).toEqual(
      ["Actor", "Country", "F1", "Golf", "Musician", "NFL", "Stock", "Tennis"]
    );
    expect(out.categories.NFL).toEqual([
      { owner: "Adam", pick: "Eagles", base: 10, bonus: 2, total: 12 },
      { owner: "Beth", pick: "Chiefs", base: 8, bonus: 0, total: 8 },
    ]);
  });

  test("sports with rounds", () => {
    expect(out.detailedData.NFL).toEqual([
      {
        owner: "Adam", pick: "Eagles", record: "12-5", winPct: 0.706,
        base: 10, bonus: 2, total: 12, bonusNote: "WC win",
        rounds: [
          { round: "Wild Card", opponent: "Rams", result: "W", series: "—", pts: 2, note: "" },
          { round: "Divisional", opponent: "", result: "—", series: "—", pts: 0, note: "" },
        ],
      },
      {
        owner: "Beth", pick: "Chiefs", record: "", winPct: 0,
        base: 8, bonus: 0, total: 8, bonusNote: "", rounds: [],
      },
    ]);
  });

  test("Actor films keep row order and sum totalScore", () => {
    expect(out.detailedData.Actor).toEqual([
      {
        owner: "Adam", pick: "Actor A",
        films: [
          { title: "Film One", date: "2026-05-01", bo: 100.5, rt: 90, score: 4, note: undefined },
          { title: "Film Two", date: "", bo: 0, rt: 0, score: 3, note: "locked" },
        ],
        totalScore: 7, base: 7, bonus: 1, total: 8, bonusNote: "Oscar nom",
      },
    ]);
  });

  test("Musician songs + grammys", () => {
    expect(out.detailedData.Musician).toEqual([
      {
        owner: "Beth", pick: "Singer B", billboard: 42, base: 9, bonus: 3, total: 12, bonusNote: "",
        songs: [
          { title: "Song One", weeks: 10, numOneWeeks: 2, note: undefined },
          { title: "Song Two", weeks: 4, numOneWeeks: 0, note: "manual" },
        ],
        grammys: [{ category: "Record of the Year", result: "Won", entry: "", pts: 3, note: "" }],
      },
    ]);
  });

  test("Tennis / Golf / F1 majors", () => {
    expect(out.detailedData.Tennis).toEqual([
      {
        owner: "Adam", pick: "Player A", ranking: 3, base: 11, bonus: 4, total: 15, bonusNote: "",
        majors: [
          { event: "French Open", result: "Champion", opponent: "X", score: "6-4 6-4", pts: 4, note: "" },
          { event: "Wimbledon", result: "—", opponent: "—", score: "—", pts: 0, note: "" },
        ],
      },
    ]);
    expect(out.detailedData.Golf).toEqual([
      { owner: "Beth", pick: "Golfer B", ranking: 1, base: 12, bonus: 0, total: 12, bonusNote: "", majors: [] },
    ]);
    expect(out.detailedData.F1[0].majors).toEqual([
      { event: "US GP", result: "3rd", opponent: "—", score: "—", pts: 1, note: "" },
    ]);
  });

  test("Country olympics, including null GDP and no olympics row", () => {
    expect(out.detailedData.Country).toEqual([
      {
        owner: "Adam", pick: "Norway", gdp: 1.8, base: 6, bonus: 5, total: 11, bonusNote: "",
        olympics: { rank: 1, gold: 16, silver: 8, bronze: 13, total: 37, pts: 5, note: "" },
      },
      {
        owner: "Beth", pick: "Narnia", gdp: null, base: 1, bonus: 0, total: 1, bonusNote: "",
        olympics: { rank: null, gold: 0, silver: 0, bronze: 0, total: 0, pts: 0, note: "" },
      },
    ]);
  });

  test("Stock, with and without a prices row", () => {
    expect(out.detailedData.Stock).toEqual([
      { owner: "Adam", pick: "ACME", openPrice: 100, closePrice: 112.5, pctChange: 12.5, base: 10, total: 10, note: "" },
      { owner: "Beth", pick: "NOPE", openPrice: 0, closePrice: 0, pctChange: 0, base: 0, total: 0, note: "" },
    ]);
  });

  test("Stock from 2027 shows the full return, dividends included", () => {
    const stock = (year) => shapeSeasonPayload({
      season: { ...season, year }, members,
      picks: [{ id: 1, member_id: "adam", category: "Stock", pick: "DIV", metric: 21, base: 1, total: 1 }],
      stockPrices: [{ pick_id: 1, open_price: 100, close_price: 110, pct_change: 10 }],
    }).detailedData.Stock[0];
    expect(stock(2026)).toMatchObject({ pctChange: 10 });
    expect(stock(2026)).not.toHaveProperty("dividendFactor");
    expect(stock(2027).pctChange).toBe(21);
    expect(stock(2027).dividendFactor).toBeCloseTo(1.1);
  });

  test("missing detail arrays and empty locks/paywalls default cleanly", () => {
    const o = shapeSeasonPayload({
      season: { ...season, locks: null, paywalls: null },
      members,
      picks: [picks[0]],
    });
    expect(o.locks).toEqual({});
    expect(o.paywalls).toEqual({});
    expect(o.detailedData.NFL[0].rounds).toEqual([]);
  });

  test("unknown member_id falls back to the id in categories", () => {
    const o = shapeSeasonPayload({
      season,
      members,
      picks: [{ ...picks[0], member_id: "ghost" }],
    });
    expect(o.categories.NFL[0].owner).toBe("ghost");
    expect(o.memberCount).toBe(0);
  });
});
