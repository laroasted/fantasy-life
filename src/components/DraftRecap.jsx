// Fantasy Life Hub — Draft Recap
// Shows the snake draft order with live scores from Supabase.
// Three sub-views: Draft Order, Member Report Card, Category Breakdown.
//
// Draft board data is read from the `draft_board` JSONB column on the
// `seasons` table. DraftTool.jsx's finalize flow writes that column itself
// for whatever year the commissioner types in — nothing here needs a yearly
// code change for a new season to work.

import { useState, useEffect, useMemo, useCallback, useRef } from "react";
import { Download, ClipboardList, AlertTriangle, ScrollText, IdCard, BarChart3, Gem, ChevronDown, ChevronRight } from "lucide-react";
import { Badge, Skeleton } from "./Badges";
import StatusCard from "./StatusCard";
import { supabasePublic, storageGet, storageSet, STORAGE_KEYS } from "../utils/storage";
import { theme, cardStyle, space, type } from "../constants/theme";
import { MEMBER_COLORS } from "../constants/members";
import { track, EVENTS } from "../utils/analytics";
import { buildDraftCsv, saveFile } from "../utils/draftExport";

// ═══════════════════════════════════════════════════════════════════
// HARDCODED FALLBACK — only used if seasons.draft_board is null AND the
// load() fetch itself failed with nothing cached locally either (see
// load() below). This is NOT meant to be extended every year — nobody
// can predict a future draft's actual order in advance, so there is
// nothing to "add" here for 2027+. The real fallback path for any other
// year is Supabase (already year-keyed everywhere) falling back to the
// per-year localStorage cache load() maintains. Only touch this object
// to pre-seed a specific year's board for a known reason, not as routine
// yearly maintenance.
// ═══════════════════════════════════════════════════════════════════

const FALLBACK_BOARDS = {
  2026: {
    memberOrder: ["jordan","jack","larosa","marsh","alan","dhruv","danny","mike","auzy","adam","evan","scott"],
    board: {
      jordan: ["Tennis","Golf","NFL","F1","NCAAF","MLB","MLS","NCAAB","Musician","Actor","NBA","Actress","NHL","Stock","Country"],
      jack:   ["Golf","NHL","MLS","NBA","Actress","F1","Actor","Tennis","MLB","NCAAF","Musician","Country","NFL","NCAAB","Stock"],
      larosa: ["Tennis","NBA","NHL","NFL","F1","NCAAF","NCAAB","Golf","MLS","Musician","Country","Actor","Actress","Stock","MLB"],
      marsh:  ["Golf","NBA","NFL","Tennis","NCAAF","Actress","NCAAB","MLB","Actor","NHL","MLS","Musician","Country","F1","Stock"],
      alan:   ["F1","NBA","NCAAB","MLB","Musician","Actor","NFL","Actress","NCAAF","Tennis","NHL","Country","MLS","Stock","Golf"],
      dhruv:  ["Golf","NCAAF","NCAAB","NFL","NHL","MLB","Musician","Actor","Actress","Country","Tennis","MLS","F1","Stock","NBA"],
      danny:  ["Tennis","NHL","NFL","F1","NCAAB","Musician","NCAAF","MLB","NBA","MLS","Golf","Actor","Actress","Stock","Country"],
      mike:   ["Musician","NCAAF","Golf","MLB","Actor","MLS","Actress","Tennis","Country","NBA","NCAAB","NFL","NHL","Stock","F1"],
      auzy:   ["MLB","F1","MLS","NFL","Country","NHL","Golf","NBA","Actor","Actress","NCAAF","Musician","NCAAB","Tennis","Stock"],
      adam:   ["NBA","MLS","NCAAF","NCAAB","Tennis","NHL","Golf","Country","F1","Musician","Actor","NFL","MLB","Actress","Stock"],
      evan:   ["Tennis","Actress","MLB","NBA","Golf","Actor","NFL","NCAAB","F1","NHL","Musician","NCAAF","MLS","Country","Stock"],
      scott:  ["NFL","NCAAB","Musician","F1","NBA","Actor","NHL","MLB","Actress","Golf","Country","MLS","Stock","Tennis","NCAAF"],
    },
  },
};
 
const ALL_CATS = ["NFL","NBA","MLB","NHL","NCAAF","NCAAB","Tennis","Golf","F1","MLS","Actor","Actress","Musician","Country","Stock"];
const CAT_ICONS = { NFL:"🏈", NBA:"🏀", MLB:"⚾", NHL:"🏒", NCAAF:"🏟️", NCAAB:"🎓", Tennis:"🎾", Golf:"⛳", F1:"🏎️", MLS:"⚽", Actor:"🎬", Actress:"💫", Musician:"🎵", Country:"🌍", Stock:"📈" };
 
// ═══════════════════════════════════════════════════════════════════
// HELPERS
// ═══════════════════════════════════════════════════════════════════
 
