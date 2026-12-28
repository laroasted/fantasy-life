/**
 * @jest-environment node
 */
// buildRankingPointsModel (Tennis/Golf/F1 base projection) used to guess
// "events remaining" from a hardcoded calendar-month table instead of real
// schedule data — Tennis's own bonus gating already got this exact fix
// (see the "Individual-ranking sports" comment in update-projections.js);
// this covers the same fix landing in the base model too.

jest.mock("@supabase/supabase-js", () => ({ createClient: jest.fn() }));

process.env.CRON_SECRET = "s";
process.env.SUPABASE_SERVICE_KEY = "k";
const handler = require("../../api/cron/update-projections");
const { buildRankingPointsModel, tennisMajorsRemaining, fetchF1RacesRemaining } = handler.__testing;

const ownerNameById = { m1: "Alice" };
const pick = (metric) => ({ id: 1, member_id: "m1", pick: "Someone", metric });
const at = (s) => new Date(s);

afterEach(() => { jest.restoreAllMocks(); delete global.fetch; });

describe("buildRankingPointsModel — Golf", () => {
  test("always held static, regardless of month", async () => {
    const [model] = await buildRankingPointsModel([pick(120)], "Golf", ownerNameById);
    expect(model.sourceNote).toBe("static:no_majors_remaining_this_year");
    expect(model.deltaSampler()).toBe(0);
  });
});

describe("tennisMajorsRemaining — real major dates, not a month bucket", () => {
  const seasonYear = 2026; // fantasy year 2026: draft ~Feb 2026, Oscars Mar 2027
  const fyStart = "2026-02-13";

  test("right after the draft: all 4 majors still ahead", () => {
    expect(tennisMajorsRemaining(seasonYear, fyStart, at("2026-03-01"))).toBe(4);
  });

  test("the old month table wrongly zeroed out Sep–Dec even though the AO (next Jan) hadn't happened — real dates don't", () => {
    // French Open, Wimbledon, US Open are already past by November; the AO
    // (January of seasonYear+1 = 2027) is still ahead.
    expect(tennisMajorsRemaining(seasonYear, fyStart, at("2026-11-15"))).toBe(1);
  });

  test("after this season's Australian Open final: zero majors remain", () => {
    expect(tennisMajorsRemaining(seasonYear, fyStart, at("2027-02-01"))).toBe(0);
  });

  test("a major still being played (between its start and its final) still counts — not done at its opening date", () => {
    // US Open 2026 starts 2026-08-31 per calendarTemplate; mid-fortnight,
    // before its real final, ranking points haven't settled yet. Only the
    // AO (next January) should ALSO still be ahead, giving 2, not 1 — a
    // caught-live bug where the raw start date was treated as "done".
    expect(tennisMajorsRemaining(seasonYear, fyStart, at("2026-09-05"))).toBe(2);
  });
});

describe("buildRankingPointsModel — Tennis uses real major dates", () => {
  test("zero majors remaining freezes base, same as Golf", async () => {
    const [model] = await buildRankingPointsModel([pick(50)], "Tennis", ownerNameById, 2026, "2026-02-13", at("2027-02-01"));
    expect(model.sourceNote).toBe("static:no_majors_remaining_this_year");
  });

  test("majors still ahead: projects forward from the real count, not a guessed month", async () => {
    // 3 of 4 majors already happened (French/Wimbledon/US Open), 1 left (AO).
    const [model] = await buildRankingPointsModel([pick(300)], "Tennis", ownerNameById, 2026, "2026-02-13", at("2026-11-15"));
    expect(model.sourceNote).toBe("real_major_dates,eventsRemaining=1");
    expect(model.deltaSampler(() => 0.5)).toBeGreaterThanOrEqual(0);
  });
});

describe("fetchF1RacesRemaining — real schedule from Jolpica", () => {
  const racesJson = (dates) => ({
    MRData: { RaceTable: { Races: dates.map((d, i) => ({ round: String(i + 1), date: d, raceName: "GP " + i })) } },
  });

  test("counts races with a date on/after today", async () => {
    global.fetch = jest.fn(async () => ({ ok: true, json: async () => racesJson(["2026-03-01", "2026-06-01", "2026-09-01", "2026-12-01"]) }));
    const result = await fetchF1RacesRemaining(2026, at("2026-06-15"));
    expect(result).toEqual({ total: 4, remaining: 2 });
  });

  test("returns null on a fetch failure, so the caller can fall back", async () => {
    global.fetch = jest.fn(async () => ({ ok: false, status: 500, json: async () => ({}) }));
    expect(await fetchF1RacesRemaining(2026)).toBeNull();
  });

  test("returns null when the schedule is empty/malformed", async () => {
    global.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ MRData: { RaceTable: { Races: [] } } }) }));
    expect(await fetchF1RacesRemaining(2026)).toBeNull();
  });
});

describe("buildRankingPointsModel — F1 prefers the live schedule, falls back to the month table", () => {
  test("live schedule available: uses its real total/remaining", async () => {
    global.fetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({ MRData: { RaceTable: { Races: ["2026-03-01", "2026-06-01", "2026-09-01", "2026-12-01"].map((d, i) => ({ round: String(i + 1), date: d, raceName: "GP " + i })) } } }),
    }));
    const [model] = await buildRankingPointsModel([pick(80)], "F1", ownerNameById, 2026, "2026-02-13", at("2026-06-15"));
    expect(model.sourceNote).toBe("real_schedule(jolpica),eventsRemaining=2");
  });

  test("Jolpica unreachable: falls back to the month table instead of failing", async () => {
    global.fetch = jest.fn(async () => { throw new Error("network down"); });
    const [model] = await buildRankingPointsModel([pick(80)], "F1", ownerNameById, 2026, "2026-02-13", at("2026-12-28"));
    // December's month-table value is 0 races remaining -> static, same end
    // state the live schedule would also give this time of year.
    expect(model.sourceNote).toBe("static:no_majors_remaining_this_year");
  });
});
