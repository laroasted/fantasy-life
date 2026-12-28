// Fantasy-year window for a newly drafted season (seasons.fy_start / fy_end).
//
// League rule (commissioner, 2026-12): a season starts on draft day and ends
// on the next year's Oscar night. The crons replace fy_end with the live
// Oscar date from Wikipedia (api/_lib/fantasyYear.js), so the stored fy_end
// is only a fallback; March 31 of the next year matches what was entered by
// hand for 2026 and always falls after the ceremony.
//
// Before this, finalizing a draft left both columns empty, which stops the
// Billboard and Entertainment crons ("Active season missing fy_start or
// fy_end") and sends Tennis/Golf majors back to calendar-year counting.
//
// `existing` is the season row already in the database for this year, if
// any: dates already set there (2026's fy_start of Feb 13 was deliberate)
// are kept, never overwritten.

// YYYY-MM-DD in the drafting browser's own time zone. A draft held on the
// evening of Oscar night in the US is already the next day in UTC, so
// toISOString() would start the season a day late.
export function localDateString(d) {
  const pad = (n) => String(n).padStart(2, "0");
  return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
}

// A calendar_events row whose date is still the job's estimate
// (api/_lib/calendarTemplate.js). A date changed by hand counts as confirmed.
// api/_lib/weeklyDigest.js applies the same rule.
export function isDateTbd(row) {
  return !!row.is_date_tbd && row.event_date === row.auto_date;
}

export function newSeasonWindow(yearNum, draftedAt, existing) {
  return {
    fy_start: (existing && existing.fy_start) || localDateString(draftedAt),
    fy_end: (existing && existing.fy_end) || (Number(yearNum) + 1) + "-03-31",
  };
}
