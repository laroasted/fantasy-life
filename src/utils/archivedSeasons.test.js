import {
  mergeArchivedYears,
  buildAvailableSeasons,
  resolveViewingSeason,
  archivedYearToFetch,
} from "./archivedSeasons";

const active = { year: 2026, name: "2026" };
const s2025 = { year: 2025, name: "2025" };

describe("mergeArchivedYears", () => {
  test("dedupes, drops junk, sorts newest first", () => {
    expect(mergeArchivedYears([2024, 2025], [2025, "2023", null, "x"])).toEqual([2025, 2024, 2023]);
  });
  test("handles missing lists", () => {
    expect(mergeArchivedYears(undefined, null)).toEqual([]);
  });
});

describe("buildAvailableSeasons", () => {
  test("active plus archived years, newest first", () => {
    expect(buildAvailableSeasons(2026, [2024, 2025])).toEqual([
      { year: 2026, isActive: true },
      { year: 2025, isActive: false },
      { year: 2024, isActive: false },
    ]);
  });
  test("never lists the active year twice", () => {
    expect(buildAvailableSeasons(2026, [2026, 2025]).map((s) => s.year)).toEqual([2026, 2025]);
  });
  test("empty with no active season", () => {
    expect(buildAvailableSeasons(null, [2025])).toEqual([]);
  });
});

describe("resolveViewingSeason", () => {
  test("active year (or none selected yet) shows the active season", () => {
    expect(resolveViewingSeason({ activeSeason: active, selectedYear: 2026, cache: {} })).toEqual({ status: "ready", season: active });
    expect(resolveViewingSeason({ activeSeason: active, selectedYear: null, cache: {} })).toEqual({ status: "ready", season: active });
  });
  test("archived year not loaded yet is loading, never the active season", () => {
    expect(resolveViewingSeason({ activeSeason: active, selectedYear: 2025, cache: {} })).toEqual({ status: "loading" });
    expect(resolveViewingSeason({ activeSeason: active, selectedYear: 2025, cache: { 2025: { status: "loading" } } })).toEqual({ status: "loading" });
  });
  test("cached archived year is ready", () => {
    expect(resolveViewingSeason({ activeSeason: active, selectedYear: 2025, cache: { 2025: { status: "ready", season: s2025 } } }))
      .toEqual({ status: "ready", season: s2025 });
  });
  test("failed archived year is an error", () => {
    expect(resolveViewingSeason({ activeSeason: active, selectedYear: 2025, cache: { 2025: { status: "error" } } })).toEqual({ status: "error" });
  });
  test("no active season yet", () => {
    expect(resolveViewingSeason({ activeSeason: null, selectedYear: 2025, cache: {} })).toEqual({ status: "ready", season: null });
  });
});

describe("archivedYearToFetch", () => {
  const base = { activeSeason: active, selectedYear: 2025, archivedLoaded: true, archivedYears: [2025, 2024], cache: {}, needsFullSeason: true };
  test("fetches a selected, valid, uncached archived year", () => {
    expect(archivedYearToFetch(base)).toBe(2025);
  });
  test("waits for the year list (deep link before it loads)", () => {
    expect(archivedYearToFetch({ ...base, archivedLoaded: false })).toBeNull();
  });
  test("never fetches an invalid year", () => {
    expect(archivedYearToFetch({ ...base, selectedYear: 1999 })).toBeNull();
  });
  test("never fetches the active year", () => {
    expect(archivedYearToFetch({ ...base, selectedYear: 2026 })).toBeNull();
  });
  test("only when the current view needs full data", () => {
    expect(archivedYearToFetch({ ...base, needsFullSeason: false })).toBeNull();
  });
  test("fetches once: loading, ready and error entries all suppress a refetch", () => {
    ["loading", "error"].forEach((status) => {
      expect(archivedYearToFetch({ ...base, cache: { 2025: { status } } })).toBeNull();
    });
    expect(archivedYearToFetch({ ...base, cache: { 2025: { status: "ready", season: s2025 } } })).toBeNull();
  });
});
