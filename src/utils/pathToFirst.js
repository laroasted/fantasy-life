import { CATEGORY_ORDER } from "../constants/categories";
import { isFieldLocked } from "./helpers";

// "What do I need?": the real-world results that would put a member first,
// e.g. "Seahawks reach the NFC title game, Notre Dame out before the
// semifinal". Pure functions, no fetching; rendered by
// components/PathToFirst.jsx. Methodology and limits:
// docs/projections-feature-plan.md, "Path to 1st".

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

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

// Conference by the abbreviation that starts an NFL pick ("SEA Seahawks").
const NFC = new Set(["ARI", "ATL", "CAR", "CHI", "DAL", "DET", "GB", "LAR", "MIN", "NO", "NYG", "PHI", "SEA", "SF", "TB", "WAS", "WSH"]);
const AFC = new Set(["BAL", "BUF", "CIN", "CLE", "DEN", "HOU", "IND", "JAC", "JAX", "KC", "LAC", "LV", "MIA", "NE", "NYJ", "PIT", "TEN"]);
export function nflConference(pick) {
  const abbr = String(pick || "").split(" ")[0];
  return NFC.has(abbr) ? "NFC" : AFC.has(abbr) ? "AFC" : null;
}

const reach = (what) => ({ need: `Reach ${what}`, miss: `Out before ${what}` });
const win = (what) => ({ need: `Win ${what}`, miss: `Don't win ${what}` });

/**
 * Every way a pick's bonus can still end, worst first. `cost` is how many
 * coin flips it takes to get there: one per round still to win. It only
 * ranks paths against each other and is never shown, because it is not a
 * real probability. `when` finds the calendar event that
 * decides it: reaching a round is settled by the round before.
 */
function outcomes(cat, entry, proj, status) {
  const banked = num(entry.bonus);
  const projected = Math.max(banked, num(proj.projectedBonusEv));
  const isProjected = projected > banked;

  if (cat === "NFL") {
    // No projected berth and no playoff result: treat as out.
    if (!isProjected && !status.contender) return null;
    const conf = nflConference(entry.pick);
    const rounds = [
      { value: 2, need: "Make the playoffs", miss: "Miss the playoffs", when: /regular season ends/i },
      { value: 3, ...reach("the divisional round"), when: /wild card/i },
      { value: 5, ...reach(`the ${conf || "conference"} title game`), when: /divisional/i },
      { value: 7, ...reach("the Super Bowl"), when: /conference champ/i },
      { value: 10, ...win("the Super Bowl"), when: /super bowl/i },
    ].filter((r) => r.value > status.sure);
    // Already in the playoffs: a full flip per round. Otherwise the berth
    // itself is a small extra step for a team projected to make it.
    return [{ value: status.sure, cost: 0 }, ...rounds.map((r, i) => ({ ...r, cost: status.sure ? i + 1 : i + 0.3 }))];
  }
  if (cat === "NCAAF") {
    if (!isProjected && !status.contender) return null;
    const rounds = [
      { value: 3, ...reach("the quarterfinal"), when: /first round/i },
      { value: 5, ...reach("the semifinal"), when: /quarterfinal/i },
      { value: 7, ...reach("the title game"), when: /semifinal/i },
      { value: 10, ...win("the national title"), when: /national champ/i },
    ].filter((r) => r.value > Math.max(banked, status.sure));
    return [{ value: Math.max(banked, status.sure), cost: 0 }, ...rounds.map((r, i) => ({ ...r, cost: i + 1 }))];
  }
  if (cat === "Tennis") {
    // Five wins to reach a semifinal, but nowhere near even ones for a top
    // seed, so start from ranking: base points are the rank among picks.
    const start = isProjected ? 1 : entry.base >= 10 ? 2 : 4;
    // The calendar has no semifinal date, so only the title gets one.
    return [
      { value: banked, cost: 0 },
      { value: banked + 2, ...reach("the Aus Open semis"), cost: start },
      { value: banked + 3, ...reach("the Aus Open final"), cost: start + 1 },
      { value: banked + 5, ...win("the Aus Open"), cost: start + 2, when: /australian open final/i },
    ];
  }
  if (cat === "Actor" || cat === "Actress") {
    if (!isProjected) return null;
    const award = win(`Best ${cat}`);
    return [
      { value: banked, cost: 0 },
      { value: 3, need: "Get an Oscar nomination", miss: "No Oscar nomination", cost: 0.5, when: /nominations/i },
      { value: 10, ...award, cost: projected >= 10 ? 1.5 : 3, when: /academy awards/i },
    ].filter((o, i) => i === 0 || o.value > banked);
  }
  if (!isProjected) return null;
  // Grammys and anything else: the projected awards, won one at a time.
  const labels = String(proj.note || "").split(/,\s*(?=Projected)/).map((l) => l.replace(/^Projected to /i, "").trim()).filter(Boolean);
  const add = projected - banked;
  const count = labels.length > 1 && Number.isInteger(add / labels.length) ? labels.length : 1;
  return [{ value: banked, cost: 0 }].concat(Array.from({ length: count }, (_, i) => {
    const all = i === count - 1;
    // One award: "X". The first of several: "X or Y". All of them: "X and Y".
    const what = labels.map((l) => l.replace(/^win /i, "")).join(i === 0 && !all ? " or " : " and ");
    const some = i === 0 || all ? "" : `${i + 1} of `;
    return {
      value: banked + (add / count) * (i + 1), cost: i + 1, when: /grammy/i,
      need: labels.length ? `Win ${some}${what}` : "Hit the projected bonus",
      miss: labels.length ? `Don't win ${all && count > 1 ? "all of " : some}${what}` : "Miss the projected bonus",
    };
  }));
}

