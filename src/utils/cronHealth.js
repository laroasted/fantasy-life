// Settings → Health: which crons exist, when they're expected to run, and
// whether each one's last successful run is recent enough. Pure functions,
// no Supabase import, so they're testable on their own; the fetch lives in
// storage.js's fetchCronHealth().
//
// Schedules mirror vercel.json's "schedules" block (UTC; a schedule with
// `tz` gives the summer UTC hour, see weekly-digest). If a cron's schedule changes there,
// change it here too. `daysOfWeek` uses
// Date#getUTCDay() numbering (0 = Sunday).
export var CRON_JOBS = [
 { job: "update-sports", label: "Pro sports", cadence: "Daily", schedule: { hour: 6, minute: 0 } },
 { job: "update-college", label: "College", cadence: "Daily", schedule: { hour: 5, minute: 0 } },
 { job: "update-events", label: "Tennis / Golf / F1", cadence: "Daily", schedule: { hour: 10, minute: 0 } },
 { job: "update-stocks", label: "Stocks", cadence: "Weekdays", schedule: { hour: 2, minute: 0, daysOfWeek: [1, 2, 3, 4, 5] } },
 { job: "update-billboard", label: "Musician (Billboard)", cadence: "Weekly (Fri)", schedule: { hour: 3, minute: 0, daysOfWeek: [5] } },
 { job: "update-entertainment", label: "Actor / Actress", cadence: "Weekly (Mon)", schedule: { hour: 3, minute: 0, daysOfWeek: [1] } },
 { job: "update-country", label: "Country", cadence: "Monthly (1st)", schedule: { hour: 7, minute: 0, dayOfMonth: 1 } },
 { job: "snapshot-scores", label: "Trends snapshot", cadence: "Daily", schedule: { hour: 8, minute: 0 } },
 { job: "update-projections", label: "Projections", cadence: "Daily", schedule: { hour: 9, minute: 0 } },
 // Not under api/cron/: api/push.js?action=weekly-digest. Its vercel.json
 // schedule is 07:43 America/New_York (`tz`): the 11:00 UTC hour in summer,
 // 12:00 in winter. `hour` is the summer UTC hour (the start of the hour,
 // since Hobby can fire anywhere in it); previousExpectedSlot() moves the
 // slot an hour later on days the zone is on standard time.
 { job: "weekly-digest", label: "Monday digest", cadence: "Weekly (Mon)", schedule: { hour: 11, minute: 0, daysOfWeek: [1], tz: "America/New_York" } },
 // api/push.js?action=game-day, daily at 11:00 America/New_York: the 15:00
 // UTC hour in summer, 16:00 in winter (same handling as the digest).
 { job: "game-day", label: "Game-day pushes", cadence: "Daily", schedule: { hour: 15, minute: 0, tz: "America/New_York" } },
 // Also not under api/cron/: api/push.js?action=calendar-sync.
 { job: "calendar-sync", label: "Calendar", cadence: "Daily", schedule: { hour: 4, minute: 0 } },
];

// Vercel Hobby fires a cron anywhere inside its scheduled hour, and a job
// can take a couple of minutes, so a slot only counts as "should have run
// by now" two hours after its nominal start.
export var STALE_GRACE_MS = 2 * 60 * 60 * 1000;
var DAY_MS = 24 * 60 * 60 * 1000;

function slotMatchesDay(schedule, date) {
 if (schedule.dayOfMonth != null && date.getUTCDate() !== schedule.dayOfMonth) return false;
 if (schedule.daysOfWeek && schedule.daysOfWeek.indexOf(date.getUTCDay()) === -1) return false;
 return true;
}

// Minutes `timeZone` is ahead of UTC at instant `ms` (New York: -240 in
// summer, -300 in winter).
function tzOffsetMinutes(ms, timeZone) {
 var parts = new Intl.DateTimeFormat("en-US", {
  timeZone: timeZone, hourCycle: "h23",
  year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric",
 }).formatToParts(new Date(ms));
 var p = {};
 parts.forEach(function (x) { p[x.type] = Number(x.value); });
 var asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute);
 return Math.round((asUtc - Math.floor(ms / 60000) * 60000) / 60000);
}

// A `tz` schedule's hour is the summer UTC hour. On a day the zone is
// behind its summer offset (standard time), the run lands that much later
// in UTC, so the slot moves with it.
function slotFor(schedule, day) {
 var slot = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), schedule.hour, schedule.minute || 0);
 if (!schedule.tz) return slot;
 var summer = tzOffsetMinutes(Date.UTC(day.getUTCFullYear(), 6, 1, 12), schedule.tz);
 return slot + (summer - tzOffsetMinutes(slot, schedule.tz)) * 60000;
}

// Start of the most recent scheduled slot that should have finished by
// `now` (i.e. slot start + grace <= now), or null if none in ~6 weeks.
export function previousExpectedSlot(schedule, now, graceMs) {
 var nowMs = now instanceof Date ? now.getTime() : now;
 var grace = graceMs == null ? STALE_GRACE_MS : graceMs;
 for (var d = 0; d <= 45; d++) {
  var day = new Date(nowMs - d * DAY_MS);
  var slot = slotFor(schedule, day);
  if (!slotMatchesDay(schedule, new Date(slot))) continue;
  if (slot + grace <= nowMs) return new Date(slot);
 }
 return null;
}

// "ok" — last success is at or after the most recent expected slot.
// "stale" — a scheduled run should have succeeded since, and didn't.
// "never" — no successful run logged at all (new table, or always failing).
export function jobStaleness(schedule, lastOkAt, now, graceMs) {
 if (!lastOkAt) return "never";
 var slot = previousExpectedSlot(schedule, now, graceMs);
 if (!slot) return "ok";
 return new Date(lastOkAt).getTime() >= slot.getTime() ? "ok" : "stale";
}

// Owner name for an unmatched pick. Some crons (update-sports) only
// report the pick text, not the member, so fall back to finding the pick
// in that category's current scoreboard rows.
export function unmatchedOwner(item, members, categories) {
 if (item.member_id) {
  var m = (members || []).find(function (x) { return x.id === item.member_id; });
  return m ? m.name : item.member_id;
 }
 var target = String(item.pick || "").trim().toLowerCase();
 var row = ((categories || {})[item.category] || []).find(function (r) {
  return String(r.pick || "").trim().toLowerCase() === target;
 });
 return row ? row.owner : null;
}

// Categories where a run reported that no pick matched at all
// (summary.none_matched, written by api/_lib/cronRuns.js). Every pick
// failing at once points at the data source, not at spelling.
export function noneMatchedCategories(run) {
 var list = run && run.ok && run.summary && Array.isArray(run.summary.none_matched) ? run.summary.none_matched : [];
 return list.map(String);
}

// Unmatched picks worth checking for spelling: everything the latest
// successful run reported, minus categories where nothing matched (those
// are shown as a source problem on the job's row instead).
export function spellingUnmatched(lastOk) {
 var items = lastOk && Array.isArray(lastOk.unmatched) ? lastOk.unmatched : [];
 var outage = noneMatchedCategories(lastOk).map(function (c) { return c.toLowerCase(); });
 return items.filter(function (u) { return outage.indexOf(String(u.category || "").toLowerCase()) === -1; });
}
