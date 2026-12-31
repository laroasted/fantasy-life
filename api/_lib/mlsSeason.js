// Which MLS season each fantasy year scores (commissioner's rule, 2026-12):
//
//   through 2026  the Feb-Dec season: its standings and its MLS Cup.
//   2027          the Feb-May 2027 "sprint" season: 14 games, a 16-team
//                 single-elimination playoff, MLS Cup in late May. The
//                 July 2027 season is not scored in this fantasy year.
//   2028 on       like NBA/NHL: base is the season starting that July,
//                 through Oscar night; bonus is the MLS Cup played that May.
//
// MLS switched to a July-May calendar in 2027. Used by update-sports.js
// (merged over its ESPN_LEAGUES.MLS entry) and update-projections.js.
// Underscore-prefixed directory: not a Vercel function.

const EARLY_ROUND = ['round one', 'first round', 'wild card'];

function mlsSeason(seasonYear) {
  if (seasonYear < 2027) return { games: 34, activeMonths: [4, 5, 6, 7, 8, 9, 10, 11, 12] };

  if (seasonYear === 2027) {
    return {
      games: 14,
      // Named, not ESPN's default table, which is 2026's until it switches.
      url: 'https://site.api.espn.com/apis/v2/sports/soccer/usa.1/standings?season=2027',
      activeMonths: [3, 4, 5],
      // The 2027 fantasy year is still active in early March 2028, when ESPN's
      // table is the 2027-28 season.
      activeYear: 2027,
      rounds: [
        { label: 'Round One', keywords: EARLY_ROUND, loseTier: 2, winsToAdvance: 1 },
        { label: 'Conference Semifinals', keywords: ['conference semifinal', 'semifinal'], loseTier: 3, winsToAdvance: 1 },
        { label: 'Conference Final', keywords: ['conference final'], loseTier: 5, winsToAdvance: 1 },
        { label: 'MLS Cup', keywords: ['mls cup'], loseTier: 7, winTier: 10, winsToAdvance: 1 },
      ],
    };
  }

  return {
    games: 34,
    // The season starts in mid to late July; from August ESPN's table can't
    // still be last season's. Points are cumulative, so July isn't lost.
    activeMonths: [8, 9, 10, 11, 12, 1, 2],
    extendBaseToOscarNight: true,
    autoLock: { onFinal: ['bonus'] }, // base is the next season, so it stays open
    // No conferences from 2027-28 on. The first two rounds are two games
    // decided on total goals; a 1-1 split reads "series live" until the
    // winner's next game (docs/roadmap.md).
    rounds: [
      { label: 'First Round', keywords: EARLY_ROUND, loseTier: 2, winsToAdvance: 2 },
      { label: 'Quarterfinals', keywords: ['quarterfinal'], loseTier: 3, winsToAdvance: 2 },
      { label: 'Semifinals', keywords: ['semifinal'], loseTier: 5, winsToAdvance: 1 },
      { label: 'MLS Cup', keywords: ['mls cup'], loseTier: 7, winTier: 10, winsToAdvance: 1 },
    ],
  };
}

module.exports = { mlsSeason };
