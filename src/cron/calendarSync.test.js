/**
 * @jest-environment node
 */
// api/_lib/calendarSync.js + calendarTemplate.js: a new season's Calendar and
// its film dates, against a small in-memory stand-in for Supabase.

const { runCalendarSync, __testing } = require("../../api/_lib/calendarSync");
const { seasonTemplate } = require("../../api/_lib/calendarTemplate");
const { fetchEspnDates, sourcesFor } = require("../../api/_lib/espnDates");
const { filmDateIso } = __testing;

beforeEach(() => jest.spyOn(console, "error").mockImplementation(() => {}));
afterEach(() => jest.restoreAllMocks());

// Real 2026 dates (the audited live calendar).
const REAL_2026 = {
  "NCAA Tournament — Selection Sunday": "2026-03-15", "MLB Opening Day": "2026-03-25", "NCAA Championship — Final Four": "2026-04-04",
  "The Masters": "2026-04-09", "NBA Playoffs Begin": "2026-04-18", "NHL Playoffs Begin": "2026-04-18", "NFL Draft": "2026-04-23",
  "F1 Miami Grand Prix": "2026-05-03", "PGA Championship": "2026-05-14", "French Open (Roland Garros)": "2026-05-24",
  "Stanley Cup Final": "2026-06-02", "NBA Finals Begin": "2026-06-03", "US Open (Golf)": "2026-06-18", Wimbledon: "2026-06-29",
  "MLB All-Star Game": "2026-07-14", "The Open Championship": "2026-07-16", "Tour Championship": "2026-08-27",
  "College Football Season Opens": "2026-08-29", "US Open (Tennis)": "2026-08-31", "NFL Season Begins": "2026-09-09", "Presidents Cup": "2026-09-24",
  "MLB Regular Season Ends": "2026-09-27", "MLB Playoffs Begin": "2026-09-29", "NHL Season Opens": "2026-09-29", "NBA Season Opens": "2026-10-20",
  "MLB World Series": "2026-10-23", "F1 US Grand Prix (Austin)": "2026-10-25", "Grammy Nominations": "2026-11-16", "F1 Las Vegas Grand Prix": "2026-11-21",
  "CFP Selection Day": "2026-12-06", "F1 Season Finale — Abu Dhabi GP": "2026-12-06", "College Football Playoff — First Round": "2026-12-18",
  "Stock Market Year-End Close": "2026-12-31", "CFP Quarterfinals (NY6)": "2026-12-30", "NFL Regular Season Ends": "2027-01-10", "CFP Semifinals": "2027-01-14",
  "NFL Playoffs — Wild Card": "2027-01-16", "Australian Open": "2027-01-17", "Oscar Nominations": "2027-01-21", "NFL Divisional Round": "2027-01-23",
  "CFP National Championship": "2027-01-25", "NFL Conference Championships": "2027-01-31", "Australian Open Final": "2027-01-31", "Grammy Awards": "2027-02-07",
  "Super Bowl LXI": "2027-02-14", "NBA All-Star Weekend": "2027-02-19", "99th Academy Awards (Oscars)": "2027-03-14", "Fantasy Life 2026 Season Ends": "2027-03-14",
};

describe("seasonTemplate", () => {
  test("estimates land within 3 days of every real 2026 date, with the same titles", () => {
    const rows = seasonTemplate(2026, "2026-03-15").filter((r) => r.event_key !== "draft");
    expect(rows.map((r) => r.title).sort()).toEqual(Object.keys(REAL_2026).sort());
    rows.forEach((r) => {
      const off = Math.abs(Date.parse(r.event_date) - Date.parse(REAL_2026[r.title])) / 86400000;
      expect([r.title, off <= 3]).toEqual([r.title, true]);
    });
  });
  test("2027: numbered names, MLS's new season, and only known dates confirmed", () => {
    const rows = seasonTemplate(2027, "2027-03-14");
    const titles = rows.map((r) => r.title);
    expect(titles).toEqual(expect.arrayContaining(["Super Bowl LXII", "100th Academy Awards (Oscars)", "Ryder Cup"]));
    expect(rows.find((r) => r.event_key === "mls_cup").event_date.slice(0, 7)).toBe("2027-05");
    expect(rows.some((r) => r.event_key === "mls_open")).toBe(false); // July 2027 isn't scored
    expect(seasonTemplate(2028, "2028-03-12").find((r) => r.event_key === "mls_open").event_date.slice(0, 7)).toBe("2028-07");
    expect(rows.filter((r) => !r.is_date_tbd).map((r) => r.event_key)).toEqual(["draft", "stock_close"]);
    expect(new Set(rows.map((r) => r.event_key)).size).toBe(rows.length);
    expect(rows.every((r) => r.event_date >= "2027-03-14")).toBe(true);
  });
});