/** One member: fixed points, plus the picks whose bonus is still open. */
function buildSeason(member, seasonData) {
  const cats = seasonData.categories || {};
  const detail = seasonData.detailedData || {};
  const projections = seasonData.projections || {};
  const out = { id: member.id, name: member.name, now: 0, projected: 0, fixed: 0, open: [], swing: 0, downSwing: 0 };
  const ups = [];
  const downs = [];
  CATEGORY_ORDER.forEach((cat) => {
    const entry = (cats[cat] || []).find((x) => x.owner === member.name);
    if (!entry) return;
    out.now += entry.total;
    const proj = (projections[cat] || {})[member.name];
    if (!proj) { out.projected += entry.total; out.fixed += entry.total; return; }
    out.projected += proj.projectedTotal;
    out.fixed += num(proj.projectedBase);
    // p90/p10 are real simulated spreads for base points (bonuses are
    // fixed in every simulation), so they say how far a good or bad run
    // could go — used for MY OWN upside ("beat projection by X+") and a
    // RIVAL's downside (a rival can fall short of their own projection,
    // not just mine beat it) respectively. Both real Monte Carlo output,
    // never an invented trend.
    if (proj.p90 !== null && proj.p90 !== undefined) ups.push(Math.max(0, proj.p90 - proj.projectedTotal));
    if (proj.p10 !== null && proj.p10 !== undefined) downs.push(Math.max(0, proj.projectedTotal - proj.p10));

    const rows = detail[cat] || [];
    const status = isFieldLocked(seasonData, cat, member.name, "bonus") ? { open: false }
      : bonusStatus(cat, rows.find((d) => d.owner === member.name), rows);
    const options = status.open ? outcomes(cat, entry, proj, status) : null;
    if (!options || options.length < 2) { out.fixed += num(entry.bonus); return; }
    // Where the projection puts this pick: the best outcome it covers.
    const projectedBonus = Math.max(num(entry.bonus), num(proj.projectedBonusEv));
    let projectedIdx = 0;
    options.forEach((o, i) => { if (o.value <= projectedBonus) projectedIdx = i; });
    out.open.push({ category: cat, pick: entry.pick, options, projectedIdx });
  });
  // Separate categories partly cancel out: root sum of squares, not a sum.
  out.swing = Math.floor(Math.sqrt(ups.reduce((sum, v) => sum + v * v, 0)));
  out.downSwing = Math.floor(Math.sqrt(downs.reduce((sum, v) => sum + v * v, 0)));
  return out;
}

// Listing one more result makes a path harder to follow, so it costs a bit.
const PER_RESULT = 0.75;
// More than this stops being a path and turns into a wish list.
const MAX_RESULTS = 6;
// Extra base points: from a coin flip for one up to about 1 in 10 for the
// whole p90/p10 swing. Same formula both directions — beating your own
// projection by `extra` and a rival falling short of theirs by `extra`
// are the two tails of the same simulated spread.
const baseCost = (extra, swing) => (extra === 0 ? 0 : 1 + 2.3 * (extra / swing) + PER_RESULT);
const MARGIN = 0.5; // smallest real gap in this league's scoring
// Cost of a pick NOT getting to an outcome that takes `c` flips.
const missCost = (c) => -Math.log2(1 - Math.pow(2, -Math.max(c, 0.3)));

const product = (lists) => lists.reduce((acc, list) => acc.flatMap((a) => list.map((x) => [...a, x])), [[]]);
const range = (n) => Array.from({ length: n }, (_, i) => i);

/**
 * The best a rival's pick can still do once mine finishes at `value`: one
 * champion per event, and one Super Bowl team per conference.
 */
