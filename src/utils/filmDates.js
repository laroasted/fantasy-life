// Release dates on Actor/Actress film rows (film_entries.release_date).
// update-entertainment.js stores them as "MM-DD-YY" (its formatDate()); a
// row the commissioner added or edited in Settings can hold anything typed,
// so a few other common shapes are accepted too, and anything else is
// treated as unknown (never "upcoming").

// Returns a local-midnight Date, or null when the string isn't a real date.
export function parseFilmDate(str) {
  if (!str || typeof str !== "string") return null;
  var s = str.trim();
  var y, m, d, mm;
  if ((mm = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/))) {
    y = +mm[1]; m = +mm[2]; d = +mm[3];
  } else if ((mm = s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{2}|\d{4})$/))) {
    m = +mm[1]; d = +mm[2]; y = +mm[3];
    if (mm[3].length === 2) y += 2000;
  } else {
    return null;
  }
  var date = new Date(y, m - 1, d);
  // Rejects 02-30-27 and similar, which Date would roll into March.
  if (date.getFullYear() !== y || date.getMonth() !== m - 1 || date.getDate() !== d) return null;
  return date;
}

// True when the film's release date is after today (local date). A film
// released today counts as released.
export function isUpcomingFilm(film, now) {
  var release = parseFilmDate(film && film.date);
  if (!release) return false;
  var today = now ? new Date(now) : new Date();
  today = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  return release.getTime() > today.getTime();
}
