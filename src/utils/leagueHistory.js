// All-time standings and records, worked out from finished seasons' picks.
import { supabasePublic } from "./storage";

const round = (n) => Math.round(n * 100) / 100;

// [{ value, ... }] → every entry sharing the best value ("max" or "min").
function best(entries, pick) {
  if (!entries.length) return null;
  const value = Math[pick](...entries.map((e) => e.value));
  return { value, holders: entries.filter((e) => e.value === value) };
}

export function buildLeagueHistory(picks, memberNames) {
  const byYear = new Map();
  (picks || []).forEach((p) => {
    if (!byYear.has(p.season_year)) byYear.set(p.season_year, []);
    byYear.get(p.season_year).push(p);
  });
  const name = (id) => memberNames[id] || id;

  const seasons = [...byYear.entries()].sort((a, b) => b[0] - a[0]).map(([year, rows]) => {
    const totals = {}, wins = {}, tops = {};
    rows.forEach((r) => {
      const t = Number(r.total) || 0;
      totals[r.member_id] = round((totals[r.member_id] || 0) + t);
      tops[r.category] = Math.max(tops[r.category] ?? -Infinity, t);
    });
    rows.forEach((r) => { if ((Number(r.total) || 0) === tops[r.category]) wins[r.member_id] = (wins[r.member_id] || 0) + 1; });
    const sorted = Object.entries(totals).sort((a, b) => b[1] - a[1] || name(a[0]).localeCompare(name(b[0])));
    // Same competition ranking as the Scoreboard: 1, 2, 2, 4.
    const standings = sorted.map(([id, points]) => ({
      id, name: name(id), points, wins: wins[id] || 0, rank: sorted.findIndex((s) => s[1] === points) + 1,
    }));
    return { year, standings, champions: standings.filter((s) => s.rank === 1) };
  });

  const members = {};
  seasons.forEach((s) => s.standings.forEach((m) => {
    const e = (members[m.id] = members[m.id] || { id: m.id, name: m.name, titles: [], ranks: [], points: 0, wins: 0 });
    if (m.rank === 1) e.titles.push(s.year);
    e.ranks.push(m.rank);
    e.points += m.points;
    e.wins += m.wins;
  }));
  const allTime = Object.values(members).map((m) => ({
    id: m.id, name: m.name, titles: m.titles, seasons: m.ranks.length, wins: m.wins, bestFinish: Math.min(...m.ranks),
    avgFinish: m.ranks.reduce((a, b) => a + b, 0) / m.ranks.length, avgPoints: m.points / m.ranks.length,
  })).sort((a, b) => b.titles.length - a.titles.length || a.avgFinish - b.avgFinish || b.avgPoints - a.avgPoints || a.name.localeCompare(b.name));

  const finishes = seasons.flatMap((s) => s.standings.map((m) => ({ ...m, year: s.year })));
  const margins = seasons.filter((s) => s.standings.length > 1).map((s) => ({
    year: s.year, name: s.champions.map((c) => c.name).join(" and "), id: s.champions[0].id,
    value: round(s.standings[0].points - s.standings[1].points),
  }));
  const pickRows = (picks || []).map((p) => ({ year: p.season_year, id: p.member_id, name: name(p.member_id), category: p.category, pick: p.pick, value: Number(p.total) || 0 }));
  const records = {
    highest: best(finishes.map((f) => ({ ...f, value: f.points })), "max"),
    lowest: best(finishes.map((f) => ({ ...f, value: f.points })), "min"),
    biggestMargin: best(margins, "max"),
    closest: best(margins, "min"),
    mostWins: best(finishes.map((f) => ({ ...f, value: f.wins })), "max"),
    bestPick: best(pickRows, "max"),
  };
  return { seasons, allTime, records };
}

// One request per season: a single one would hit Supabase's 1,000-row limit
// in a few years. Any failed read fails the lot, so titles are never missing.
export async function fetchLeagueHistory() {
  const read = async (query) => {
    const { data, error } = await query;
    if (error) throw new Error(error.message);
    return data || [];
  };
  const [years, members] = await Promise.all([
    read(supabasePublic.from("seasons").select("year").eq("status", "archived")),
    read(supabasePublic.from("members").select("id, name")),
  ]);
  const picks = await Promise.all(years.map(({ year }) =>
    read(supabasePublic.from("picks").select("season_year, member_id, category, pick, total").eq("season_year", year))));
  return buildLeagueHistory(picks.flat(), Object.fromEntries(members.map((m) => [m.id, m.name])));
}