function rivalLimit(cat, mine, value, theirs) {
  if (cat === "NFL" && value >= 7) {
    const conf = nflConference(mine.pick);
    if (conf && conf === nflConference(theirs.pick)) return 5;
  }
  if (cat === "Tennis") {
    const best = mine.options[mine.options.length - 1].value;
    return value === best ? theirs.options[0].value + 3 : Infinity;
  }
  if (value >= 10 && cat !== "Musician") return cat === "Actor" || cat === "Actress" ? 3 : 7;
  return Infinity;
}

/** The simplest path to each finish in `places`, as { [place]: path }. */
function solve(me, rivals, places, blocked) {
  const isBlocked = (owner, cat, idx, kind) => blocked.some((b) => b.owner === owner && b.category === cat
    && b.kind === kind && (kind === "need" ? idx >= b.idx : idx < b.idx));

  const mine = product(me.open.map((p) => range(p.options.length).filter((i) => !isBlocked(me.id, p.category, i, "need"))))
    .flatMap((idx) => range(me.swing + 1).filter((extra) => !isBlocked(me.id, "base", extra, "need")).map((extra) => ({
      idx, extra,
      total: me.fixed + extra + idx.reduce((s, i, n) => s + me.open[n].options[i].value, 0),
      cost: idx.reduce((s, i, n) => s + (i > 0 ? me.open[n].options[i].cost + PER_RESULT : 0), baseCost(extra, me.swing)),
    }))).sort((a, b) => a.cost - b.cost || b.total - a.total);

  // Each rival's possible slips from their projection, cheapest first.
  // Bonus categories can slip pick by pick (below); base points can slip
  // too — a rival's still-live categories (an in-season NBA/NHL team, an
  // unreleased Actor/Actress film) have real simulated downside, same
  // p10 the scoreboard's own spread comes from, not just upside for me.
  // baseIdx counts DOWN from r.downSwing (0 = the worst modeled slip) so
  // it sorts the same direction isBlocked's generic "miss" rule expects.
  const slips = rivals.map((r) => product(r.open.map((p) => range(p.projectedIdx + 1)
    .filter((i) => i === p.projectedIdx || !isBlocked(r.id, p.category, i, "miss"))))
    .flatMap((idx) => range(r.downSwing + 1)
      .filter((baseIdx) => baseIdx === r.downSwing || !isBlocked(r.id, "base", baseIdx, "miss"))
      .map((baseIdx) => {
        const extra = r.downSwing - baseIdx;
        return {
          idx, baseIdx,
          count: idx.filter((i, n) => i < r.open[n].projectedIdx).length + (extra > 0 ? 1 : 0),
          cost: idx.reduce((s, i, n) => {
            const p = r.open[n];
            return s + (i < p.projectedIdx ? missCost(p.options[i + 1].cost) + PER_RESULT : 0);
          }, 0) + (extra > 0 ? baseCost(extra, r.downSwing) + PER_RESULT : 0),
        };
      })).sort((a, b) => a.cost - b.cost));

  const best = {};
  for (const m of mine) {
    if (places.every((place) => best[place] && m.cost >= best[place].cost)) break;
    const count = m.idx.filter((i) => i > 0).length + (m.extra > 0 ? 1 : 0);
    if (count > MAX_RESULTS) continue;
    const results = rivals.map((r, ri) => {
      const limits = r.open.map((p) => {
        const n = me.open.findIndex((x) => x.category === p.category);
        return n < 0 ? Infinity : rivalLimit(p.category, me.open[n], me.open[n].options[m.idx[n]].value, p);
      });
      const slip = slips[ri].find((s) => (r.fixed - (r.downSwing - s.baseIdx)) + s.idx.reduce((sum, i, n) =>
        sum + Math.min(r.open[n].options[i].value, Math.max(limits[n], r.open[n].options[0].value)), 0) <= m.total - MARGIN);
      return { r, slip, limits, cost: slip ? slip.cost : Infinity };
    });
    results.sort((a, b) => a.cost - b.cost);
    places.forEach((place) => {
      // Finishing `place`th means the hardest place-1 rivals can stay ahead.
      const passed = results.slice(0, rivals.length - (place - 1));
      const cost = m.cost + passed.reduce((s, x) => s + x.cost, 0);
      if (cost >= (best[place] ? best[place].cost : Infinity)) return;
      if (count + passed.reduce((s, x) => s + x.slip.count, 0) > MAX_RESULTS) return;
      best[place] = { cost, m, passed };
    });
  }
  const out = {};
  Object.keys(best).forEach((place) => { out[place] = describe(me, best[place]); });
  return out;
}

