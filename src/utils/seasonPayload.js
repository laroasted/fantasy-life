// Pure shaping for a season load: raw Supabase rows -> the season object
// Scoreboard/Settings/etc. consume (same shape build2025() returns).
//
// Shared by both of fetchSeasonFromSupabase()'s paths (storage.js): the
// one-round-trip get_season_payload RPC (supabase/phase27_season_payload_rpc.sql)
// and the older multi-query fallback. Keeping one function means the two
// paths cannot drift apart in output shape. No I/O and no Supabase import
// here, so it is unit-testable on its own (seasonPayload.test.js).
//
// Detail rows must arrive already ordered the way the queries order them:
// sport_rounds by round_order, film_entries and music_songs by id (Settings'
// row locks are keyed by position; see api/_lib/rowLocks.js), event_majors by
// event_order. Grouping below preserves input order within each pick.

import { countsDividends, stockReturn } from '../constants/stock';

// ── Sport categories that have rounds[] ──
export const SPORT_CATS = ['NFL', 'MLB', 'NBA', 'NHL', 'NCAAF', 'NCAAB', 'MLS'];

function groupBy(arr, key) {
  const map = {};
  arr.forEach(item => {
    const k = item[key];
    if (!map[k]) map[k] = [];
    map[k].push(item);
  });
  return map;
}

/**
 * @param {object} raw
 * @param {object} raw.season - the seasons row
 * @param {Array} raw.members - the full members table (global roster)
 * @param {Array} raw.picks - this season's picks rows
 * @param {Array} [raw.sportRounds]
 * @param {Array} [raw.filmEntries]
 * @param {Array} [raw.musicSongs]
 * @param {Array} [raw.musicGrammys]
 * @param {Array} [raw.eventMajors]
 * @param {Array} [raw.countryOlympics]
 * @param {Array} [raw.stockPrices]
 * @returns {{year, name, draftDate, memberCount, members, categories, detailedData, locks, paywalls, status}}
 */
