import { CRON_JOBS, previousExpectedSlot, jobStaleness, unmatchedOwner, noneMatchedCategories, spellingUnmatched } from "./cronHealth";

const vercel = require("../../vercel.json");

const utc = (y, mo, d, h = 0, mi = 0) => new Date(Date.UTC(y, mo - 1, d, h, mi));
const schedule = (job) => CRON_JOBS.find((j) => j.job === job).schedule;

test("CRON_JOBS matches vercel.json's schedules", () => {
  const toCron = (s) =>
    [s.minute, s.hour, s.dayOfMonth != null ? s.dayOfMonth : "*", "*", s.daysOfWeek ? (s.daysOfWeek.length === 5 ? "1-5" : s.daysOfWeek.join(",")) : "*"].join(" ");
  // Every schedule wrapped by withRunLog(): the api/cron/* data jobs, plus
  // the Monday digest and the daily game-day push (api/push.js).
  const loggedSchedules = Object.keys(vercel.schedules).filter((k) =>
    vercel.schedules[k].path.startsWith("/api/cron/") ||
    ["/api/push?action=weekly-digest", "/api/push?action=game-day"].includes(vercel.schedules[k].path));
  expect(CRON_JOBS.map((j) => j.job).sort()).toEqual(loggedSchedules.sort());
  CRON_JOBS.forEach((j) => {
    const v = vercel.schedules[j.job];
    const tz = j.schedule.tz;
    expect(tz || null).toBe(v.timezone || null);
    if (!tz) return expect(toCron(j.schedule)).toBe(v.schedule);
    // America/New_York: the UTC slot is the start of the summer (EDT,
    // UTC-4) hour, so compare hour and days, not the minute.
    expect(tz).toBe("America/New_York");
    const [, hour, dom, mon, dow] = v.schedule.split(" ");
    expect(j.schedule.minute).toBe(0);
    expect(toCron({ ...j.schedule, hour: j.schedule.hour - 4 }).split(" ").slice(1).join(" ")).toBe([hour, dom, mon, dow].join(" "));
  });
});

test("game-day: a winter run (an hour later in UTC) counts as on time", () => {
  const s = schedule("game-day");
  // Mon Jan 4 2027, 11:00 EST = 16:00 UTC; checked that evening.
  expect(jobStaleness(s, utc(2027, 1, 4, 16, 5), utc(2027, 1, 4, 23))).toBe("ok");
  // Mon Jun 7 2027, 11:00 EDT = 15:00 UTC.
  expect(jobStaleness(s, utc(2027, 6, 7, 15, 5), utc(2027, 6, 7, 23))).toBe("ok");
  // Last success two days back: stale once today's slot plus grace passes.
  expect(jobStaleness(s, utc(2027, 1, 2, 16, 5), utc(2027, 1, 4, 18, 30))).toBe("stale");
  // Winter: yesterday's run still counts at 17:30 UTC (today's 16:00 slot
  // plus grace hasn't passed), so a run late in the 16:00 hour isn't flagged.
  expect(jobStaleness(s, utc(2027, 1, 3, 16, 55), utc(2027, 1, 4, 17, 30))).toBe("ok");
  expect(jobStaleness(s, utc(2027, 1, 3, 16, 55), utc(2027, 1, 4, 18, 5))).toBe("stale");
  // Summer keeps the 15:00 slot: stale from 17:00 UTC.
  expect(jobStaleness(s, utc(2027, 6, 6, 15, 5), utc(2027, 6, 7, 17, 5))).toBe("stale");
});

test("weekly-digest: a winter run (an hour later in UTC) counts as on time", () => {
  const s = schedule("weekly-digest");
  // Mon Jan 4 2027, 07:43 EST = 12:43 UTC; checked Tuesday.
  expect(jobStaleness(s, utc(2027, 1, 4, 12, 45), utc(2027, 1, 5, 9))).toBe("ok");
  // Mon Jun 7 2027, 07:43 EDT = 11:43 UTC, or as early as 11:05 (Hobby fires anywhere in the hour).
  expect(jobStaleness(s, utc(2027, 6, 7, 11, 45), utc(2027, 6, 8, 9))).toBe("ok");
  expect(jobStaleness(s, utc(2027, 6, 7, 11, 5), utc(2027, 6, 8, 9))).toBe("ok");
  // Last success the week before: stale once Monday's slot plus grace passes.
  // Winter slot is 12:00 UTC, so not stale until 14:00 UTC.
  expect(jobStaleness(s, utc(2026, 12, 28, 12, 45), utc(2027, 1, 4, 14, 30))).toBe("stale");
  expect(jobStaleness(s, utc(2026, 12, 28, 12, 45), utc(2027, 1, 4, 13, 30))).toBe("ok");
});