function fakeDb(tables, { errors = {} } = {}) {
  let id = 1000;
  return { tables, from(table) {
    const filters = []; let op = "select", payload, opts, single = false;
    const q = {
      select: () => q, eq: (k, v) => { filters.push((r) => r[k] === v); return q; }, in: (k, v) => { filters.push((r) => v.includes(r[k])); return q; },
      maybeSingle: () => { single = true; return q; },
      insert: (p) => { op = "insert"; payload = p; return q; }, update: (p) => { op = "update"; payload = p; return q; },
      upsert: (p, o) => { op = "insert"; payload = p; opts = o; return q; }, delete: () => { op = "delete"; return q; },
      then: (ok, bad) => Promise.resolve().then(() => {
        if (errors[table]) return { data: null, error: errors[table] };
        const all = tables[table] || (tables[table] = []);
        const hit = all.filter((r) => filters.every((f) => f(r)));
        if (op === "insert") {
          const clash = (p) => all.some((r) => p.event_key && r.event_key === p.event_key && r.season_year === p.season_year);
          if (payload.some(clash) && !(opts && opts.ignoreDuplicates)) return { data: null, error: { code: "23505", message: "duplicate" } };
          const added = payload.filter((p) => !clash(p)).map((p) => ({ id: id++, ...p }));
          all.push(...added); return { data: added, error: null };
        }
        if (op === "update") hit.forEach((r) => Object.assign(r, payload));
        if (op === "delete") tables[table] = all.filter((r) => !hit.includes(r));
        return { data: single ? hit[0] || null : hit.map((r) => ({ ...r })), error: null };
      }).then(ok, bad),
    };
    return q;
  } };
}

const film = (pick_id, title, release_date, box_office = 0) => ({ pick_id, title, release_date, box_office });
const base = (over = {}) => ({
  seasons: [{ year: 2027, status: "active", fy_start: "2027-03-14", fy_end: "2028-03-31" }],
  members: [{ id: "a", name: "Ann" }, { id: "b", name: "Bob" }],
  picks: [{ id: 1, season_year: 2027, member_id: "a", category: "Actor", pick: "Star One" }, { id: 2, season_year: 2027, member_id: "b", category: "Actress", pick: "Star Two" }],
  film_entries: [], calendar_events: [], ...over,
});
const wiki = (date) => async () => (date ? `{{Infobox film awards\n| date = ${date}\n}}` : null);
const noSchedule = async () => ({ events: [] });
const run = (db, { date = null, now = "2027-06-01T12:00:00Z", fetchSchedule = noSchedule } = {}) => runCalendarSync(db, { now: new Date(now), fetchWikitext: wiki(date), fetchSchedule });
const row = (db, title) => db.tables.calendar_events.find((r) => r.title === title);

