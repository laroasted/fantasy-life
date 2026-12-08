// Pure helpers for loading archived seasons on demand (see App.jsx's
// season picker). On mount the app fetches only the list of archived
// YEARS; a full archived season (season row, members, picks, detail
// tables) is fetched only when a view that needs it (Scoreboard, Trends)
// is showing that year, then kept in a per-page-load cache keyed by year.
//
// Cache entries: { status: "loading" } | { status: "ready", season } |
// { status: "error" }. A missing entry means "never requested."

// Merge year lists into one de-duplicated, newest-first list of numbers.
export function mergeArchivedYears(...lists) {
  const set = new Set();
  lists.forEach((list) => (list || []).forEach((y) => {
    const n = y == null || y === "" ? NaN : Number(y);
    if (Number.isInteger(n) && n > 0) set.add(n);
  }));
  return Array.from(set).sort((a, b) => b - a);
}

// The season picker's options: the active season plus every archived year.
// Never lists the active year twice (e.g. right after a finalize, before
// the archived list is refetched).
export function buildAvailableSeasons(activeYear, archivedYears) {
  if (activeYear == null) return [];
  const list = [{ year: activeYear, isActive: true }];
  mergeArchivedYears(archivedYears).forEach((year) => {
    if (year !== activeYear) list.push({ year, isActive: false });
  });
  return list.sort((a, b) => b.year - a.year);
}

// What the season-scoped views should render for the selected year.
// Returns { status: "ready", season } | { status: "loading" } |
// { status: "error" }. Never falls back to the active season for an
// archived year that isn't loaded yet: that was the "flash of the wrong
// season" a ?year= deep link would otherwise show.
export function resolveViewingSeason({ activeSeason, selectedYear, cache }) {
  if (!activeSeason) return { status: "ready", season: null };
  if (selectedYear == null || selectedYear === activeSeason.year) {
    return { status: "ready", season: activeSeason };
  }
  const entry = cache && cache[selectedYear];
  if (entry && entry.status === "ready") return { status: "ready", season: entry.season };
  if (entry && entry.status === "error") return { status: "error" };
  return { status: "loading" };
}

// The archived year that should be fetched right now, or null. Only once
// the year list has loaded (so an invalid ?year= never triggers a fetch),
// only for a year that is really archived, only when the current view
// needs full season data, and only if it was never requested (a failed
// year waits for an explicit retry, which clears its cache entry).
export function archivedYearToFetch({ activeSeason, selectedYear, archivedLoaded, archivedYears, cache, needsFullSeason }) {
  if (!needsFullSeason || !activeSeason || !archivedLoaded) return null;
  if (selectedYear == null || selectedYear === activeSeason.year) return null;
  if (!(archivedYears || []).includes(selectedYear)) return null;
  if (cache && cache[selectedYear]) return null;
  return selectedYear;
}
