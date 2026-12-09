import { parseFilmDate, isUpcomingFilm } from "./filmDates";

describe("parseFilmDate", () => {
  test("reads the cron's MM-DD-YY format", () => {
    const d = parseFilmDate("12-18-26");
    expect([d.getFullYear(), d.getMonth(), d.getDate()]).toEqual([2026, 11, 18]);
  });
  test("accepts ISO, slashes and four-digit years", () => {
    expect(parseFilmDate("2026-12-18").getDate()).toBe(18);
    expect(parseFilmDate("12/18/2026").getFullYear()).toBe(2026);
    expect(parseFilmDate("3-5-27").getMonth()).toBe(2);
  });
  test("rejects blanks, junk and impossible dates", () => {
    ["", null, undefined, "TBD", "2026", "13-01-26", "02-30-27", "18-12-26"].forEach((v) => {
      expect(parseFilmDate(v)).toBeNull();
    });
  });
});

describe("isUpcomingFilm", () => {
  const now = new Date(2026, 11, 9, 15, 30); // Dec 9 2026, mid-afternoon
  test("a release after today is upcoming", () => {
    expect(isUpcomingFilm({ date: "12-18-26" }, now)).toBe(true);
    expect(isUpcomingFilm({ date: "12-10-26" }, now)).toBe(true);
    expect(isUpcomingFilm({ date: "03-01-27" }, now)).toBe(true);
  });
  test("today and earlier are released", () => {
    expect(isUpcomingFilm({ date: "12-09-26" }, now)).toBe(false);
    expect(isUpcomingFilm({ date: "07-31-26" }, now)).toBe(false);
  });
  test("an unknown date is never upcoming", () => {
    expect(isUpcomingFilm({ date: "" }, now)).toBe(false);
    expect(isUpcomingFilm({}, now)).toBe(false);
    expect(isUpcomingFilm(null, now)).toBe(false);
  });
});

describe("film exclusion keys (seasons.locks)", () => {
  // eslint-disable-next-line global-require
  const { filmExclusionKey, isFilmExclusionKey, hasAnyLock } = require("./helpers");
  test("a deleted film's exclusion isn't shown as a lock on the scoreboard", () => {
    const key = filmExclusionKey("Actor", "Alice", "  Becoming Zendaya ");
    expect(key).toBe("Actor|Alice|exclude|becoming zendaya");
    expect(isFilmExclusionKey(key)).toBe(true);
    expect(isFilmExclusionKey("Actor|Alice|row0")).toBe(false);
    expect(hasAnyLock({ locks: { [key]: { by: "commissioner" } } }, "Actor", "Alice")).toBe(false);
    expect(hasAnyLock({ locks: { [key]: {}, "Actor|Alice|base": {} } }, "Actor", "Alice")).toBe(true);
  });
});