describe("runCalendarSync", () => {
  test("fills an empty season once, then changes nothing", async () => {
    const db = fakeDb(base());
    expect((await run(db)).events_added).toBeGreaterThan(45);
    const before = JSON.stringify(db.tables.calendar_events);
    expect(await run(db)).toMatchObject({ events_added: 0, films_added: 0 });
    expect(JSON.stringify(db.tables.calendar_events)).toBe(before);
  });

  test("leaves a season with hand-entered events alone", async () => {
    const mine = { id: 1, season_year: 2027, title: "My event", event_date: "2027-05-01", event_type: "other", event_key: null, auto_date: null, is_date_tbd: false };
    const db = fakeDb(base({ calendar_events: [{ ...mine }] }));
    await run(db, { date: "March 5, 2028" });
    expect(db.tables.calendar_events).toEqual([mine]);
  });

  test("two runs at once don't duplicate the list", async () => {
    const db = fakeDb(base());
    await Promise.all([run(db), run(db)]);
    const keys = db.tables.calendar_events.map((r) => r.event_key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  test("Oscar night: confirmed from Wikipedia, small moves applied, big ones held, hand edits kept", async () => {
    const db = fakeDb(base());
    await run(db, { date: "March 5, 2028" });
    expect(row(db, "100th Academy Awards (Oscars)")).toMatchObject({ event_date: "2028-03-05", is_date_tbd: false });
    expect(row(db, "Fantasy Life 2027 Season Ends").event_date).toBe("2028-03-05");
    await run(db, { date: "March 12, 2028" });
    expect(row(db, "100th Academy Awards (Oscars)").event_date).toBe("2028-03-12");
    const held = await run(db, { date: "April 30, 2028" });
    expect(held.held).toHaveLength(2);
    expect(row(db, "100th Academy Awards (Oscars)").event_date).toBe("2028-03-12");
    row(db, "100th Academy Awards (Oscars)").event_date = "2028-03-19";
    await run(db, { date: "March 5, 2028" });
    expect(row(db, "100th Academy Awards (Oscars)").event_date).toBe("2028-03-19");
  });

  test("films: grouped by title, follow new dates, dropped when gone or earning nothing", async () => {
    const db = fakeDb(base({ film_entries: [film(1, "Big & Loud", "07-02-27"), film(2, "Big and Loud", "07-02-27"), film(1, "Solo", "08-01-27"), film(1, "Old Doc", "04-01-27"), film(1, "Hit", "04-01-27", 90), film(1, "Too Late", "03-20-28")] }));
    expect(await run(db)).toMatchObject({ films_added: 3 });
    expect(row(db, "Big & Loud").subtitle).toBe("Star One (Ann), Star Two (Bob)");
    expect(row(db, "Solo").subtitle).toBe("Star One (Ann · Actor)");
    expect(row(db, "Old Doc")).toBeUndefined();
    db.tables.film_entries = [film(1, "Big & Loud", "11-24-27"), film(1, "Hit", "04-01-27", 95)];
    expect(await run(db)).toMatchObject({ films_updated: 1, films_removed: 1, films_added: 0 });
    expect(row(db, "Big & Loud")).toMatchObject({ event_date: "2027-11-24", auto_date: "2027-11-24" });
    expect(row(db, "Solo")).toBeUndefined();
  });

  test("films: a hand-changed date is never moved, removed or duplicated", async () => {
    const db = fakeDb(base({ film_entries: [film(1, "Solo", "08-01-27")] }));
    await run(db);
    row(db, "Solo").event_date = "2027-09-09";
    db.tables.film_entries = [film(1, "Solo", "10-01-27"), film(1, "Other", "10-01-27")];
    await run(db);
    expect(db.tables.calendar_events.filter((r) => r.title === "Solo").map((r) => r.event_date)).toEqual(["2027-09-09"]);
    db.tables.film_entries = [film(1, "Other", "10-01-27")];
    await run(db);
    expect(row(db, "Solo")).toBeTruthy();
  });

  test("an empty film list or a failed read removes nothing", async () => {
    const db = fakeDb(base({ film_entries: [film(1, "Solo", "08-01-27")] }));
    await run(db);
    db.tables.film_entries = [];
    await run(db);
    expect(row(db, "Solo")).toBeTruthy();
    await expect(run(fakeDb(db.tables, { errors: { film_entries: { message: "down" } } }))).rejects.toThrow("film read failed");
    expect(row(db, "Solo")).toBeTruthy();
  });

  test("does nothing until phase30 has been run, or with no active season", async () => {
    const missing = { code: "42703", message: "column calendar_events.event_key does not exist" };
    expect(await run(fakeDb(base(), { errors: { calendar_events: missing } }))).toMatchObject({ skipped: "phase30_sql_not_run" });
    expect(await run(fakeDb(base({ seasons: [] })))).toEqual({ skipped: "no_active_season" });
  });
});

// Shapes copied from ESPN's real responses.
const game = (date, type, headline, over = {}) => ({ date, season: { type }, competitions: [{ notes: headline ? [{ headline }] : [] }], ...over });
const golfEvent = (name, date) => ({ name, date });
const espn = (byPath) => async (path) => ({ events: (Object.entries(byPath).find(([p]) => path.startsWith(p)) || [, []])[1] });

describe("sports dates from ESPN", () => {
  test("confirms or corrects estimates, follows a later change, and leaves hand edits", async () => {
    const db = fakeDb(base());
    const golf = (pga) => ({ fetchSchedule: espn({ "golf/pga": [golfEvent("Masters Tournament", "2027-04-08T04:00Z"), golfEvent("PGA Championship", pga), golfEvent("RBC Canadian Open", "2027-06-10T04:00Z"), golfEvent("U.S. Open", "2027-06-17T04:00Z")] }), now: "2027-04-01T12:00:00Z" });
    await run(db);
    row(db, "US Open (Golf)").event_date = "2027-06-20";
    expect(await run(db, golf("2027-05-20T04:00Z"))).toMatchObject({ dates_set: 2, held: [] });
    expect(row(db, "The Masters")).toMatchObject({ event_date: "2027-04-08", is_date_tbd: false });
    expect(row(db, "PGA Championship")).toMatchObject({ event_date: "2027-05-20", auto_date: "2027-05-20", is_date_tbd: false });
    expect(row(db, "US Open (Golf)")).toMatchObject({ event_date: "2027-06-20", is_date_tbd: true });
    expect(await run(db, golf("2027-05-20T04:00Z"))).toMatchObject({ dates_set: 0 });
    await run(db, golf("2027-05-27T04:00Z"));
    expect(row(db, "PGA Championship").event_date).toBe("2027-05-27");
  });

  test("a date more than two weeks off is held, not applied", async () => {
    const db = fakeDb(base());
    await run(db);
    const res = await run(db, { fetchSchedule: espn({ "golf/pga": [golfEvent("The Open", "2027-09-15T04:00Z")] }) });
    expect(res.held).toEqual([{ title: "The Open Championship", from: "2027-07-15", to: "2027-09-15" }]);
    expect(row(db, "The Open Championship").is_date_tbd).toBe(true);
  });

  test("ESPN being down changes nothing and is reported; films still sync", async () => {
    const db = fakeDb(base({ film_entries: [film(1, "Solo", "08-01-27")] }));
    const res = await run(db, { fetchSchedule: async () => { throw new Error("HTTP 503"); } });
    expect(res).toMatchObject({ films_added: 1, dates_set: 0 });
    expect(res.espn_failed).toContain("golf/pga");
  });

  test("reads each kind of schedule in Eastern time", async () => {
    const full = (date, type) => Array.from({ length: 12 }, () => game(date, type));
    const { dates } = await fetchEspnDates(2026, Object.keys(sourcesFor(2026)), espn({
      "football/nfl/scoreboard?dates=202702": [game("2027-02-14T23:30Z", 3, "Super Bowl LXI")],
      "football/college-football/scoreboard?dates=2026&seasontype=3": [game("2026-12-19T01:00Z", 3, "College Football Playoff First Round Game"), game("2027-01-26T00:30Z", 3, "College Football Playoff National Championship Presented by AT&T")],
      "basketball/nba/scoreboard?dates=202604": [game("2026-04-14T23:30Z", 5, "NBA Play-In - East"), game("2026-04-18T17:00Z", 3, "East 1st Round - Game 1")],
      "basketball/nba/scoreboard?dates=202702": [game("2027-02-21T22:00Z", 2, "NBA All-Star - Round Robin")],
      "basketball/mens-college-basketball": [game("2026-03-17T22:40Z", 3, "NCAA Men's Basketball Championship - Midwest Region - First Four")],
      "baseball/mlb/scoreboard?dates=202609": [...full("2026-09-27T19:05Z", 2), game("2026-09-28T19:05Z", 2, "Rain", { status: { type: { name: "STATUS_POSTPONED" } } }), game("2026-09-29T18:00Z", 3, "NLWC - Game 1")],
      "racing/f1": [{ name: "Heineken Las Vegas Grand Prix", date: "2026-11-20T00:30Z", competitions: [{ type: { abbreviation: "FP1" }, date: "2026-11-20T00:30Z" }, { type: { abbreviation: "Race" }, date: "2026-11-22T04:00Z" }] }],
      "tennis/atp/scoreboard?dates=20260705": [{ name: "Wimbledon", date: "2026-06-22T04:00Z", endDate: "2026-07-13T03:59Z" }],
      "soccer/usa.1/scoreboard?dates=202605": [game("2026-05-31T02:00Z", 1, "", { season: { type: 1, slug: "mls-cup" } })],
    }));
    expect(dates).toEqual({
      nfl_super_bowl: "2027-02-14", cfp_first_round: "2026-12-18", cfp_title: "2027-01-25", nba_playoffs: "2026-04-18", nba_all_star: "2027-02-19",
      ncaab_selection: "2026-03-15", mlb_season_end: "2026-09-27", mlb_playoffs: "2026-09-29", f1_las_vegas: "2026-11-21", tennis_wimbledon: "2026-06-29", mls_cup: "2026-05-30",
    });
  });

  test("a few early-announced games, or half a schedule, don't set a season's first day", async () => {
    const early = espn({ "football/nfl": [game("2026-09-11T00:35Z", 2, "NFL Melbourne Game")] });
    expect((await fetchEspnDates(2026, ["nfl_open"], early)).dates).toEqual({});
    const half = async (path) => { if (path.includes("202609")) throw new Error("timeout"); return { events: Array.from({ length: 12 }, () => game("2026-10-01T23:00Z", 2)) }; };
    expect(await fetchEspnDates(2026, ["nhl_open"], half)).toEqual({ dates: {}, failed: ["hockey/nhl"] });
  });

  test("every key it knows is in the template", () => {
    const keys = [2027, 2028].flatMap((y) => seasonTemplate(y, y + "-03-01").map((r) => r.event_key));
    expect(Object.keys(sourcesFor(2027)).filter((k) => !keys.includes(k))).toEqual([]);
  });
});

test("filmDateIso", () => {
  expect(["12-15-26", "7/4/2027", "2027-01-02", "02-30-27", "", null].map(filmDateIso)).toEqual(["2026-12-15", "2027-07-04", "2027-01-02", null, null, null]);
});