/** A solution as a list of results in plain words. */
function describe(me, best) {
  const results = [];
  me.open.forEach((p, n) => {
    const i = best.m.idx[n];
    if (i > 0) results.push({ kind: "need", owner: me.id, ownerName: me.name, category: p.category, pick: p.pick, idx: i, text: p.options[i].need, when: p.options[i].when, cost: p.options[i].cost });
  });
  if (best.m.extra > 0) {
    results.push({ kind: "need", owner: me.id, ownerName: me.name, category: "base", pick: "Base points", idx: best.m.extra, text: `Beat projection by ${best.m.extra}+`, cost: baseCost(best.m.extra, me.swing) });
  }
  best.passed.forEach(({ r, slip, limits }) => {
    r.open.forEach((p, n) => {
      const i = slip.idx[n];
      // Skip anything my own result already rules out.
      if (i < p.projectedIdx && p.options[i + 1].value <= limits[n]) {
        results.push({ kind: "miss", owner: r.id, ownerName: r.name, category: p.category, pick: p.pick, idx: i + 1, text: p.options[i + 1].miss, when: p.options[i + 1].when, cost: missCost(p.options[i + 1].cost) });
      }
    });
    const extra = r.downSwing - slip.baseIdx;
    if (extra > 0) {
      // idx stored as baseIdx+1, not baseIdx itself, so a later
      // alternatives() block (isBlocked's generic "miss" rule: candidate
      // < b.idx) excludes this exact slip too, not just a worse one —
      // baseIdx can legitimately be 0 (the most severe modeled slip),
      // where blocking only "worse than 0" would exclude nothing at all.
      results.push({ kind: "miss", owner: r.id, ownerName: r.name, category: "base", pick: "Base points", idx: slip.baseIdx + 1, text: `Falls short of projection by ${extra}+`, cost: baseCost(extra, r.downSwing) });
    }
  });
  return { cost: best.cost, results };
}

const signature = (path) => path.results.map((r) => `${r.owner}|${r.category}|${r.kind}|${r.idx}`).sort().join(";");

/** Up to two more ways there, for when part of the simplest path fails. */
function alternatives(me, rivals, place, first) {
  const seen = new Set([signature(first)]);
  const others = [];
  first.results.forEach((r) => {
    const alt = solve(me, rivals, [place], [r])[place];
    if (alt && !seen.has(signature(alt))) { seen.add(signature(alt)); others.push(alt); }
  });
  return others.sort((a, b) => a.cost - b.cost).slice(0, 2);
}

/**
 * What it takes for one member to finish first, or null when there's
 * nothing to work from (no projections, unknown member, nobody else).
 *
 * A path stands on its own: the member's unlisted picks add nothing beyond
 * what's already banked, while rivals' unlisted picks land as projected.
 * Base points land as projected for everyone unless listed.
 *  place   best finish within MAX_RESULTS results (1 if there's a path to it)
 *  paths   [{ results }], simplest first. An empty `results` list means
 *          they get there without needing anything more.
 *  threat  for that empty case: the rival with the simplest way past them
 */
export function buildPathToFirst(seasonData, memberId) {
  if (!seasonData || Object.keys(seasonData.projections || {}).length === 0) return null;
  const all = (seasonData.members || []).map((m) => buildSeason(m, seasonData));
  const me = all.find((o) => o.id === memberId);
  if (!me || all.length < 2) return null;
  const rivals = all.filter((o) => o !== me).sort((a, b) => b.projected - a.projected);

  const places = range(all.length).map((i) => i + 1);
  const solved = solve(me, rivals, places, []);
  const place = places.find((n) => solved[n]); // last place always has an (empty) path
  const paths = [solved[place], ...alternatives(me, rivals, place, solved[place])];

  let threat = null;
  if (place === 1 && paths[0].results.length === 0) {
    rivals.forEach((r) => {
      if (((seasonData.paywalls || {})[r.id] || {}).enabled) return;
      const path = solve(r, all.filter((o) => o !== r), [1], [])[1];
      if (path && (!threat || path.cost < threat.cost)) threat = { id: r.id, name: r.name, cost: path.cost, results: path.results };
    });
  }
  return {
    me: { id: me.id, name: me.name },
    target: { id: rivals[0].id, name: rivals[0].name },
    // Rounded like the scoreboard's Projected Final, so it matches what a
    // reader gets by subtracting the two totals. Negative means ahead.
    projectedGap: Math.round(rivals[0].projected) - Math.round(me.projected),
    place, paths, threat,
  };
}

/** Date of the calendar event that settles a result, if there is one. */
export function resultDate(result, events) {
  const cat = result.category === "Actor" || result.category === "Actress" ? "Film" : result.category;
  const hit = (events || []).find((e) => e.category === cat && result.when && result.when.test(e.title));
  return hit ? hit.event_date : null;
}