function buildSnakeOrder(draftBoard) {
  const { memberOrder, board } = draftBoard;
  const numMembers = memberOrder.length;
  const numRounds = board[memberOrder[0]].length;
  const picks = [];
  let pickNum = 1;
  for (let r = 0; r < numRounds; r++) {
    const fwd = r % 2 === 0;
    for (let i = 0; i < numMembers; i++) {
      const mIdx = fwd ? i : numMembers - 1 - i;
      const mid = memberOrder[mIdx];
      const cat = board[mid][r];
      picks.push({ pickNum, round: r + 1, memberId: mid, category: cat });
      pickNum++;
    }
  }
  return picks;
}
 
function buildRoundLookup(draftBoard) {
  const lookup = {};
  const { memberOrder, board } = draftBoard;
  memberOrder.forEach(mid => {
    lookup[mid] = {};
    board[mid].forEach((cat, i) => { lookup[mid][cat] = i + 1; });
  });
  return lookup;
}
 
function getPointsColor(pts) {
  if (pts === null || pts === undefined) return theme.dim;
  if (pts >= 15) return "#22c55e";
  if (pts >= 10) return "#4ade80";
  if (pts >= 6) return "#facc15";
  if (pts >= 3) return "#fb923c";
  return "#ef4444";
}
 
const ROUND_COLORS = [
  "", "#22c55e","#3bdb72","#5ee89a","#86efac","#bef264",
  "#facc15","#fbbf24","#fb923c","#f97316","#ef4444",
  "#dc2626","#b91c1c","#991b1b","#7c3aed","#6d28d9"
];
 
// ═══════════════════════════════════════════════════════════════════
// COMPONENT
// ═══════════════════════════════════════════════════════════════════
 
