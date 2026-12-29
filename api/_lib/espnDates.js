// Real dates for Calendar events, read from ESPN's public schedules.
// calendarSync.js uses these to replace a new season's estimated dates.
//
// ESPN has no dates for the NFL Draft, CFP Selection Day, the Grammys or the
// Oscar nominations, so those keys aren't here.
//
// ESPN quirks this relies on (checked December 2026):
//   - team leagues take a whole month (dates=YYYYMM) but refuse a date range;
//   - college football ignores the month and returns whatever is current, so
//     it's asked by season and week. CFP games are postseason week 999;
//   - rounds are listed with "TBD" teams well before the matchups are known;
//   - a tennis major's start date sometimes includes qualifying week. Its end
//     date is always the men's final, so the start is counted back from that.
//
// Lives under api/_lib/ so it doesn't count toward Vercel's 12-function cap.

const { addDays, localDateString } = require('./dates');

const ESPN = 'https://site.api.espn.com/apis/site/v2/sports/';
const REGULAR = 2, POSTSEASON = 3;
// The NFL and others announce a few showcase games months early. A season's
// first or last day only counts once the schedule is really out.
const MIN_SCHEDULE = 10;

const day = (d) => localDateString(new Date(d));
const weekday = (iso) => new Date(iso + 'T00:00:00Z').getUTCDay();
const headline = (e) => (((e.competitions || [])[0] || {}).notes || []).map((n) => n.headline || '').join(' ');
const slug = (e) => (e.season && e.season.slug) || '';

const days = (events, keep) => events
  .filter((e) => !/POSTPONED|CANCELED/.test((e.status && e.status.type && e.status.type.name) || '') && keep(e))
  .map((e) => day(e.date)).sort();
const scheduled = (list) => (list.length >= MIN_SCHEDULE ? list : []);

const isType = (type) => (e) => !!e.season && e.season.type === type;
const firstGame = (keep) => (events) => scheduled(days(events, keep))[0];
const lastGame = (keep) => (events) => scheduled(days(events, keep)).pop();
const firstPlayoffGame = (events) => days(events, isType(POSTSEASON))[0];
const firstTitled = (re) => (events) => days(events, (e) => re.test(headline(e)))[0];
const named = (re) => (events) => days(events, (e) => re.test(e.name || ''))[0];
const race = (re) => (events) => {
  const gp = events.find((e) => re.test(e.name || ''));
  const session = gp && (gp.competitions || []).find((c) => c.type && c.type.abbreviation === 'Race');
  return session && day(session.date);
};
const major = (re, daysBeforeFinal) => (events) => {
  const event = events.find((e) => re.test(e.name || '') && e.endDate);
  return event && addDays(day(event.endDate), -daysBeforeFinal);
};
// The Sunday before, or Friday before, an event that ESPN does list.
const weekdayBefore = (wanted, read) => (events) => {
  const date = read(events);
  return date && addDays(date, -((weekday(date) - wanted + 7) % 7));
};