export function shapeSeasonPayload({
  season,
  members,
  picks,
  sportRounds,
  filmEntries,
  musicSongs,
  musicGrammys,
  eventMajors,
  countryOlympics,
  stockPrices,
}) {
  // Index detail data by pick_id for fast lookup
  const roundsByPick = groupBy(sportRounds || [], 'pick_id');
  const filmsByPick = groupBy(filmEntries || [], 'pick_id');
  const songsByPick = groupBy(musicSongs || [], 'pick_id');
  const grammysByPick = groupBy(musicGrammys || [], 'pick_id');
  const majorsByPick = groupBy(eventMajors || [], 'pick_id');
  const olympicsByPick = {};
  (countryOlympics || []).forEach(o => {
    olympicsByPick[o.pick_id] = o;
  });
  const stockByPick = {};
  (stockPrices || []).forEach(s => {
    stockByPick[s.pick_id] = s;
  });

  // Build categories + detailedData in the same shape as build2025()
  const categories = {};
  const detailedData = {};

  // Group picks by category
  const picksByCat = {};
  picks.forEach(p => {
    if (!picksByCat[p.category]) picksByCat[p.category] = [];
    picksByCat[p.category].push(p);
  });

  // Member id→name lookup
  const memberNameById = {};
  members.forEach(m => {
    memberNameById[m.id] = m.name;
  });

  for (const [cat, catPicks] of Object.entries(picksByCat)) {
    // categories[cat] = summary array
    categories[cat] = catPicks.map(p => ({
      owner: memberNameById[p.member_id] || p.member_id,
      pick: p.pick,
      base: Number(p.base) || 0,
      bonus: Number(p.bonus) || 0,
      total: Number(p.total) || 0,
    }));

    // detailedData[cat] = full detail array
    if (SPORT_CATS.includes(cat)) {
      detailedData[cat] = catPicks.map(p => ({
        owner: memberNameById[p.member_id],
        pick: p.pick,
        record: p.record || '',
        winPct: Number(p.metric) || 0,
        base: Number(p.base) || 0,
        bonus: Number(p.bonus) || 0,
        total: Number(p.total) || 0,
        bonusNote: p.bonus_note || '',
        rounds: (roundsByPick[p.id] || []).map(r => ({
          round: r.round_name,
          opponent: r.opponent || '',
          result: r.result || '—',
          series: r.series || '—',
          pts: Number(r.pts) || 0,
          note: r.note || '',
        })),
      }));
    } else if (cat === 'Actor' || cat === 'Actress') {
      detailedData[cat] = catPicks.map(p => {
        const films = (filmsByPick[p.id] || []).map(f => ({
          title: f.title,
          date: f.release_date || '',
          bo: Number(f.box_office) || 0,
          rt: Number(f.rotten_tom) || 0,
          score: Number(f.score) || 0,
          note: f.note || undefined,
        }));
        const totalScore = films.reduce((sum, f) => sum + f.score, 0);
        return {
          owner: memberNameById[p.member_id],
          pick: p.pick,
          films,
          totalScore,
          base: Number(p.base) || 0,
          bonus: Number(p.bonus) || 0,
          total: Number(p.total) || 0,
          bonusNote: p.bonus_note || '',
        };
      });
    } else if (cat === 'Musician') {
      detailedData[cat] = catPicks.map(p => ({
        owner: memberNameById[p.member_id],
        pick: p.pick,
        billboard: Number(p.metric) || 0,
        base: Number(p.base) || 0,
        bonus: Number(p.bonus) || 0,
        total: Number(p.total) || 0,
        bonusNote: p.bonus_note || '',
        songs: (songsByPick[p.id] || []).map(s => ({
          title: s.title,
          weeks: Number(s.weeks) || 0,
          numOneWeeks: Number(s.num_one_weeks) || 0,
          note: s.note || undefined,
        })),
        grammys: (grammysByPick[p.id] || []).map(g => ({
          category: g.category,
          result: g.result,
          entry: g.entry || '',
          pts: Number(g.pts) || 0,
          note: g.note || '',
        })),
      }));
    } else if (cat === 'Tennis' || cat === 'Golf' || cat === 'F1') {
      detailedData[cat] = catPicks.map(p => ({
        owner: memberNameById[p.member_id],
        pick: p.pick,
        ranking: Number(p.metric) || 0,
        base: Number(p.base) || 0,
        bonus: Number(p.bonus) || 0,
        total: Number(p.total) || 0,
        bonusNote: p.bonus_note || '',
        majors: (majorsByPick[p.id] || []).map(mj => ({
          event: mj.event_name,
          result: mj.result || '—',
          opponent: mj.opponent || '—',
          score: mj.score || '—',
          pts: Number(mj.pts) || 0,
          note: mj.note || '',
        })),
      }));
    } else if (cat === 'Country') {
      detailedData[cat] = catPicks.map(p => {
        const oly = olympicsByPick[p.id];
        return {
          owner: memberNameById[p.member_id],
          pick: p.pick,
          // null when there's no GDP figure, so Settings can rank it last like
          // update-country.js does (displays still fall back to 0).
          gdp: p.metric === null || p.metric === undefined ? null : Number(p.metric),
          base: Number(p.base) || 0,
          bonus: Number(p.bonus) || 0,
          total: Number(p.total) || 0,
          bonusNote: p.bonus_note || '',
          olympics: oly
            ? {
                rank: oly.medal_rank,
                gold: Number(oly.gold) || 0,
                silver: Number(oly.silver) || 0,
                bronze: Number(oly.bronze) || 0,
                total: Number(oly.total_medals) || 0,
                pts: Number(oly.pts) || 0,
                note: oly.note || '',
              }
            : { rank: null, gold: 0, silver: 0, bronze: 0, total: 0, pts: 0, note: '' },
        };
      });
    } else if (cat === 'Stock') {
      detailedData[cat] = catPicks.map(p => {
        const st = stockByPick[p.id];
        // stock_prices.pct_change is price only. Where dividends count, the
        // cron's picks.metric has the full return; the gap is the dividends.
        const pricePct = st ? Number(st.pct_change) : 0;
        const growth = st ? 1 + stockReturn(st.open_price, st.close_price) / 100 : 0;
        const dividends = countsDividends(season.year) && p.metric != null && growth > 0;
        return {
          owner: memberNameById[p.member_id],
          pick: p.pick,
          openPrice: st ? Number(st.open_price) : 0,
          closePrice: st ? Number(st.close_price) : 0,
          pctChange: dividends ? Number(p.metric) : pricePct,
          ...(dividends ? { dividendFactor: (1 + Number(p.metric) / 100) / growth } : {}),
          base: Number(p.base) || 0,
          total: Number(p.total) || 0,
          note: st?.note || '',
        };
      });
    }
  }

  // Assemble final season object
  // `members` is the GLOBAL roster — everyone who's
  // ever drafted, since that table is only ever upserted into, never
  // pruned (see handleFinalize in DraftTool.jsx). Fine for the
  // memberNameById lookups above, which just need any name a pick's
  // member_id could reference — but wrong for what this function hands
  // back as "this season's members": scope that to whoever actually has
  // a pick THIS season, so someone dropped from a later draft doesn't
  // keep reappearing in that season's member list, roster counts, etc.
  const seasonMemberIds = new Set(picks.map(p => p.member_id));
  const seasonMembers = members.filter(m => seasonMemberIds.has(m.id));
  return {
    year: season.year,
    name: season.name,
    draftDate: season.draft_date,
    memberCount: seasonMembers.length,
    members: seasonMembers.map(m => ({
      id: m.id,
      name: m.name,
      full: m.full_name,
    })),
    categories,
    detailedData,
    locks: season.locks || {},
    paywalls: season.paywalls || {},
    status: season.status,
  };
}
