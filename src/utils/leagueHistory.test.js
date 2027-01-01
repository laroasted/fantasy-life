import { buildLeagueHistory } from "./leagueHistory";

const row = (season_year, member_id, category, total) => ({ season_year, member_id, category, pick: category + " pick", total });
const names = { a: "Ann", b: "Bob", c: "Cat" };

it("ranks seasons, counts titles and finds records", () => {
  const h = buildLeagueHistory([
    row(2024, "a", "NFL", 3), row(2024, "b", "NFL", "2.5"), row(2024, "a", "NBA", 1), row(2024, "b", "NBA", 2),
    row(2025, "a", "NFL", 3), row(2025, "b", "NFL", 9), row(2025, "c", "NFL", 3),
  ], names);
  expect(h.seasons.map((s) => [s.year, s.champions[0].name])).toEqual([[2025, "Bob"], [2024, "Bob"]]);
  expect(h.seasons[0].standings.map((m) => m.rank)).toEqual([1, 2, 2]);
  expect(h.allTime.map((m) => [m.name, m.titles.length, m.seasons, m.avgFinish])).toEqual([["Bob", 2, 2, 1], ["Ann", 0, 2, 2], ["Cat", 0, 1, 2]]);
  expect(h.records.highest).toMatchObject({ value: 9, holders: [{ name: "Bob", year: 2025 }] });
  expect(h.records.biggestMargin.value).toBe(6);
  expect(h.records.closest).toMatchObject({ value: 0.5, holders: [{ year: 2024 }] });
  expect(h.records.bestPick.holders[0]).toMatchObject({ pick: "NFL pick", value: 9 });
});

it("gives a tied season to both, and handles no seasons", () => {
  const h = buildLeagueHistory([row(2024, "a", "NFL", 2), row(2024, "b", "NFL", 2)], names);
  expect(h.seasons[0].champions.map((c) => c.name)).toEqual(["Ann", "Bob"]);
  expect(h.allTime.every((m) => m.titles.length === 1)).toBe(true);
  expect(h.records.mostWins.holders).toHaveLength(2);
  expect(buildLeagueHistory([], {})).toMatchObject({ seasons: [], allTime: [] });
});
