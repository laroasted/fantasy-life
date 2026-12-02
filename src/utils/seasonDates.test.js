import { newSeasonWindow, localDateString } from "./seasonDates";

test("a new season starts on draft day and ends March 31 next year", () => {
  expect(newSeasonWindow(2027, new Date(2027, 2, 14, 15, 0), null)).toEqual({ fy_start: "2027-03-14", fy_end: "2028-03-31" });
});

test("uses the drafter's local date, not UTC (evening draft on Oscar night)", () => {
  const evening = new Date(2027, 2, 14, 23, 30); // 11:30pm local
  expect(localDateString(evening)).toBe("2027-03-14");
});

test("keeps dates already on the season row", () => {
  expect(newSeasonWindow(2026, new Date(2026, 2, 15), { fy_start: "2026-02-13", fy_end: "2027-03-31" }))
    .toEqual({ fy_start: "2026-02-13", fy_end: "2027-03-31" });
});

test("fills only what's missing on an existing row", () => {
  expect(newSeasonWindow(2027, new Date(2027, 2, 14), { fy_start: null, fy_end: "2028-03-20" }))
    .toEqual({ fy_start: "2027-03-14", fy_end: "2028-03-20" });
});
