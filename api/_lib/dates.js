// "YYYY-MM-DD" date helpers shared by the Calendar, digest and game-day jobs.

const LEAGUE_TIME_ZONE = 'America/New_York';

/** "YYYY-MM-DD" for `date` as seen in `timeZone`. */
function localDateString(date, timeZone = LEAGUE_TIME_ZONE) {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

/** Adds whole days to a "YYYY-MM-DD" string. */
function addDays(dateStr, days) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** 1 → "1st", 12 → "12th", 23 → "23rd". */
function ordinal(n) {
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
  return n + ({ 1: 'st', 2: 'nd', 3: 'rd' }[n % 10] || 'th');
}

module.exports = { LEAGUE_TIME_ZONE, localDateString, addDays, ordinal };