export default function DraftRecap({ seasonYear = new Date().getFullYear(), isCommissioner }) {
  const [view, setView] = useState("draft");
  const [selMember, setSelMember] = useState(null);
  const [selCat, setSelCat] = useState("NFL");
  const [filterRound, setFilterRound] = useState("All");
  const [expandedRounds, setExpandedRounds] = useState(() => new Set());
  const [picks, setPicks] = useState([]);
  const [members, setMembers] = useState([]);
  const [draftBoard, setDraftBoard] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [isStale, setIsStale] = useState(false);
  const requestIdRef = useRef(0);

  // ── Fetch draft board, picks, and members from Supabase ──
  // Falls back to a cached {picks, members} snapshot (and, failing that,
  // FALLBACK_BOARDS for the draft structure itself) on a Supabase error,
  // the same way App.jsx's loadSeason() and Calendar.jsx already do — this
  // used to just throw and leave the whole tab blank on any hiccup, with
  // FALLBACK_BOARDS sitting there unused for exactly this purpose.
  // load() takes no arguments and tracks its own request id so a manual
  // retry button can call it directly (onClick={load}) without React's
  // SyntheticEvent landing in a cancellation param — see the matching
  // comment in Trends.jsx's load() for why the previous isCancelled-callback
  // version broke on exactly that call pattern.
  const load = useCallback(async () => {
    const myRequestId = ++requestIdRef.current;
    const stillCurrent = () => requestIdRef.current === myRequestId;
    setLoading(true);
    setError(null);
    const cacheKey = `${STORAGE_KEYS.DRAFT_RECAP_PREFIX}-${seasonYear}`;
    try {
      const [
        { data: seasonData, error: sErr },
        { data: pickData, error: pErr },
        { data: memberData, error: mErr },
      ] = await Promise.all([
        supabasePublic.from("seasons").select("draft_board").eq("year", seasonYear).single(),
        supabasePublic.from("picks").select("member_id, category, pick, total").eq("season_year", seasonYear),
        supabasePublic.from("members").select("id, name, color"),
      ]);
      if (sErr) console.warn("DraftRecap: couldn't load draft_board, using hardcoded fallback if available:", sErr.message);
      const board = seasonData?.draft_board || FALLBACK_BOARDS[seasonYear] || null;

      if (pErr || mErr) {
        console.warn("DraftRecap: Supabase fetch failed, trying cached picks/members...", (pErr || mErr).message);
        let cached = null;
        try {
          const r = await storageGet(cacheKey);
          if (r && r.value) cached = JSON.parse(r.value);
        } catch (e) { console.error("DraftRecap: failed to read cache:", e); }
        track(EVENTS.DATA_FALLBACK_USED, {
          surface: "recap",
          fallback_level: (cached && (board || cached.board)) ? "local" : "none",
          reason: "supabase_fetch_failed",
        });
        if (!stillCurrent()) return;
        const savedBoard = board || (cached && cached.board);
        // A board with no cached picks/members to pair it with would render
        // every cell as "no pick made" — indistinguishable from a season
        // that genuinely has no picks yet, when the real problem is just
        // that we couldn't reach this season's actual picks. That's worse
        // than the no-board case below: at least that one is honest about
        // having nothing to show. Only take the stale-cache path when
        // there's an actual snapshot to show instead of live data.
        if (!savedBoard || !cached) {
          // No live data and nothing usable to fall back to — a real,
          // actionable failure ("couldn't load, try again"), not "no draft
          // has been finalized yet". Those used to look identical, which
          // was actively misleading on a season that definitely has a
          // draft on record, we just couldn't reach it this time.
          setError((pErr || mErr).message);
          setLoading(false);
          return;
        }
        setPicks(cached.picks || []);
        setMembers(cached.members || []);
        setDraftBoard(savedBoard);
        setIsStale(true);
        setLoading(false);
        return;
      }

      if (!stillCurrent()) return;
      setPicks(pickData || []);
      setMembers(memberData || []);
      setDraftBoard(board);
      setIsStale(false);
      storageSet(cacheKey, JSON.stringify({ picks: pickData || [], members: memberData || [], board })).catch(() => {});
      setLoading(false);
    } catch (e) {
      // Only reaches here for something outside the normal {data,error}
      // Supabase contract (e.g. no network at all) — try the cache once
      // more before giving up entirely.
      let cached = null;
      try {
        const r = await storageGet(cacheKey);
        if (r && r.value) cached = JSON.parse(r.value);
      } catch (e2) {}
      if (!stillCurrent()) return;
      const fallbackBoard = (cached && cached.board) || FALLBACK_BOARDS[seasonYear] || null;
      if (cached && fallbackBoard) {
        setPicks(cached.picks || []);
        setMembers(cached.members || []);
        setDraftBoard(fallbackBoard);
        setIsStale(true);
        setLoading(false);
        return;
      }
      setError(e.message);
      setLoading(false);
    }
  }, [seasonYear]);

  useEffect(() => {
    load();
  }, [load]);
 
  // ── Derived data ──
  const memberNameMap = useMemo(() => {
    const m = {};
    members.forEach(mem => { m[mem.id] = mem.name; });
    return m;
  }, [members]);
 
  const memberColorMap = useMemo(() => {
    const m = {};
    members.forEach(mem => { m[mem.id] = mem.color || MEMBER_COLORS[mem.id] || "#64748b"; });
    return m;
  }, [members]);
 
  const pickLookup = useMemo(() => {
    const m = {};
    picks.forEach(p => {
      if (!m[p.member_id]) m[p.member_id] = {};
      m[p.member_id][p.category] = { pick: p.pick, total: p.total };
    });
    return m;
  }, [picks]);
 
  const snakeOrder = useMemo(() => {
    if (!draftBoard) return [];
    return buildSnakeOrder(draftBoard);
  }, [draftBoard]);
 
  const roundLookup = useMemo(() => {
    if (!draftBoard) return {};
    return buildRoundLookup(draftBoard);
  }, [draftBoard]);
 
  // Default selected member — also corrects selMember when a year/board
  // switch leaves it pointing at a member who isn't in the new board
  // (rosters aren't guaranteed identical across seasons).
  useEffect(() => {
    if (draftBoard && (!selMember || !draftBoard.memberOrder.includes(selMember))) {
      setSelMember(draftBoard.memberOrder[0]);
    }
  }, [draftBoard, selMember]);

  // Draft Order starts fully collapsed on every board switch — a 15-round,
  // 180-pick season rendered flat is the single worst screen in the app.
  useEffect(() => {
    setExpandedRounds(new Set());
  }, [draftBoard]);

  const toggleRound = useCallback((round) => {
    setExpandedRounds((prev) => {
      const next = new Set(prev);
      if (next.has(round)) next.delete(round); else next.add(round);
      return next;
    });
  }, []);
 
  // Build pickNum lookup: memberId+category → overall pick number
  const pickNumLookup = useMemo(() => {
    const m = {};
    snakeOrder.forEach(s => {
      m[s.memberId + "|" + s.category] = s.pickNum;
    });
    return m;
  }, [snakeOrder]);
 
  // ── Enriched snake picks ──
  const enrichedSnake = useMemo(() => {
    return snakeOrder.map(s => {
      const pl = pickLookup[s.memberId]?.[s.category];
      return { ...s, pick: pl?.pick || "—", total: pl?.total ?? null, member: memberNameMap[s.memberId] || s.memberId };
    });
  }, [snakeOrder, pickLookup, memberNameMap]);
 
  // ── Member Report Card ──
  const memberCard = useMemo(() => {
    if (!selMember || !roundLookup[selMember]) return [];
    return ALL_CATS.map(cat => {
      const round = roundLookup[selMember]?.[cat] ?? "—";
      const pl = pickLookup[selMember]?.[cat];
      const pickNum = pickNumLookup[selMember + "|" + cat] ?? 999;
      return { category: cat, pick: pl?.pick || "—", total: pl?.total ?? null, round, pickNum };
    }).sort((a, b) => a.pickNum - b.pickNum);
  }, [selMember, roundLookup, pickLookup, pickNumLookup]);
 
  // ── Category Breakdown ──
  const catBreakdown = useMemo(() => {
    if (!draftBoard) return [];
    return draftBoard.memberOrder.map(mid => {
      const round = roundLookup[mid]?.[selCat] ?? 99;
      const pl = pickLookup[mid]?.[selCat];
      const pickNum = pickNumLookup[mid + "|" + selCat] ?? 999;
      return { memberId: mid, member: memberNameMap[mid] || mid, pick: pl?.pick || "—", total: pl?.total ?? null, round, pickNum };
    }).sort((a, b) => a.pickNum - b.pickNum);
  }, [draftBoard, selCat, roundLookup, pickLookup, pickNumLookup, memberNameMap]);
 
  // ── Filtered draft order ──
  const draftFiltered = useMemo(() => {
    return enrichedSnake.filter(p => filterRound === "All" || p.round === parseInt(filterRound));
  }, [enrichedSnake, filterRound]);

  // ── Draft order grouped by round, for the collapse-by-round view ──
  const draftRoundGroups = useMemo(() => {
    const m = new Map();
    draftFiltered.forEach((p) => {
      if (!m.has(p.round)) m.set(p.round, []);
      m.get(p.round).push(p);
    });
    return [...m.entries()];
  }, [draftFiltered]);

  // ── Draft value (steals & busts) ──
  // Ranks every scored pick twice — by draft order and by points — among only
  // the picks that have been scored so far, then compares the two ranks. A
  // pick that finished much higher than it was drafted is a "steal"; the
  // reverse is a "bust". Both ranks MUST come from the same population: most
  // of a season has plenty of unscored picks (categories freeze at different
  // times of year), and comparing a scored pick's raw draft-board slot
  // (1..totalPicks, including unscored ones) against a finish rank computed
  // only among scored picks would systematically inflate value for anything
  // drafted after a lot of still-unscored picks — not because it performed
  // well, but because most of the draft hasn't been scored yet.
  //
  // This also mixes categories with different scoring scales (base points
  // are capped ~1-12 everywhere, but bonus ranges from 0 in Stock to 10 in
  // NFL/NBA/etc.), so treat it as a fun approximation, not a precise stat —
  // a Stock pick can never out-"value" a bonus-heavy NFL pick by this
  // measure alone.
  const valueBoard = useMemo(() => {
    const scored = enrichedSnake.filter(p => p.total !== null);

    const byDraftOrder = [...scored].sort((a, b) => a.pickNum - b.pickNum);
    const draftRankByPick = new Map();
    byDraftOrder.forEach((p, i) => draftRankByPick.set(p.pickNum, i + 1));

    const byFinish = [...scored].sort((a, b) => b.total - a.total);
    // Equal totals share an averaged rank (same tiebreaker convention the
    // scoring crons use for tied base points) so a tie never masquerades as
    // a steal or bust just because of incidental sort order.
    const finishRankByPick = new Map();
    let i = 0;
    while (i < byFinish.length) {
      let j = i;
      while (j < byFinish.length && byFinish[j].total === byFinish[i].total) j++;
      let rankSum = 0;
      for (let p = i; p < j; p++) rankSum += p + 1;
      const avgRank = rankSum / (j - i);
      for (let p = i; p < j; p++) finishRankByPick.set(byFinish[p].pickNum, avgRank);
      i = j;
    }
    return scored
      .map(p => {
        const draftRank = draftRankByPick.get(p.pickNum);
        const finishRank = finishRankByPick.get(p.pickNum);
        return { ...p, draftRank, finishRank, value: draftRank - finishRank };
      })
      .sort((a, b) => b.value - a.value);
  }, [enrichedSnake]);

  const topSteals = valueBoard.slice(0, 10).filter(p => p.value > 0);
  const topBusts = [...valueBoard].reverse().slice(0, 10).filter(p => p.value < 0);
 
  // ── Styles ──
  const pill = (active) => ({
    padding: `${space.sm}px ${space.md}px`, borderRadius: 20, border: "none", cursor: "pointer",
    fontSize: type.base, fontWeight: active ? 700 : 500,
    background: active ? theme.acc : theme.card,
    color: active ? "#fff" : theme.mut,
    transition: "all 0.15s",
  });

  const memberBtn = (mid, selected) => ({
    padding: `${space.sm}px ${space.md}px`, borderRadius: 8, cursor: "pointer",
    fontSize: type.base, fontWeight: selected ? 700 : 500, border: "none",
    background: selected ? `${memberColorMap[mid]}20` : theme.card,
    color: selected ? memberColorMap[mid] : theme.mut,
    outline: selected ? `2px solid ${memberColorMap[mid]}50` : "none",
    outlineOffset: -2, transition: "all 0.15s",
  });
 
  // ── Loading / Error / No data ──
  if (loading) {
    return (
      <div style={{ maxWidth: 900, margin: "0 auto" }}>
        <div style={{ display: "flex", gap: space.sm, justifyContent: "center", marginBottom: space.lg, flexWrap: "wrap" }}>
          {[110, 100, 120, 90].map((w, i) => <Skeleton key={i} width={w} height={30} radius={20} />)}
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(150px, 1fr))", gap: space.sm }}>
          {Array.from({ length: 10 }).map((_, i) => (
            <div key={i} style={{ ...cardStyle, padding: space.sm, display: "flex", flexDirection: "column", gap: space.sm }}>
              <Skeleton width="60%" height={11} />
              <Skeleton width="85%" height={15} />
              <Skeleton width="40%" height={10} />
            </div>
          ))}
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <StatusCard icon={AlertTriangle} iconColor={theme.red} title={`Couldn't load draft data for ${seasonYear}.`}
        action={{ label: "Try again", onClick: load }} />
    );
  }

  if (!draftBoard) {
    return (
      <StatusCard icon={ClipboardList} title={`No draft board data available for ${seasonYear}.`}>
        Draft board data is saved automatically when a draft is finalized.
      </StatusCard>
    );
  }
 
  const numMembers = draftBoard.memberOrder.length;
  const numRounds = draftBoard.board[draftBoard.memberOrder[0]].length;
  const totalPicks = numMembers * numRounds;
  const exportDraft = () => {
    track(EVENTS.DRAFT_CSV_EXPORTED, { member_count: numMembers });
    const csv = buildDraftCsv({
      seasonName: seasonYear, picks: enrichedSnake,
      members: draftBoard.memberOrder.map((id) => ({ id, name: memberNameMap[id] || id })),
    });
    saveFile(`draft_${seasonYear}.csv`, csv, "text/csv");
  };
 
  return (
    <div style={{ maxWidth: 860, margin: "0 auto" }}>
      {/* ── Header ── */}
      <div style={{ textAlign: "center", marginBottom: space.lg }}>
        <h2 style={{ fontSize: 26, fontWeight: 800, margin: 0, color: "#f8fafc" }}>
          {seasonYear} Draft Recap
        </h2>
        <p style={{ fontSize: 12, color: theme.dim, margin: `${space.xs}px 0 0` }}>
          {numMembers} members · {numRounds} rounds · {totalPicks} picks · snake format
        </p>
        {isCommissioner && (
          <button onClick={exportDraft} style={{ ...pill(false), display: "inline-flex", alignItems: "center", gap: space.xs, marginTop: space.sm }}>
            <Download size={13} /> Export teams and draft order
          </button>
        )}
      </div>

      {isStale && (
        <div style={{ ...cardStyle, marginBottom: space.md, padding: `${space.sm}px ${space.md}px`, display: "flex",
          alignItems: "center", gap: space.sm, border: "1px solid " + theme.yel }}>
          <AlertTriangle size={13} color={theme.yel} style={{ flexShrink: 0 }} />
          <span style={{ fontSize: 11, color: theme.dim }}>
            Showing cached data — couldn't reach the live picks/members just now.
          </span>
          <button onClick={load} style={{ marginLeft: "auto", background: "none", border: "none",
            color: theme.acc, fontSize: 11, fontWeight: 700, cursor: "pointer", flexShrink: 0 }}>
            Retry
          </button>
        </div>
      )}

      {/* ── View Tabs ── */}
      <div style={{ display: "flex", gap: space.sm, justifyContent: "center", marginBottom: space.lg, flexWrap: "wrap" }}>
        <button onClick={() => { track(EVENTS.DRAFT_RECAP_VIEW_CHANGED, { view: "draft" }); setView("draft"); }} style={{ ...pill(view === "draft"), display: "inline-flex", alignItems: "center", gap: space.sm }}><ScrollText size={14} /> Draft Order</button>
        <button onClick={() => { track(EVENTS.DRAFT_RECAP_VIEW_CHANGED, { view: "member" }); setView("member"); }} style={{ ...pill(view === "member"), display: "inline-flex", alignItems: "center", gap: space.sm }}><IdCard size={14} /> By Team</button>
        <button onClick={() => { track(EVENTS.DRAFT_RECAP_VIEW_CHANGED, { view: "category" }); setView("category"); }} style={{ ...pill(view === "category"), display: "inline-flex", alignItems: "center", gap: space.sm }}><BarChart3 size={14} /> By Category</button>
        <button onClick={() => { track(EVENTS.DRAFT_RECAP_VIEW_CHANGED, { view: "value" }); setView("value"); }} style={{ ...pill(view === "value"), display: "inline-flex", alignItems: "center", gap: space.sm }}><Gem size={14} /> Value</button>
      </div>

      {/* ═══════════ DRAFT ORDER ═══════════ */}
      {view === "draft" && (
        <div>
          <div style={{ display: "flex", justifyContent: "center", marginBottom: space.md }}>
            <select value={filterRound} onChange={e => { track(EVENTS.DRAFT_RECAP_ROUND_FILTERED, { round: e.target.value }); setFilterRound(e.target.value); }}
              style={{ ...cardStyle, padding: `${space.sm}px ${space.md}px`, fontSize: 13, color: theme.txt, cursor: "pointer", outline: "none" }}>
              <option value="All">All Rounds</option>
              {Array.from({ length: numRounds }, (_, i) => <option key={i} value={i + 1}>Round {i + 1}</option>)}
            </select>
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: filterRound === "All" ? space.sm : space.xs }}>
            {draftRoundGroups.map(([round, roundPicks]) => {
              const isExpanded = filterRound !== "All" || expandedRounds.has(round);
              const scored = roundPicks.filter(p => p.total !== null).length;
              return (
                <div key={round}>
                  {filterRound === "All" && (
                    <button onClick={() => toggleRound(round)} style={{
                      width: "100%", display: "flex", alignItems: "center", gap: space.sm,
                      padding: `${space.sm}px ${space.sm}px`, borderRadius: 8, cursor: "pointer",
                      background: theme.card, border: `1px solid ${theme.bdr}`,
                      color: theme.txt, textAlign: "left", marginBottom: isExpanded ? space.xs : 0,
                    }}>
                      {isExpanded ? <ChevronDown size={14} color={theme.dim} /> : <ChevronRight size={14} color={theme.dim} />}
                      <span style={{ fontSize: 11, fontWeight: 800, letterSpacing: 3, color: theme.mut }}>ROUND {round}</span>
                      <span style={{ fontSize: 10, color: theme.dim }}>{round % 2 === 1 ? "↓" : "↑ snake"}</span>
                      <span style={{ fontSize: 11, color: theme.dim, marginLeft: "auto" }}>
                        {scored}/{roundPicks.length} scored
                      </span>
                    </button>
                  )}
                  {isExpanded && (
                    <div style={{ display: "flex", flexDirection: "column", gap: space.xs }}>
                      {roundPicks.map((p, idx) => {
                        const ptsColor = getPointsColor(p.total);
                        return (
                          <div key={p.pickNum} style={{
                            display: "grid", gridTemplateColumns: "38px 72px 1fr 68px 54px",
                            alignItems: "center", gap: space.sm, padding: `${space.sm}px ${space.sm}px`, borderRadius: 8,
                            background: idx % 2 === 0 ? "rgba(255,255,255,0.02)" : "transparent",
                          }}>
                            <span style={{ fontSize: 11, fontWeight: 700, color: theme.dim, fontVariantNumeric: "tabular-nums" }}>
                              {String(p.pickNum).padStart(3, "0")}
                            </span>
                            <span style={{ fontSize: type.base, fontWeight: 700, color: memberColorMap[p.memberId] || theme.txt, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                              {p.member}
                            </span>
                            <span style={{ fontSize: type.base, fontWeight: 600, color: theme.txt, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                              {p.pick}
                            </span>
                            <span style={{ fontSize: 10, color: theme.mut, whiteSpace: "nowrap" }}>
                              {CAT_ICONS[p.category]} {p.category}
                            </span>
                            <div style={{ textAlign: "right" }}>
                              <span style={{ fontSize: type.base, fontWeight: 800, color: ptsColor, fontVariantNumeric: "tabular-nums" }}>
                                {p.total !== null ? p.total : "—"}
                              </span>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
 
      {/* ═══════════ MEMBER REPORT CARD ═══════════ */}
      {view === "member" && (
        <div>
          <div style={{ display: "flex", gap: space.sm, flexWrap: "wrap", justifyContent: "center", marginBottom: space.lg }}>
            {draftBoard.memberOrder.map(mid => (
              <button key={mid} onClick={() => {
                  track(EVENTS.DRAFT_RECAP_MEMBER_SELECTED, { member_name: memberNameMap[mid] || mid });
                  setSelMember(mid);
                }} style={memberBtn(mid, selMember === mid)}>
                {memberNameMap[mid] || mid}
              </button>
            ))}
          </div>
          {selMember && (
            <div style={{ textAlign: "center", marginBottom: space.md }}>
              <div style={{ fontSize: 22, fontWeight: 800, color: memberColorMap[selMember] }}>
                {memberNameMap[selMember]}'s Draft
              </div>
              <div style={{ fontSize: 12, color: theme.dim, marginTop: space.xs }}>
                #{draftBoard.memberOrder.indexOf(selMember) + 1} overall pick · sorted by pick order
              </div>
            </div>
          )}
          <div style={{ ...cardStyle, padding: 0, overflow: "hidden" }}>
            <div style={{
              display: "grid", gridTemplateColumns: "34px 40px 72px 1fr 54px",
              padding: `${space.sm}px ${space.md}px`, fontSize: 10, fontWeight: 700, color: theme.mut,
              letterSpacing: 1, textTransform: "uppercase", background: "rgba(0,0,0,0.2)",
            }}>
              <span>RD</span><span>PICK</span><span>Category</span><span>Pick</span><span style={{ textAlign: "right" }}>PTS</span>
            </div>
            {memberCard.map((row, i) => {
              const ptsColor = getPointsColor(row.total);
              return (
                <div key={row.category} style={{
                  display: "grid", gridTemplateColumns: "34px 40px 72px 1fr 54px",
                  alignItems: "center", padding: `${space.sm}px ${space.md}px`,
                  background: i % 2 === 0 ? "rgba(255,255,255,0.015)" : "transparent",
                  borderTop: `1px solid ${theme.bdr}22`,
                }}>
                  <Badge color={ROUND_COLORS[row.round] || theme.mut}>{row.round}</Badge>
                  <span style={{ fontSize: 11, fontWeight: 600, color: theme.dim, fontVariantNumeric: "tabular-nums" }}>
                    #{row.pickNum}
                  </span>
                  <span style={{ fontSize: 11, color: theme.dim }}>{CAT_ICONS[row.category]} {row.category}</span>
                  <span style={{ fontSize: type.base, fontWeight: 600, color: theme.txt }}>{row.pick}</span>
                  <div style={{ textAlign: "right" }}>
                    <span style={{ fontSize: 15, fontWeight: 800, color: ptsColor, fontVariantNumeric: "tabular-nums" }}>
                      {row.total !== null ? row.total : "—"}
                    </span>
                  </div>
                </div>
              );
            })}
            <div style={{
              display: "flex", justifyContent: "space-between", alignItems: "center",
              padding: `${space.md}px ${space.md}px`, borderTop: `1px solid ${theme.bdr}`, background: "rgba(0,0,0,0.15)",
            }}>
              <span style={{ fontSize: 12, fontWeight: 600, color: theme.dim }}>
                Total ({memberCard.filter(r => r.total !== null).length}/{numRounds} scored)
              </span>
              <span style={{ fontSize: 20, fontWeight: 900, color: "#f8fafc", fontVariantNumeric: "tabular-nums" }}>
                {memberCard.some(r => r.total !== null) ? memberCard.reduce((s, r) => s + (r.total || 0), 0) : "—"}
              </span>
            </div>
          </div>
        </div>
      )}
 
      {/* ═══════════ CATEGORY BREAKDOWN ═══════════ */}
      {view === "category" && (
        <div>
          <div style={{ display: "flex", gap: space.sm, flexWrap: "wrap", justifyContent: "center", marginBottom: space.lg }}>
            {ALL_CATS.map(cat => (
              <button key={cat} onClick={() => {
                  track(EVENTS.CATEGORY_FILTER_CHANGED, { surface: "recap", category: cat, previous_category: selCat });
                  setSelCat(cat);
                }} style={pill(selCat === cat)}>
                {CAT_ICONS[cat]} {cat}
              </button>
            ))}
          </div>
          <div style={{ textAlign: "center", marginBottom: space.md }}>
            <div style={{ fontSize: 24, fontWeight: 800 }}>{CAT_ICONS[selCat]} {selCat}</div>
            <div style={{ fontSize: 12, color: theme.dim, marginTop: space.xs }}>
              Sorted by draft pick order — who reached and who found late value?
            </div>
          </div>
          <div style={{ ...cardStyle, padding: 0, overflow: "hidden" }}>
            <div style={{
              display: "grid", gridTemplateColumns: "34px 40px 76px 1fr 54px",
              padding: `${space.sm}px ${space.md}px`, fontSize: 10, fontWeight: 700, color: theme.mut,
              letterSpacing: 1, textTransform: "uppercase", background: "rgba(0,0,0,0.2)",
            }}>
              <span>RD</span><span>PICK</span><span>Member</span><span>Pick</span><span style={{ textAlign: "right" }}>PTS</span>
            </div>
            {catBreakdown.map((row, i) => {
              const ptsColor = getPointsColor(row.total);
              return (
                <div key={row.memberId} style={{
                  display: "grid", gridTemplateColumns: "34px 40px 76px 1fr 54px",
                  alignItems: "center", padding: `${space.sm}px ${space.md}px`,
                  background: i % 2 === 0 ? "rgba(255,255,255,0.015)" : "transparent",
                  borderTop: `1px solid ${theme.bdr}22`,
                }}>
                  <Badge color={ROUND_COLORS[row.round] || theme.mut}>{row.round}</Badge>
                  <span style={{ fontSize: 11, fontWeight: 600, color: theme.dim, fontVariantNumeric: "tabular-nums" }}>
                    #{row.pickNum}
                  </span>
                  <span style={{ fontSize: type.base, fontWeight: 700, color: memberColorMap[row.memberId] }}>{row.member}</span>
                  <span style={{ fontSize: type.base, fontWeight: 600, color: theme.txt }}>{row.pick}</span>
                  <div style={{ textAlign: "right" }}>
                    <span style={{ fontSize: 15, fontWeight: 800, color: ptsColor, fontVariantNumeric: "tabular-nums" }}>
                      {row.total !== null ? row.total : "—"}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* ═══════════ DRAFT VALUE (STEALS & BUSTS) ═══════════ */}
      {view === "value" && (
        <div>
          <div style={{ textAlign: "center", marginBottom: space.md }}>
            <div style={{ fontSize: 24, fontWeight: 800 }}>💎 Steals & Busts</div>
          </div>

          {valueBoard.length === 0 ? (
            <div style={{ textAlign: "center", padding: space.xl, color: theme.dim, fontSize: type.base }}>
              No scored picks yet — value shows up once points start coming in.
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: space.lg }}>
              {/* Steals */}
              {topSteals.length > 0 && (
              <div>
                <div style={{ fontSize: 13, fontWeight: 800, color: "#4ade80", marginBottom: space.sm, letterSpacing: 1 }}>
                  🚀 BIGGEST STEALS
                </div>
                <div style={{ ...cardStyle, padding: 0, overflow: "hidden" }}>
                  <div style={{
                    display: "grid", gridTemplateColumns: "40px 76px 1fr 60px 54px 54px",
                    padding: `${space.sm}px ${space.md}px`, fontSize: 10, fontWeight: 700, color: theme.mut,
                    letterSpacing: 1, textTransform: "uppercase", background: "rgba(0,0,0,0.2)",
                  }}>
                    <span>#</span><span>Member</span><span>Pick</span><span style={{ textAlign: "center" }}>Draft Rank</span>
                    <span style={{ textAlign: "center" }}>Finish</span><span style={{ textAlign: "right" }}>Value</span>
                  </div>
                  {topSteals.map((p, i) => (
                    <div key={p.pickNum} style={{
                      display: "grid", gridTemplateColumns: "40px 76px 1fr 60px 54px 54px",
                      alignItems: "center", padding: `${space.sm}px ${space.md}px`,
                      background: i % 2 === 0 ? "rgba(255,255,255,0.015)" : "transparent",
                      borderTop: `1px solid ${theme.bdr}22`,
                    }}>
                      <span style={{ fontSize: 11, color: theme.dim }}>{i + 1}</span>
                      <span style={{ fontSize: type.base, fontWeight: 700, color: memberColorMap[p.memberId] }}>{p.member}</span>
                      <span style={{ fontSize: type.base, color: theme.txt, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {CAT_ICONS[p.category]} {p.pick}
                      </span>
                      <span style={{ fontSize: 11, textAlign: "center", color: theme.dim }}>#{p.draftRank}</span>
                      <span style={{ fontSize: 11, textAlign: "center", color: theme.dim }}>#{p.finishRank}</span>
                      <span style={{ fontSize: type.base, textAlign: "right", fontWeight: 800, color: "#4ade80" }}>+{p.value}</span>
                    </div>
                  ))}
                </div>
              </div>
              )}

              {/* Busts */}
              {topBusts.length > 0 && (
                <div>
                  <div style={{ fontSize: 13, fontWeight: 800, color: "#f87171", marginBottom: space.sm, letterSpacing: 1 }}>
                    📉 BIGGEST BUSTS
                  </div>
                  <div style={{ ...cardStyle, padding: 0, overflow: "hidden" }}>
                    <div style={{
                      display: "grid", gridTemplateColumns: "40px 76px 1fr 60px 54px 54px",
                      padding: `${space.sm}px ${space.md}px`, fontSize: 10, fontWeight: 700, color: theme.mut,
                      letterSpacing: 1, textTransform: "uppercase", background: "rgba(0,0,0,0.2)",
                    }}>
                      <span>#</span><span>Member</span><span>Pick</span><span style={{ textAlign: "center" }}>Draft Rank</span>
                      <span style={{ textAlign: "center" }}>Finish</span><span style={{ textAlign: "right" }}>Value</span>
                    </div>
                    {topBusts.map((p, i) => (
                      <div key={p.pickNum} style={{
                        display: "grid", gridTemplateColumns: "40px 76px 1fr 60px 54px 54px",
                        alignItems: "center", padding: `${space.sm}px ${space.md}px`,
                        background: i % 2 === 0 ? "rgba(255,255,255,0.015)" : "transparent",
                        borderTop: `1px solid ${theme.bdr}22`,
                      }}>
                        <span style={{ fontSize: 11, color: theme.dim }}>{i + 1}</span>
                        <span style={{ fontSize: type.base, fontWeight: 700, color: memberColorMap[p.memberId] }}>{p.member}</span>
                        <span style={{ fontSize: type.base, color: theme.txt, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {CAT_ICONS[p.category]} {p.pick}
                        </span>
                        <span style={{ fontSize: 11, textAlign: "center", color: theme.dim }}>#{p.draftRank}</span>
                        <span style={{ fontSize: 11, textAlign: "center", color: theme.dim }}>#{p.finishRank}</span>
                        <span style={{ fontSize: type.base, textAlign: "right", fontWeight: 800, color: "#f87171" }}>{p.value}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {topSteals.length === 0 && topBusts.length === 0 && (
                <div style={{ textAlign: "center", padding: space.xl, color: theme.dim, fontSize: type.base }}>
                  Every scored pick finished right where it was drafted — no steals or busts yet.
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