/** event_key -> [ESPN schedules to read, how to find the date in them], for season `y`. */
function sourcesFor(y) {
  const next = y + 1;
  const months = (path, year, list, extra = '') => list.map((m) => `${path}/scoreboard?dates=${year}${String(m).padStart(2, '0')}&limit=500${extra}`);
  const nfl = 'football/nfl', nba = 'basketball/nba', nhl = 'hockey/nhl', mlb = 'baseball/mlb', mls = 'soccer/usa.1';
  const nflWeek = (w) => [`${nfl}/scoreboard?dates=${y}&seasontype=2&week=${w}&limit=500`];
  const nflJanuary = months(nfl, next, [1]);
  const cfp = [`football/college-football/scoreboard?dates=${y}&seasontype=3&week=999&limit=500`];
  const madness = months('basketball/mens-college-basketball', y, [3, 4], '&groups=100');
  const golf = [`golf/pga/scoreboard?dates=${y}`];
  const f1 = [`racing/f1/scoreboard?dates=${y}`];
  const tennis = (date) => [`tennis/atp/scoreboard?dates=${date}`]; // any day during the event
  const ausOpen = tennis(`${next}0125`);

  return {
    ncaab_selection: [madness, weekdayBefore(0, firstTitled(/NCAA Men's Basketball Championship/))],
    ncaab_final_four: [madness, firstTitled(/Final Four/)],
    ncaaf_open: [[`football/college-football/scoreboard?dates=${y}&seasontype=2&week=1&groups=80&limit=500`], firstGame(isType(REGULAR))],
    cfp_first_round: [cfp, firstTitled(/Playoff First Round/)],
    cfp_quarterfinals: [cfp, firstTitled(/Playoff Quarterfinal/)],
    cfp_semifinals: [cfp, firstTitled(/Playoff Semifinal/)],
    cfp_title: [cfp, firstTitled(/Playoff National Championship/)],

    nfl_open: [nflWeek(1), firstGame(isType(REGULAR))],
    nfl_season_end: [nflWeek(18), lastGame(isType(REGULAR))],
    nfl_wild_card: [nflJanuary, firstTitled(/Wild Card/)],
    nfl_divisional: [nflJanuary, firstTitled(/Divisional/)],
    nfl_conference: [nflJanuary, firstTitled(/[AN]FC Championship/)],
    nfl_super_bowl: [months(nfl, next, [2]), firstTitled(/^Super Bowl/)],

    nba_playoffs: [months(nba, y, [4]), firstPlayoffGame], // the play-in is its own type
    nba_finals: [months(nba, y, [5, 6]), firstTitled(/^NBA Finals/)],
    nba_open: [months(nba, y, [10]), firstGame(isType(REGULAR))],
    nba_all_star: [months(nba, next, [2]), weekdayBefore(5, firstTitled(/^NBA All-Star/))],

    nhl_playoffs: [months(nhl, y, [4]), firstPlayoffGame],
    nhl_final: [months(nhl, y, [5, 6]), firstTitled(/^Stanley Cup Final/)],
    nhl_open: [months(nhl, y, [9, 10]), firstGame(isType(REGULAR))],

    mlb_open: [months(mlb, y, [3]), firstGame(isType(REGULAR))],
    mlb_all_star: [months(mlb, y, [7]), named(/All-Stars/)],
    mlb_season_end: [months(mlb, y, [9, 10]), lastGame(isType(REGULAR))],
    mlb_playoffs: [months(mlb, y, [9, 10]), firstPlayoffGame],
    mlb_world_series: [months(mlb, y, [10]), firstTitled(/^World Series/)],

    mls_season_end: [months(mls, y, [5]), lastGame((e) => slug(e) === 'sprint-season')],
    mls_playoffs: [months(mls, y, [5]), (events) => days(events, (e) => /playoffs/.test(slug(e)))[0]],
    mls_cup: [months(mls, y, [5, 6]), (events) => days(events, (e) => slug(e) === 'mls-cup')[0]],
    mls_open: [months(mls, y, [7]), firstGame((e) => !/playoffs|cup/.test(slug(e)))],

    golf_masters: [golf, named(/^(the )?masters( tournament)?$/i)],
    golf_pga: [golf, named(/^pga championship$/i)],
    golf_us_open: [golf, named(/^u\.?s\.? open$/i)],
    golf_open: [golf, named(/^the open( championship)?$/i)],
    golf_tour_championship: [golf, named(/^tour championship$/i)],
    golf_team_cup: [golf, named(/^(ryder|presidents) cup$/i)],

    f1_miami: [f1, race(/Miami Grand Prix/)],
    f1_austin: [f1, race(/United States Grand Prix/)],
    f1_las_vegas: [f1, race(/Las Vegas Grand Prix/)],
    f1_finale: [f1, race(/Abu Dhabi Grand Prix/)],

    // Paris and Melbourne start on a Sunday, London and New York on a Monday.
    tennis_french: [tennis(`${y}0601`), major(/^(Roland Garros|French Open)$/i, 14)],
    tennis_wimbledon: [tennis(`${y}0705`), major(/^Wimbledon$/i, 13)],
    tennis_us_open: [tennis(`${y}0905`), major(/^US Open$/i, 13)],
    tennis_aus_open: [ausOpen, major(/^Australian Open$/i, 14)],
    tennis_aus_open_final: [ausOpen, major(/^Australian Open$/i, 0)],
  };
}

async function fetchEspn(path) {
  const res = await fetch(ESPN + path, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/**
 * Looks up `keys` for season `year`. `dates` holds the ones ESPN lists;
 * a key it doesn't list yet, or whose read failed, is simply absent.
 * `failed` names the schedules that couldn't be read.
 */
async function fetchEspnDates(year, keys, fetchSchedule = fetchEspn) {
  const sources = sourcesFor(year);
  const wanted = keys.filter((k) => sources[k]);
  const queue = [...new Set(wanted.flatMap((k) => sources[k][0]))];
  const eventsByPath = {}, failed = [];
  await Promise.all(Array.from({ length: 6 }, async () => {
    for (let path = queue.shift(); path; path = queue.shift()) {
      try {
        const data = await fetchSchedule(path);
        if (!data || !Array.isArray(data.events)) throw new Error('no events list');
        eventsByPath[path] = data.events;
      } catch (err) {
        console.error(`calendar-sync: ESPN ${path}: ${err.message}`);
        failed.push(path.split('/scoreboard')[0]);
      }
    }
  }));
  const dates = {};
  wanted.forEach((k) => {
    const [paths, read] = sources[k];
    // Half a schedule could give the wrong first or last day.
    if (!paths.every((p) => eventsByPath[p])) return;
    const date = read(paths.flatMap((p) => eventsByPath[p]));
    if (date) dates[k] = date;
  });
  return { dates, failed: [...new Set(failed)] };
}

module.exports = { fetchEspnDates, sourcesFor };
