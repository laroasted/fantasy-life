import { CATEGORY_ORDER } from "../constants/categories";
import { isFieldLocked } from "./helpers";

// "Path to 1st": what one member needs to win the season, built from the
// same projections behind the Projected Final toggle. Pure functions, no
// fetching; rendered by components/PathToFirst.jsx. Methodology and limits:
// docs/projections-feature-plan.md, "Path to 1st".
//
// Two different kinds of uncertainty are kept apart on purpose:
//  - Base points: p10/p90 are a real simulated spread, so they give a range.
//  - Bonuses: update-projections.js puts each pick in ONE bracket slot, the
//    same in every simulation. p10/p90 carry no bonus risk at all, so a
//    projected bonus is listed as something still to be won, never as a
//    probability.

// Most a pick can end with, where the best result replaces earlier rounds.
const TOP_BONUS = { NFL: 10, MLB: 10, NBA: 10, NHL: 10, NCAAF: 10, NCAAB: 10, MLS: 10, Actor: 10, Actress: 10 };
const AO_WIN = 5; // Tennis majors stack on top of what's banked.

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const round1 = (v) => Math.round(v * 10) / 10;
const rss = (values) => Math.sqrt(values.reduce((s, v) => s + v * v, 0));

const isPlayed = (result) => {
  const r = String(result || "").trim();
  return r !== "" && r !== "-" && r !== "—" && !/^not yet played$/i.test(r);
};

// Points a team is already sure of once it has survived this round.
function guaranteedAfter(roundName) {
  const r = String(roundName || "");
  if (/conference champ|semifinal/i.test(r)) return 7;
  if (/divisional|quarterfinal/i.test(r)) return 5;
  if (/wild card|first round/i.test(r)) return 3;
  return 0;
}

/**
 * Whether this pick's bonus can still change, and what it's sure to end
 * with. NCAAF's field is read from results, not projections: title odds
 * still list teams that missed the playoff.
 */
function bonusStatus(cat, detailRow, detailRows) {
  if (cat === "Tennis") {
    const ao = ((detailRow && detailRow.majors) || []).find((m) => /australian open/i.test(m.event || ""));
    return { open: !!ao && !isPlayed(ao.result), contender: true, sure: 0 };
  }
  if (cat === "NFL" || cat === "NCAAF") {
    const isCfp = (r) => /^CFP|national champ/i.test(r.round || "");
    const all = (detailRow && detailRow.rounds) || [];
    const mine = cat === "NCAAF" ? all.filter(isCfp) : all;
    const last = mine.filter((r) => isPlayed(r.result)).pop();
    if (last) {
      if (!/^(won|bye)$/i.test(last.result)) return { open: false };
      // Won the final: nothing left to play.
      if (/super bowl|national champ/i.test(last.round || "")) return { open: false };
      return { open: true, contender: true, sure: guaranteedAfter(last.round) };
    }
    if (cat === "NCAAF" && (detailRows || []).some((d) => (d.rounds || []).some(isCfp))) return { open: false };
  }
  return { open: true, contender: false, sure: 0 };
}

/** One member's season, category by category. */
function buildOutlook(member, seasonData) {
  const cats = seasonData.categories || {};
  const detail = seasonData.detailedData || {};
  const projections = seasonData.projections || {};
  const out = {
    id: member.id, name: member.name, now: 0, projected: 0,
    chances: [], extra: 0, atRisk: 0,
  };
  const ups = [], downs = [];

  CATEGORY_ORDER.forEach((cat) => {
    const entry = (cats[cat] || []).find((x) => x.owner === member.name);
    if (!entry) return;
    out.now += entry.total;
    const proj = (projections[cat] || {})[member.name];
    if (!proj) { out.projected += entry.total; return; }
    out.projected += proj.projectedTotal;
    if (proj.p90 !== null && proj.p90 !== undefined) ups.push(Math.max(0, proj.p90 - proj.projectedTotal));
    if (proj.p10 !== null && proj.p10 !== undefined) downs.push(Math.max(0, proj.projectedTotal - proj.p10));

    if (isFieldLocked(seasonData, cat, member.name, "bonus")) return;
    const rows = detail[cat] || [];
    const status = bonusStatus(cat, rows.find((d) => d.owner === member.name), rows);
    if (!status.open) return;

    const banked = num(entry.bonus);
    const projectedBonus = Math.max(banked, num(proj.projectedBonusEv));
    const projectedAdd = round1(projectedBonus - banked);
    // Without a projected bonus, only list picks known to still be playing.
    // Otherwise a 4-11 NFL team would show up as "+10 if they win it all".
    if (projectedAdd <= 0 && !status.contender) return;
    const top = cat === "Tennis" ? banked + AO_WIN : TOP_BONUS[cat];
    const extra = top === undefined ? 0 : round1(Math.max(0, top - projectedBonus));
    const atRisk = round1(Math.max(0, projectedBonus - Math.max(banked, status.sure)));
    if (projectedAdd <= 0 && extra <= 0) return;

    out.extra += extra;
    out.atRisk += atRisk;
    out.chances.push({ category: cat, pick: entry.pick, projectedAdd, extra, atRisk, note: projectedAdd > 0 ? proj.note : null });
  });

  // Independent swings partly cancel out, so combine them as a root sum of
  // squares instead of assuming every category breaks the same way at once.
  out.swingUp = rss(ups);
  out.swingDown = rss(downs);
  return out;
}

