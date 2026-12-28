// The fixed list of non-film Calendar events for a season, with estimated
// dates. calendarSync.js inserts it once, right after a draft.
//
// Titles matter: the Monday digest shows them, and Path to 1st finds dates by
// matching them (src/utils/pathToFirst.js). Dates are worked out from how
// each event usually falls ("second Sunday of April") and are checked against
// the real 2026 dates in src/cron/calendarSync.test.js. Everything except the
// draft and the market close is marked TBD until a real date replaces it.

const DAY_MS = 86400000;
const iso = (d) => d.toISOString().slice(0, 10);
const addDays = (dateStr, n) => iso(new Date(Date.parse(dateStr + 'T00:00:00Z') + n * DAY_MS));

const SUN = 0, MON = 1, TUE = 2, THU = 4, FRI = 5, SAT = 6;

// nth (1-based) weekday of a month (1-12).
function nth(year, month, weekday, n) {
  const first = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  return iso(new Date(Date.UTC(year, month - 1, 1 + ((weekday - first + 7) % 7) + (n - 1) * 7)));
}
function last(year, month, weekday) {
  const end = new Date(Date.UTC(year, month, 0));
  return iso(new Date(end.getTime() - ((end.getUTCDay() - weekday + 7) % 7) * DAY_MS));
}
function lastWeekdayOfYear(year) {
  let d = year + '-12-31';
  while ([0, 6].includes(new Date(d + 'T00:00:00Z').getUTCDay())) d = addDays(d, -1);
  return d;
}
function ordinal(n) {
  const t = n % 100 > 10 && n % 100 < 14 ? 'th' : { 1: 'st', 2: 'nd', 3: 'rd' }[n % 10] || 'th';
  return n + t;
}
function roman(n) {
  return [[50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']]
    .reduce((out, [v, s]) => { while (n >= v) { out += s; n -= v; } return out; }, '');
}

/** Rows for season `y`, which runs from the draft in March y to the Oscars in March y+1. */
function seasonTemplate(y, draftDate) {
  const next = y + 1;
  const season = y + '-' + String(next).slice(2);
  const labor = nth(y, 9, MON, 1);
  const finalFour = nth(y, 4, SAT, 1);
  const ausOpen = nth(next, 1, SUN, 3);
  const oscars = nth(next, 3, SUN, 2);
  const oscarNumber = ordinal(next - 1928);

  // [key, date, category, event_type, scores a bonus, title, subtitle]
  const rows = [
    ['draft', draftDate, 'General', 'draft', false, `Fantasy Life ${y} Draft`, 'Annual draft day'],
    ['ncaab_selection', addDays(finalFour, -20), 'NCAAB', 'playoffs_start', true, 'NCAA Tournament — Selection Sunday', 'Bracket revealed'],
    ['mlb_open', last(y, 3, THU), 'MLB', 'season_start', false, 'MLB Opening Day', `${y} MLB regular season begins`],
    ['ncaab_final_four', finalFour, 'NCAAB', 'championship', true, 'NCAA Championship — Final Four', 'Semifinals Saturday · title game Monday'],
    ['golf_masters', addDays(nth(y, 4, SUN, 2), -3), 'Golf', 'major', true, 'The Masters', 'Augusta National Golf Club, Augusta, GA'],
    ['nba_playoffs', nth(y, 4, SAT, 3), 'NBA', 'playoffs_start', true, 'NBA Playoffs Begin', 'First round tips off'],
    ['nhl_playoffs', nth(y, 4, SAT, 3), 'NHL', 'playoffs_start', true, 'NHL Playoffs Begin', 'Stanley Cup Playoffs first round'],
    ['nfl_draft', nth(y, 4, THU, 4), 'NFL', 'other', false, 'NFL Draft', 'Round 1'],
    ['f1_miami', nth(y, 5, SUN, 1), 'F1', 'major', true, 'F1 Miami Grand Prix', 'Miami International Autodrome, FL'],
    ['golf_pga', addDays(nth(y, 5, SUN, 3), -3), 'Golf', 'major', true, 'PGA Championship', 'Second major of the year'],
    ['tennis_french', nth(y, 5, SUN, 4), 'Tennis', 'major', true, 'French Open (Roland Garros)', 'Stade Roland-Garros, Paris, France'],
    ['nhl_final', nth(y, 6, TUE, 1), 'NHL', 'championship', true, 'Stanley Cup Final', 'NHL Championship series begins'],
    ['nba_finals', nth(y, 6, THU, 1), 'NBA', 'championship', true, 'NBA Finals Begin', 'Championship series tips off'],
    ['golf_us_open', addDays(nth(y, 6, SUN, 3), -3), 'Golf', 'major', true, 'US Open (Golf)', 'Third major of the year'],
    ['tennis_wimbledon', last(y, 6, MON), 'Tennis', 'major', true, 'Wimbledon', 'All England Club, London, England'],
    ['mlb_all_star', nth(y, 7, TUE, 2), 'MLB', 'other', false, 'MLB All-Star Game', 'Midsummer Classic'],
    ['golf_open', addDays(nth(y, 7, SUN, 3), -3), 'Golf', 'major', true, 'The Open Championship', 'Final major of the year'],
    ['golf_tour_championship', nth(y, 8, THU, 4), 'Golf', 'other', false, 'Tour Championship', 'East Lake Golf Club, Atlanta, GA — Golf ranking freezes'],
    ['ncaaf_open', addDays(labor, -9), 'NCAAF', 'season_start', false, 'College Football Season Opens', `${y} NCAAF regular season begins`],
    ['tennis_us_open', addDays(labor, -7), 'Tennis', 'major', true, 'US Open (Tennis)', 'Billie Jean King National Tennis Center, New York'],
    ['nfl_open', addDays(labor, 3), 'NFL', 'season_start', false, 'NFL Season Begins', `${y} NFL regular season kicks off`],
    ['golf_team_cup', nth(y, 9, THU, 4), 'Golf', 'other', false, y % 2 ? 'Ryder Cup' : 'Presidents Cup', y % 2 ? 'USA vs. Europe' : 'USA vs. International Team'],
    ['mlb_season_end', last(y, 9, SUN), 'MLB', 'season_end', false, 'MLB Regular Season Ends', `Final day of ${y} MLB regular season`],
    ['mlb_playoffs', addDays(last(y, 9, SUN), 2), 'MLB', 'playoffs_start', true, 'MLB Playoffs Begin', 'Wild Card Series starts'],
    ['nhl_open', last(y, 9, TUE), 'NHL', 'season_start', false, 'NHL Season Opens', `${season} NHL regular season begins`],
    ['nba_open', nth(y, 10, TUE, 3), 'NBA', 'season_start', false, 'NBA Season Opens', `${season} NBA regular season tips off`],
    ['mlb_world_series', nth(y, 10, FRI, 4), 'MLB', 'championship', true, 'MLB World Series', 'Fall Classic begins'],
    ['f1_austin', nth(y, 10, SUN, 4), 'F1', 'major', true, 'F1 US Grand Prix (Austin)', 'Circuit of the Americas, Austin, TX'],
    ['grammy_noms', nth(y, 11, FRI, 2), 'Musician', 'awards_show', true, 'Grammy Nominations', `${next} Grammy nominees announced — Musician bonus pts`],
    ['f1_las_vegas', nth(y, 11, SAT, 3), 'F1', 'major', true, 'F1 Las Vegas Grand Prix', 'Las Vegas Strip Circuit, Paradise, NV'],
    ['cfp_selection', nth(y, 12, SUN, 1), 'NCAAF', 'season_end', false, 'CFP Selection Day', 'Day after conference title games · NCAAF AP baseline freezes'],
    ['f1_finale', nth(y, 12, SUN, 1), 'F1', 'other', false, 'F1 Season Finale — Abu Dhabi GP', 'Yas Marina Circuit — F1 driver ranking freezes'],
    ['cfp_first_round', nth(y, 12, FRI, 3), 'NCAAF', 'playoffs_start', true, 'College Football Playoff — First Round', 'CFP bracket begins'],
    ['stock_close', lastWeekdayOfYear(y), 'Stock', 'other', false, 'Stock Market Year-End Close', `Final ${y} trading day · stock price baseline`],
    ['cfp_quarterfinals', y + '-12-31', 'NCAAF', 'championship', true, 'CFP Quarterfinals (NY6)', 'College Football Playoff Quarterfinals'],
    ['nfl_season_end', addDays(labor, 125), 'NFL', 'season_end', false, 'NFL Regular Season Ends', 'Week 18 — final regular season games'],
    ['cfp_semifinals', nth(next, 1, THU, 2), 'NCAAF', 'championship', true, 'CFP Semifinals', 'College Football Playoff Semifinals'],
    ['nfl_wild_card', addDays(labor, 131), 'NFL', 'playoffs_start', true, 'NFL Playoffs — Wild Card', 'Wild Card Weekend begins'],
    ['tennis_aus_open', ausOpen, 'Tennis', 'major', true, 'Australian Open', 'Melbourne Park, Melbourne, Australia'],
    ['oscar_noms', nth(next, 1, THU, 3), 'Film', 'awards_show', true, 'Oscar Nominations', `${oscarNumber} Academy Awards nominees announced — Actor/Actress bonus pts`],
    ['nfl_divisional', addDays(labor, 138), 'NFL', 'playoffs_start', true, 'NFL Divisional Round', 'Divisional Playoff games'],
    ['cfp_title', nth(next, 1, MON, 4), 'NCAAF', 'championship', true, 'CFP National Championship', 'College Football Playoff title game'],
    ['nfl_conference', addDays(labor, 146), 'NFL', 'championship', true, 'NFL Conference Championships', 'AFC & NFC Championship Games'],
    ['tennis_aus_open_final', addDays(ausOpen, 14), 'Tennis', 'major', true, 'Australian Open Final', "Men's final · tennis world ranking baseline freezes"],
    ['grammys', nth(next, 2, SUN, 1), 'Musician', 'awards_show', true, 'Grammy Awards', 'Musician bonus pts'],
    ['nfl_super_bowl', addDays(labor, 160), 'NFL', 'championship', true, `Super Bowl ${roman(next - 1966)}`, 'NFL title game'],
    ['nba_all_star', nth(next, 2, FRI, 3), 'NBA', 'other', false, 'NBA All-Star Weekend', 'All-Star Game on Sunday'],
    ['oscars', oscars, 'Film', 'awards_show', true, `${oscarNumber} Academy Awards (Oscars)`, `Last scored event of the ${y} fantasy year (Actor/Actress bonus)`],
    ['season_end', oscars, 'General', 'other', false, `Fantasy Life ${y} Season Ends`, `Oscar night — ${y} season stays active until the ${next} draft`],
  ];
  // From 2027 the MLS title is decided in May. The 2027 fantasy year scores only
  // the short February-May season; from 2028 it also scores the season starting
  // in July (mlsSeason.js).
  if (y >= 2027) {
    rows.push(
      ['mls_playoffs', nth(y, 5, SAT, 3), 'MLS', 'playoffs_start', true, 'MLS Playoffs Begin', 'First playoff matches'],
      ['mls_cup', last(y, 5, SAT), 'MLS', 'championship', true, 'MLS Cup Final', 'MLS title game'],
      y === 2027
        ? ['mls_season_end', '2027-05-08', 'MLS', 'season_end', false, 'MLS Regular Season Ends', 'Final day of the 2027 sprint season · standings freeze']
        : ['mls_open', nth(y, 7, SAT, 3), 'MLS', 'season_start', false, 'MLS Season Opens', `${season} MLS regular season begins`],
    );
  }

  return rows
    // Anything before draft day is already over and can't be scored.
    .filter(([, date]) => date >= draftDate)
    .map(([event_key, event_date, category, event_type, is_bonus_eligible, title, subtitle]) => ({
      season_year: y, event_key, event_date, auto_date: event_date,
      is_date_tbd: event_key !== 'draft' && event_key !== 'stock_close',
      category, event_type, is_bonus_eligible, title, subtitle, sort_order: 1, status: 'upcoming',
    }));
}

module.exports = { seasonTemplate, addDays };