describe("previousExpectedSlot", () => {
  test("daily: today's slot only once its grace has passed", () => {
    // update-sports: 06:00 UTC daily, 2h grace.
    expect(previousExpectedSlot(schedule("update-sports"), utc(2026, 12, 8, 7, 59))).toEqual(utc(2026, 12, 7, 6));
    expect(previousExpectedSlot(schedule("update-sports"), utc(2026, 12, 8, 8, 0))).toEqual(utc(2026, 12, 8, 6));
  });
  test("weekdays: Monday morning looks back to Friday", () => {
    // 2026-12-07 is a Monday; update-stocks runs 02:00 UTC Mon–Fri.
    expect(previousExpectedSlot(schedule("update-stocks"), utc(2026, 12, 7, 1))).toEqual(utc(2026, 12, 4, 2));
    expect(previousExpectedSlot(schedule("update-stocks"), utc(2026, 12, 6, 12))).toEqual(utc(2026, 12, 4, 2));
  });
  test("weekly Friday and Monday", () => {
    expect(previousExpectedSlot(schedule("update-billboard"), utc(2026, 12, 10, 12))).toEqual(utc(2026, 12, 4, 3));
    expect(previousExpectedSlot(schedule("update-entertainment"), utc(2026, 12, 10, 12))).toEqual(utc(2026, 12, 7, 3));
  });
  test("monthly on the 1st", () => {
    expect(previousExpectedSlot(schedule("update-country"), utc(2026, 12, 20))).toEqual(utc(2026, 12, 1, 7));
    expect(previousExpectedSlot(schedule("update-country"), utc(2026, 12, 1, 8))).toEqual(utc(2026, 11, 1, 7));
  });
});

describe("jobStaleness", () => {
  const now = utc(2026, 12, 10, 12);
  test("ok when last success is at/after the last expected slot", () => {
    expect(jobStaleness(schedule("update-sports"), utc(2026, 12, 10, 6, 40).toISOString(), now)).toBe("ok");
  });
  test("stale when a scheduled run should have succeeded since", () => {
    expect(jobStaleness(schedule("update-sports"), utc(2026, 12, 9, 6, 5).toISOString(), now)).toBe("stale");
  });
  test("a manual refresh after the slot counts as fresh", () => {
    expect(jobStaleness(schedule("update-billboard"), utc(2026, 12, 8, 15).toISOString(), now)).toBe("ok");
  });
  test("weekly job isn't stale mid-week", () => {
    expect(jobStaleness(schedule("update-billboard"), utc(2026, 12, 4, 3, 10).toISOString(), now)).toBe("ok");
    expect(jobStaleness(schedule("update-billboard"), utc(2026, 11, 27, 3, 10).toISOString(), now)).toBe("stale");
  });
  test("never when no success is logged", () => {
    expect(jobStaleness(schedule("update-sports"), null, now)).toBe("never");
  });
});

describe("unmatchedOwner", () => {
  const members = [{ id: "adam", name: "Adam" }];
  const categories = { NFL: [{ owner: "Bea", pick: "New York Jets" }] };
  test("uses member_id when the cron gave one", () => {
    expect(unmatchedOwner({ category: "Golf", member_id: "adam", pick: "X" }, members, categories)).toBe("Adam");
  });
  test("falls back to the scoreboard row for pick-only reports", () => {
    expect(unmatchedOwner({ category: "NFL", member_id: null, pick: " new york jets " }, members, categories)).toBe("Bea");
    expect(unmatchedOwner({ category: "NFL", member_id: null, pick: "Nope" }, members, categories)).toBeNull();
  });
});

describe("nothing-matched categories", () => {
  const lastOk = {
    ok: true,
    summary: { none_matched: ["Tennis"] },
    unmatched: [
      { category: "Tennis", member_id: "a", pick: "Rafa" },
      { category: "Golf", member_id: "b", pick: "Tigre Woods" },
    ],
  };
  test("reads summary.none_matched from a successful run only", () => {
    expect(noneMatchedCategories(lastOk)).toEqual(["Tennis"]);
    expect(noneMatchedCategories({ ...lastOk, ok: false })).toEqual([]);
    expect(noneMatchedCategories(null)).toEqual([]);
    expect(noneMatchedCategories({ ok: true, summary: null })).toEqual([]);
  });
  test("spelling list leaves out categories where nothing matched", () => {
    expect(spellingUnmatched(lastOk)).toEqual([{ category: "Golf", member_id: "b", pick: "Tigre Woods" }]);
    expect(spellingUnmatched({ ok: true, unmatched: lastOk.unmatched })).toHaveLength(2);
    expect(spellingUnmatched(null)).toEqual([]);
  });
});
