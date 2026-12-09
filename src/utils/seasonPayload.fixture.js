// Raw rows in the shape both load paths hand over: PostgREST select('*')
// rows (multi-query fallback) or get_season_payload's to_jsonb() rows.
// Numerics are sometimes strings here on purpose — the shaper must coerce.
export const season = {
  year: 2026,
  name: "2026 Season",
  draft_date: "2026-02-13",
  status: "active",
  locks: { NFL: { base: true } },
  paywalls: { adam: { enabled: true, message: "pay up" } },
};

export const members = [
  { id: "adam", name: "Adam", full_name: "Adam A" },
  { id: "beth", name: "Beth", full_name: "Beth B" },
  { id: "carl", name: "Carl", full_name: "Carl C" }, // no 2026 picks
];

export const picks = [
  { id: 1, member_id: "adam", category: "NFL", pick: "Eagles", record: "12-5", metric: "0.706", base: "10", bonus: 2, total: 12, bonus_note: "WC win" },
  { id: 2, member_id: "beth", category: "NFL", pick: "Chiefs", record: null, metric: null, base: 8, bonus: 0, total: 8, bonus_note: null },
  { id: 3, member_id: "adam", category: "Actor", pick: "Actor A", metric: null, base: 7, bonus: 1, total: 8, bonus_note: "Oscar nom" },
  { id: 4, member_id: "beth", category: "Musician", pick: "Singer B", metric: 42, base: 9, bonus: 3, total: 12, bonus_note: "" },
  { id: 5, member_id: "adam", category: "Tennis", pick: "Player A", metric: 3, base: 11, bonus: 4, total: 15, bonus_note: "" },
  { id: 6, member_id: "beth", category: "Golf", pick: "Golfer B", metric: 1, base: 12, bonus: 0, total: 12, bonus_note: "" },
  { id: 7, member_id: "adam", category: "F1", pick: "Driver A", metric: 2, base: 11, bonus: 1, total: 12, bonus_note: "" },
  { id: 8, member_id: "adam", category: "Country", pick: "Norway", metric: "1.8", base: 6, bonus: 5, total: 11, bonus_note: "" },
  { id: 9, member_id: "beth", category: "Country", pick: "Narnia", metric: null, base: 1, bonus: 0, total: 1, bonus_note: null },
  { id: 10, member_id: "adam", category: "Stock", pick: "ACME", metric: 12.5, base: 10, bonus: 0, total: 10, bonus_note: "" },
  { id: 11, member_id: "beth", category: "Stock", pick: "NOPE", metric: null, base: 0, bonus: 0, total: 0, bonus_note: "" },
];

export const raw = {
  season,
  members,
  picks,
  sportRounds: [
    { pick_id: 1, round_name: "Wild Card", opponent: "Rams", result: "W", series: null, pts: 2, note: null, round_order: 1 },
    { pick_id: 1, round_name: "Divisional", opponent: null, result: null, series: "", pts: "0", note: "", round_order: 2 },
  ],
  filmEntries: [
    { id: 20, pick_id: 3, title: "Film One", release_date: "2026-05-01", box_office: "100.5", rotten_tom: 90, score: 4, note: null },
    { id: 21, pick_id: 3, title: "Film Two", release_date: null, box_office: null, rotten_tom: null, score: "3", note: "locked" },
  ],
  musicSongs: [
    { id: 30, pick_id: 4, title: "Song One", weeks: 10, num_one_weeks: 2, note: null },
    { id: 31, pick_id: 4, title: "Song Two", weeks: "4", num_one_weeks: null, note: "manual" },
  ],
  musicGrammys: [
    { pick_id: 4, category: "Record of the Year", result: "Won", entry: null, pts: 3, note: null },
  ],
  eventMajors: [
    { pick_id: 5, event_name: "French Open", result: "Champion", opponent: "X", score: "6-4 6-4", pts: 4, note: null, event_order: 1 },
    { pick_id: 5, event_name: "Wimbledon", result: null, opponent: null, score: null, pts: null, note: null, event_order: 2 },
    { pick_id: 7, event_name: "US GP", result: "3rd", opponent: null, score: null, pts: 1, note: "", event_order: 1 },
  ],
  countryOlympics: [
    { pick_id: 8, medal_rank: 1, gold: 16, silver: "8", bronze: 13, total_medals: 37, pts: 5, note: null },
  ],
  stockPrices: [
    { pick_id: 10, open_price: "100", close_price: 112.5, pct_change: "12.5", note: null },
  ],
};