/**
 * How `chaser` could catch `leader`, on projected points.
 *  close      ordinary base-point swings cover the gap
 *  own_upside the chaser's picks beating their projections covers it
 *  needs_help it also takes the leader's projected bonuses missing
 *  long_shot  not even all of that
 */
export function classifyChase(chaser, leader) {
  const gap = leader.projected - chaser.projected;
  if (gap <= rss([chaser.swingUp, leader.swingDown])) return "close";
  const own = chaser.extra + chaser.swingUp;
  if (gap <= own) return "own_upside";
  if (gap <= own + leader.atRisk + leader.swingDown) return "needs_help";
  return "long_shot";
}

/**
 * Full path for one member, or null when there's nothing to compare
 * (no projections, unknown member, or a one-person season).
 *
 * `target` is the projected winner, or the projected runner-up when the
 * member IS the projected winner (isLeader).
 */
export function buildPathToFirst(seasonData, memberId) {
  if (!seasonData || Object.keys(seasonData.projections || {}).length === 0) return null;
  const outlooks = (seasonData.members || []).map((m) => buildOutlook(m, seasonData))
    .sort((a, b) => b.projected - a.projected);
  const me = outlooks.find((o) => o.id === memberId);
  if (!me || outlooks.length < 2) return null;

  // An exact projected tie for first counts as leading for either member.
  const isLeader = me.projected >= outlooks[0].projected;
  const target = outlooks.find((o) => o !== me);
  const leader = isLeader ? me : target;
  const chasers = outlooks.filter((o) => o !== leader)
    .map((o) => ({ id: o.id, name: o.name, chase: classifyChase(o, leader) }));

  const extra = me.extra + me.swingUp;
  const help = target.atRisk + target.swingDown;
  // Compare the rounded totals the scoreboard shows, so the gap always
  // matches what a reader gets by subtracting them.
  const projectedGap = Math.round(target.projected) - Math.round(me.projected);
  return {
    me, target, isLeader,
    currentGap: round1(target.now - me.now),
    projectedGap,
    projectedRank: outlooks.filter((o) => o.projected > me.projected).length + 1,
    chase: isLeader ? null : classifyChase(me, leader),
    alsoToPass: isLeader ? [] : outlooks.filter((o) => o !== target && o.projected > me.projected).map((o) => ({ id: o.id, name: o.name })),
    threats: isLeader ? chasers.filter((c) => c.chase !== "long_shot") : [],
    shortfall: isLeader ? 0 : Math.max(0, Math.ceil(target.projected - me.projected - extra - help)),
  };
}

/** Next bonus-scoring event per category, from calendar_events rows. */
export function nextBonusEvents(rows, todayStr) {
  const out = {};
  (rows || []).filter((e) => e.is_bonus_eligible && e.event_date >= todayStr)
    .slice().sort((a, b) => a.event_date.localeCompare(b.event_date))
    .forEach((e) => {
      (e.category === "Film" ? ["Actor", "Actress"] : [e.category]).forEach((cat) => {
        if (!out[cat]) out[cat] = { title: e.title, date: e.event_date };
      });
    });
  return out;
}
