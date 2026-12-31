import { useState, useMemo, useEffect, useRef } from "react";
import { Clock, CalendarDays } from "lucide-react";
import { supabasePublic } from "../utils/storage";
import { theme, space, type } from "../constants/theme";
import { CATEGORY_COLORS } from "../constants/categories";
import { isDateTbd } from "../utils/seasonDates";
import { track, EVENTS } from "../utils/analytics";
import { Skeleton } from "./Badges";
import StatusCard from "./StatusCard";

// ══════════════════════════════════════════════════════
//  FANTASY LIFE CALENDAR
//  Fetches from Supabase calendar_events table
//  Falls back to hardcoded FALLBACK_EVENTS if fetch fails
//  Renders as a tab inside the Hub shell
// ══════════════════════════════════════════════════════

const s = theme;

// Colors come from CATEGORY_COLORS (constants/categories.js) — the one
// generated, documented source for category color-coding, not a second
// copy of hand-picked hex values living in this file. Icons stay inline
// here rather than also being centralized: this is a display-only map,
// and the icons already match DRAFT_CATEGORIES/CATEGORY_LABELS elsewhere.
const CAT = {
  NFL:{icon:"🏈",color:CATEGORY_COLORS.NFL}, MLB:{icon:"⚾",color:CATEGORY_COLORS.MLB}, NBA:{icon:"🏀",color:CATEGORY_COLORS.NBA},
  NHL:{icon:"🏒",color:CATEGORY_COLORS.NHL}, NCAAF:{icon:"🏟️",color:CATEGORY_COLORS.NCAAF}, NCAAB:{icon:"🎓",color:CATEGORY_COLORS.NCAAB},
  MLS:{icon:"⚽",color:CATEGORY_COLORS.MLS}, Tennis:{icon:"🎾",color:CATEGORY_COLORS.Tennis}, Golf:{icon:"⛳",color:CATEGORY_COLORS.Golf},
  F1:{icon:"🏎️",color:CATEGORY_COLORS.F1}, Actor:{icon:"🎬",color:CATEGORY_COLORS.Actor}, Actress:{icon:"💫",color:CATEGORY_COLORS.Actress},
  Musician:{icon:"🎵",color:CATEGORY_COLORS.Musician}, Country:{icon:"🌍",color:CATEGORY_COLORS.Country}, Stock:{icon:"📈",color:CATEGORY_COLORS.Stock},
  General:{icon:"⭐",color:theme.acc}, Film:{icon:"🎬",color:CATEGORY_COLORS.Film},
};
 
// ── Fallback events (used if Supabase fetch fails) ──
// This content is specifically the 2026 fantasy season's calendar — only
// ever safe to substitute in when viewing that exact season. Showing it
// under a different year's selection would silently mislabel 2026 dates
// and results as if they belonged to whatever year the user actually
// picked.
const FALLBACK_EVENTS_YEAR = 2026;
const FALLBACK_EVENTS = [
  { date:"2026-03-15", title:"Fantasy Life 2026 Draft", subtitle:"Annual draft day", category:"General", type:"draft" },
  { date:"2026-03-15", title:"98th Academy Awards (Oscars)", subtitle:"Dolby Theatre, Hollywood — Oscar night closes the 2025 fantasy year (2026 scores the 99th, Mar 2027)", category:"Film", type:"awards_show", result:"Best Actor: Michael B. Jordan · Best Actress: Jessie Buckley" },
  { date:"2026-03-15", title:"NCAA Tournament — Selection Sunday", subtitle:"Bracket revealed · First Four Mar 17–18 · First Round Mar 19–20", category:"NCAAB", type:"playoffs_start", bonus:true },
  { date:"2026-03-15", title:"Project Hail Mary", subtitle:"Ryan Gosling (Danny · Actor) & Meryl Streep (Auzy · Actress)", category:"Film", type:"film_release" },
  { date:"2026-03-18", title:"Free Spirits", subtitle:"Jack Black (Jordan · Actor)", category:"Film", type:"film_release" },
  { date:"2026-02-21", title:"MLS Season Opens", subtitle:"2026 MLS regular season kicks off", category:"MLS", type:"season_start" },
  { date:"2026-03-25", title:"MLB Opening Day", subtitle:"NYY @ SF Giants (Opening Night) · Full slate Mar 26", category:"MLB", type:"season_start" },
  { date:"2026-03-26", title:"The Magic Faraway Tree", subtitle:"Rebecca Ferguson (Jordan · Actress)", category:"Film", type:"film_release" },
  { date:"2026-04-01", title:"The Super Mario Galaxy Movie", subtitle:"Jack Black (Jordan · Actor) & Anya Taylor-Joy (Marsh · Actress)", category:"Film", type:"film_release" },
  { date:"2026-04-01", title:"The Drama", subtitle:"Robert Pattinson (Scott · Actor) & Zendaya (Evan · Actress)", category:"Film", type:"film_release" },
  { date:"2026-04-04", title:"NCAA Championship — Final Four", subtitle:"Lucas Oil Stadium, Indianapolis · Semis Apr 4, Title Game Apr 6", category:"NCAAB", type:"championship", bonus:true },
  { date:"2026-04-09", title:"The Masters", subtitle:"Augusta National Golf Club, Augusta, GA", category:"Golf", type:"major", bonus:true },
  { date:"2026-04-18", title:"NHL Playoffs Begin", subtitle:"Stanley Cup Playoffs first round", category:"NHL", type:"playoffs_start", bonus:true },
  { date:"2026-04-17", title:"Mother Mary", subtitle:"Anne Hathaway (Mike · Actress)", category:"Film", type:"film_release" },
  { date:"2026-04-18", title:"NBA Playoffs Begin", subtitle:"First round tips off", category:"NBA", type:"playoffs_start", bonus:true },
  { date:"2026-04-23", title:"NFL Draft", subtitle:"Acrisure Stadium, Pittsburgh, PA", category:"NFL", type:"other" },
  { date:"2026-04-29", title:"The Devil Wears Prada 2", subtitle:"Meryl Streep (Auzy), Anne Hathaway (Mike) & Emily Blunt (Scott · Actresses)", category:"Film", type:"film_release" },
  { date:"2026-05-03", title:"F1 Miami Grand Prix", subtitle:"Miami International Autodrome, FL", category:"F1", type:"major", bonus:true },
  { date:"2026-05-12", title:"The Punisher: One Last Kill", subtitle:"Jon Bernthal (Marsh · Actor)", category:"Film", type:"film_release" },
  { date:"2026-05-14", title:"PGA Championship", subtitle:"Aronimink Golf Club, Newtown Square, PA", category:"Golf", type:"major", bonus:true },
  { date:"2026-05-20", title:"The Mandalorian & Grogu", subtitle:"Pedro Pascal (Mike · Actor)", category:"Film", type:"film_release" },
  { date:"2026-05-24", title:"French Open (Roland Garros)", subtitle:"Stade Roland-Garros, Paris, France", category:"Tennis", type:"major", bonus:true },
  { date:"2026-06-02", title:"Stanley Cup Final", subtitle:"NHL Championship series begins", category:"NHL", type:"championship", bonus:true },
  { date:"2026-06-10", title:"Disclosure Day", subtitle:"Emily Blunt (Scott · Actress)", category:"Film", type:"film_release" },
  { date:"2026-06-11", title:"FIFA World Cup 2026 Begins", subtitle:"United States, Mexico & Canada", category:"Country", type:"other" },
  { date:"2026-06-03", title:"NBA Finals Begin", subtitle:"Championship series tips off", category:"NBA", type:"championship", bonus:true },
  { date:"2026-06-18", title:"US Open (Golf)", subtitle:"Shinnecock Hills Golf Club, Southampton, NY", category:"Golf", type:"major", bonus:true },
  { date:"2026-06-24", title:"Supergirl", subtitle:"Jason Momoa (Jack · Actor)", category:"Film", type:"film_release" },
  { date:"2026-06-29", title:"Wimbledon", subtitle:"All England Club, London, England", category:"Tennis", type:"major", bonus:true },
  { date:"2026-07-14", title:"MLB All-Star Game", subtitle:"Midsummer Classic", category:"MLB", type:"other" },
  { date:"2026-07-15", title:"The Odyssey", subtitle:"Matt Damon (Dhruv), Tom Holland (Evan), Jon Bernthal (Marsh), Robert Pattinson (Scott) & Zendaya (Evan), Anne Hathaway (Mike)", category:"Film", type:"film_release" },
  { date:"2026-07-16", title:"The Open Championship", subtitle:"Royal Birkdale Golf Club, Southport, England", category:"Golf", type:"major", bonus:true },
  { date:"2026-07-19", title:"FIFA World Cup Final", subtitle:"MetLife Stadium, East Rutherford, NJ", category:"Country", type:"championship" },
  { date:"2026-07-29", title:"Spider-Man: Brand New Day", subtitle:"Tom Holland (Evan · Actor), Jon Bernthal (Marsh · Actor) & Zendaya (Evan · Actress)", category:"Film", type:"film_release" },
  { date:"2026-08-12", title:"The End of Oak Street", subtitle:"Anne Hathaway (Mike · Actress)", category:"Film", type:"film_release" },
  { date:"2026-08-20", title:"Sacrifice", subtitle:"Anya Taylor-Joy (Marsh · Actress)", category:"Film", type:"film_release" },
  { date:"2026-08-27", title:"Tour Championship", subtitle:"East Lake Golf Club, Atlanta, GA — Golf ranking freezes", category:"Golf", type:"other" },
  { date:"2026-08-29", title:"College Football Season Opens", subtitle:"2026 NCAAF regular season begins", category:"NCAAF", type:"season_start" },
  { date:"2026-08-31", title:"US Open (Tennis)", subtitle:"Billie Jean King National Tennis Center, New York", category:"Tennis", type:"major", bonus:true },
  { date:"2026-09-09", title:"NFL Season Begins", subtitle:"2026 NFL regular season kicks off", category:"NFL", type:"season_start" },
  { date:"2026-09-10", title:"Fast Forever", subtitle:"Jason Momoa (Jack · Actor)", category:"Film", type:"film_release" },
  { date:"2026-09-24", title:"Presidents Cup", subtitle:"Medinah Country Club, Medinah, IL", category:"Golf", type:"other" },
  { date:"2026-09-27", title:"MLB Regular Season Ends", subtitle:"Final day of 2026 MLB regular season", category:"MLB", type:"season_end" },
  { date:"2026-09-30", title:"Verity", subtitle:"Anne Hathaway (Mike · Actress)", category:"Film", type:"film_release" },
  { date:"2026-09-29", title:"MLB Playoffs Begin", subtitle:"Wild Card Series starts", category:"MLB", type:"playoffs_start", bonus:true },
  { date:"2026-10-14", title:"Street Fighter", subtitle:"Jason Momoa (Jack · Actor)", category:"Film", type:"film_release" },
  { date:"2026-09-29", title:"NHL Season Opens", subtitle:"2026-27 NHL regular season begins (84 games)", category:"NHL", type:"season_start" },
  { date:"2026-10-23", title:"MLB World Series", subtitle:"Fall Classic begins", category:"MLB", type:"championship", bonus:true },
  { date:"2026-11-19", title:"MLS Playoffs Begin", subtitle:"Wild Card matches · Round One (best-of-3) starts Nov 21", category:"MLS", type:"playoffs_start", bonus:true },
  { date:"2026-10-25", title:"F1 US Grand Prix (Austin)", subtitle:"Circuit of the Americas, Austin, TX", category:"F1", type:"major", bonus:true },
  { date:"2026-10-20", title:"NBA Season Opens", subtitle:"2026-27 NBA regular season tips off", category:"NBA", type:"season_start" },
  { date:"2026-12-18", title:"MLS Cup Final", subtitle:"Friday primetime · hosted by finalist with the better record", category:"MLS", type:"championship", bonus:true },
  { date:"2026-11-18", title:"The Hunger Games: Sunrise on the Reaping", subtitle:"Jennifer Lawrence (Dhruv · Actress)", category:"Film", type:"film_release" },
  { date:"2026-11-21", title:"F1 Las Vegas Grand Prix", subtitle:"Las Vegas Strip Circuit, Paradise, NV", category:"F1", type:"major", bonus:true },
  { date:"2026-11-26", title:"Narnia", subtitle:"Meryl Streep (Auzy · Actress)", category:"Film", type:"film_release" },
  { date:"2026-12-06", title:"F1 Season Finale — Abu Dhabi GP", subtitle:"Yas Marina Circuit — F1 driver ranking freezes", category:"F1", type:"other" },
  { date:"2026-12-16", title:"Avengers: Doomsday", subtitle:"Simu Liu (Adam), RDJ (Auzy), Chris Hemsworth (LaRosa), Pedro Pascal (Mike) & Mabel Cadena (Adam), Florence Pugh (Jack), Vanessa Kirby (LaRosa)", category:"Film", type:"film_release" },
  { date:"2026-12-16", title:"Dune: Part Three", subtitle:"Timothée Chalamet (Alan), Jason Momoa (Jack), Robert Pattinson (Scott) & Rebecca Ferguson (Jordan), Zendaya (Evan), Anya Taylor-Joy (Marsh), Florence Pugh (Jack)", category:"Film", type:"film_release" },
  { date:"2026-12-18", title:"College Football Playoff — First Round", subtitle:"CFP 12-team bracket begins", category:"NCAAF", type:"playoffs_start", bonus:true },
  { date:"2026-12-23", title:"Jumanji 3", subtitle:"Jack Black (Jordan · Actor)", category:"Film", type:"film_release" },
  { date:"2026-12-31", title:"Stock Market Year-End Close", subtitle:"Final 2026 trading day · Stock keeps scoring until Oscar night", category:"Stock", type:"other" },
  { date:"2026-12-30", title:"CFP Quarterfinals (NY6)", subtitle:"Fiesta Dec 30 · Cotton, Peach & Rose Jan 1", category:"NCAAF", type:"championship", bonus:true },
  { date:"2027-01-10", title:"NFL Regular Season Ends", subtitle:"Week 18 — final regular season games", category:"NFL", type:"season_end" },
  { date:"2027-01-17", title:"Australian Open", subtitle:"Melbourne Park, Melbourne, Australia · main draw (qualifying from Jan 11)", category:"Tennis", type:"major", bonus:true },
  { date:"2027-01-16", title:"NFL Playoffs — Wild Card", subtitle:"Wild Card Weekend begins", category:"NFL", type:"playoffs_start", bonus:true },
  { date:"2027-01-25", title:"CFP National Championship", subtitle:"Allegiant Stadium, Las Vegas, NV", category:"NCAAF", type:"championship", bonus:true },
  { date:"2027-01-22", title:"Animal Friends", subtitle:"Jason Momoa (Jack · Actor)", category:"Film", type:"film_release" },
  { date:"2027-01-23", title:"NFL Divisional Round", subtitle:"Divisional Playoff games", category:"NFL", type:"playoffs_start", bonus:true },
  { date:"2027-01-31", title:"NFL Conference Championships", subtitle:"AFC & NFC Championship Games", category:"NFL", type:"championship", bonus:true },
  { date:"2027-01-31", title:"Australian Open Final", subtitle:"Men's final · tennis world ranking baseline freezes", category:"Tennis", type:"major", bonus:true },
  { date:"2027-02-14", title:"Super Bowl LXI", subtitle:"SoFi Stadium, Inglewood, CA", category:"NFL", type:"championship", bonus:true },
  { date:"2027-02-19", title:"NBA All-Star Weekend", subtitle:"Phoenix, AZ · All-Star Game Feb 21", category:"NBA", type:"other" },
  { date:"2027-03-14", title:"NCAA Tournament 2027 — Selection Sunday", subtitle:"First 76-team field · NCAAB base uses the final pre-tournament AP poll · tournament counts for 2027", category:"NCAAB", type:"playoffs_start" },
  { date:"2026-11-07", title:"MLS Decision Day", subtitle:"Final day of MLS regular season · standings-points baseline freezes", category:"MLS", type:"season_end" },
  { date:"2026-11-16", title:"Grammy Nominations", subtitle:"2027 Grammy nominees announced — Musician bonus pts", category:"Musician", type:"awards_show", bonus:true },
  { date:"2026-12-06", title:"CFP Selection Day", subtitle:"Day after conference title games · NCAAF AP baseline freezes", category:"NCAAF", type:"season_end" },
  { date:"2027-01-14", title:"CFP Semifinals", subtitle:"College Football Playoff Semifinals (Jan 14–15)", category:"NCAAF", type:"championship", bonus:true },
  { date:"2027-02-07", title:"Grammy Awards", subtitle:"Crypto.com Arena, Los Angeles — Musician bonus pts", category:"Musician", type:"awards_show", bonus:true },
  { date:"2026-03-08", title:"F1 Australian Grand Prix", subtitle:"Albert Park, Melbourne — featured GP (before draft day)", category:"F1", type:"major", bonus:true },
  { date:"2027-01-21", title:"Oscar Nominations", subtitle:"99th Academy Awards nominees announced — Actor/Actress bonus pts", category:"Film", type:"awards_show", bonus:true },
  { date:"2027-03-14", title:"99th Academy Awards (Oscars)", subtitle:"Dolby Theatre, Hollywood — last scored event of the 2026 fantasy year (Actor/Actress bonus)", category:"Film", type:"awards_show", bonus:true },
  { date:"2027-03-14", title:"Fantasy Life 2026 Season Ends", subtitle:"Oscar night — 2026 season stays active until the 2027 draft", category:"General", type:"other" },
];
 
// ── Map Supabase row → component event shape ──
function mapDbRow(row) {
  return {
    date: row.event_date,
    title: row.title,
    subtitle: row.subtitle || "",
    category: row.category,
    type: row.event_type,
    result: row.result || null,
    bonus: row.is_bonus_eligible || false,
    tbd: isDateTbd(row),
  };
}
 
// ── Helpers ──
function pD(str) { const [y,m,d] = str.split("-").map(Number); return new Date(y, m-1, d); }
function fmtD(str) { return pD(str).toLocaleDateString("en-US", { month:"short", day:"numeric" }); }
function status(dateStr) {
  const ev = pD(dateStr), now = new Date();
  ev.setHours(0,0,0,0); now.setHours(0,0,0,0);
  const diff = Math.floor((ev - now) / 864e5);
  return diff < 0 ? "past" : diff <= 7 ? "now" : "future";
}
function monthKey(dateStr) {
  return pD(dateStr).toLocaleDateString("en-US", { month:"long", year:"numeric" }).toUpperCase();
}
 
const FILTERS = [
  { id:"all", label:"All" }, { id:"bonus", label:"★ Bonus" }, { id:"sport", label:"🏈 Sports" },
  { id:"event", label:"🎾 Tennis/Golf/F1" }, { id:"ent", label:"🎬 Film & Music" },
];
function pass(ev, f) {
  if (f === "all") return true;
  if (f === "bonus") return ev.bonus;
  if (f === "sport") return ["NFL","MLB","NBA","NHL","NCAAF","NCAAB","MLS"].includes(ev.category);
  if (f === "event") return ["Tennis","Golf","F1"].includes(ev.category);
  if (f === "ent") return ["Actor","Actress","Musician","Film"].includes(ev.category);
  return true;
}
function typeBadge(t) {
  const m = {
    championship:{l:"CHAMPIONSHIP",b:"rgba(239,68,68,0.12)",c:"#f87171"},
    major:{l:"MAJOR",b:"rgba(34,197,94,0.12)",c:"#4ade80"},
    playoffs_start:{l:"PLAYOFFS",b:"rgba(249,115,22,0.12)",c:"#fb923c"},
    season_start:{l:"SEASON",b:"rgba(59,130,246,0.12)",c:"#60a5fa"},
    season_end:{l:"SEASON END",b:"rgba(100,116,139,0.12)",c:"#94a3b8"},
    awards_show:{l:"AWARDS",b:"rgba(234,179,8,0.12)",c:"#fbbf24"},
    draft:{l:"FL EVENT",b:"rgba(251,191,36,0.12)",c:"#fde047"},
    film_release:{l:"RELEASE",b:"rgba(139,92,246,0.12)",c:"#a78bfa"},
  };
  const d = m[t] || { l:"EVENT", b:"rgba(100,116,139,0.12)", c:"#94a3b8" };
  return { label:d.l, bg:d.b, color:d.c };
}
 
// ══════════════════════════════════════════════════════
export default function Calendar({ seasonYear }) {
  const [filter, setFilter] = useState("all");
  const [expId, setExpId] = useState(null);
  const [events, setEvents] = useState([]);
  const [loading, setLoading] = useState(true);
  const [source, setSource] = useState("loading");
  const activeRef = useRef(null);
  const [didScroll, setDidScroll] = useState(false);
 
  const yr = seasonYear || new Date().getFullYear();
 
  // ── Fetch from Supabase, fall back to hardcoded ──
  useEffect(() => {
    let cancelled = false;
    async function load() {
      setLoading(true);
      try {
        const { data, error } = await supabasePublic
          .from("calendar_events")
          .select("*")
          .eq("season_year", yr)
          .order("event_date")
          .order("sort_order");
        if (!cancelled && data && data.length > 0 && !error) {
          setEvents(data.map(mapDbRow));
          setSource("supabase");
        } else {
          if (!cancelled) {
            console.warn("Calendar: Supabase returned no data or error, using fallback.", error);
            const canUseFallback = yr === FALLBACK_EVENTS_YEAR;
            setEvents(canUseFallback ? FALLBACK_EVENTS : []);
            setSource(canUseFallback ? "fallback" : "none");
            track(EVENTS.DATA_FALLBACK_USED, {
              surface: "calendar",
              fallback_level: canUseFallback ? "hardcoded" : "none",
              reason: error ? error.message : "empty_response",
            });
          }
        }
      } catch (e) {
        if (!cancelled) {
          console.error("Calendar: fetch failed, using fallback.", e);
          const canUseFallback = yr === FALLBACK_EVENTS_YEAR;
          setEvents(canUseFallback ? FALLBACK_EVENTS : []);
          setSource(canUseFallback ? "fallback" : "none");
          track(EVENTS.DATA_FALLBACK_USED, {
            surface: "calendar",
            fallback_level: canUseFallback ? "hardcoded" : "none",
            reason: e.message || "fetch_threw",
          });
        }
      }
      if (!cancelled) setLoading(false);
    }
    load();
    return () => { cancelled = true; };
  }, [yr]);
 
  const sorted = useMemo(() =>
    [...events].filter(e => pass(e, filter)).sort((a,b) => a.date.localeCompare(b.date)),
  [events, filter]);
 
  const grouped = useMemo(() => {
    const m = new Map();
    sorted.forEach(e => { const k = monthKey(e.date); if (!m.has(k)) m.set(k, []); m.get(k).push(e); });
    return m;
  }, [sorted]);
 
  const firstActiveIdx = useMemo(() => {
    for (let i = 0; i < sorted.length; i++) if (status(sorted[i].date) !== "past") return i;
    return -1;
  }, [sorted]);
 
  // Reset scroll when filter changes
  useEffect(() => { setDidScroll(false); }, [filter]);
 
  // Auto-scroll to "this week" / first upcoming
  useEffect(() => {
    if (!didScroll && !loading && activeRef.current) {
      const t = setTimeout(() => {
        activeRef.current?.scrollIntoView({ behavior:"smooth", block:"center" });
        setDidScroll(true);
      }, 150);
      return () => clearTimeout(t);
    }
  }, [didScroll, grouped, loading]);
 
  if (loading) {
    return (
      <div style={{ maxWidth: 760, margin: "0 auto" }}>
        <div style={{ display: "flex", gap: space.sm, justifyContent: "center", marginBottom: space.md, flexWrap: "wrap" }}>
          {[52, 64, 58, 70].map((w, i) => <Skeleton key={i} width={w} height={26} radius={20} />)}
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: space.sm }}>
          {Array.from({ length: 5 }).map((_, i) => (
            <div key={i} style={{ display: "flex", alignItems: "center", gap: space.sm }}>
              <Skeleton width={34} height={34} radius={10} />
              <div style={{ flex: 1, display: "flex", flexDirection: "column", gap: space.sm }}>
                <Skeleton width="55%" height={13} />
                <Skeleton width="30%" height={10} />
              </div>
            </div>
          ))}
        </div>
      </div>
    );
  }
 
  return (
    <div style={{ maxWidth:760, margin:"0 auto" }}>
      {/* Filter pills */}
      <div style={{ display:"flex", flexWrap:"wrap", gap:space.xs, marginBottom:space.md, justifyContent:"center" }}>
        {FILTERS.map(f => {
          const on = filter === f.id;
          return (
            <button key={f.id} onClick={() => { track(EVENTS.CALENDAR_FILTER_CHANGED, { filter: f.id }); setFilter(f.id); }}
              style={{ padding:`${space.xs}px ${space.sm}px`, borderRadius:20,
                border:"1px solid " + (on ? s.acc : "#334155"),
                background: on ? s.acc : "#1e293b",
                color:"#f1f5f9", fontSize:11, fontWeight: on ? 700 : 500,
                cursor:"pointer", whiteSpace:"nowrap" }}>
              {f.label}
            </button>
          );
        })}
        {source !== "none" && (
          <span style={{ fontSize:9, color:s.dim, alignSelf:"center", marginLeft:space.xs, display:"flex", alignItems:"center", gap:space.xs }}>
            <span style={{ display:"inline-block", width:6, height:6, borderRadius:"50%",
              background: source === "supabase" ? "#22c55e" : "#eab308" }} />
            {source === "supabase" ? "Live" : "Cached"}
          </span>
        )}
      </div>

      {events.length === 0 && (
        <StatusCard icon={CalendarDays} title={`No calendar data available for ${yr}.`} />
      )}

      {/* Event list grouped by month */}
      {[...grouped.entries()].map(([month, evts]) => {
        const allDone = evts.every(e => status(e.date) === "past");
        return (
          <div key={month}>
            <div style={{ display:"flex", justifyContent:"space-between", alignItems:"baseline",
              borderBottom:"2px solid " + (allDone ? "#334155" : s.acc),
              paddingBottom:space.xs, marginTop:space.lg, marginBottom:space.sm }}>
              <span style={{ fontSize:type.base, fontWeight:800, letterSpacing:2,
                color: allDone ? "#475569" : "#f8fafc" }}>{month}</span>
              <span style={{ fontSize:10, color:"#64748b" }}>
                {evts.length} event{evts.length !== 1 ? "s" : ""}
              </span>
            </div>
 
            {evts.map((ev, idx) => {
              const st = status(ev.date);
              const cat = CAT[ev.category] || CAT.General;
              const tb = typeBadge(ev.type);
              const isPast = st === "past", isNow = st === "now" && !ev.tbd;
              const gIdx = sorted.indexOf(ev);
              const isFirst = gIdx === firstActiveIdx;
              const eid = ev.date + "-" + idx;
              const isExp = expId === eid;
 
              return (
                <div key={eid}>
                {isFirst && (
                  <div style={{ display:"flex", alignItems:"center", gap:space.sm, margin:`${space.md}px 0 ${space.sm}px` }}>
                    <div style={{ flex:1, height:1, background:s.acc, opacity:0.4 }} />
                    <span style={{ fontSize:10, fontWeight:800, letterSpacing:1.5, color:s.acc }}>UP NEXT</span>
                    <div style={{ flex:1, height:1, background:s.acc, opacity:0.4 }} />
                  </div>
                )}
                <div ref={isFirst ? activeRef : null}
                  className="interactive"
                  onClick={() => {
                    if (!isExp) {
                      track(EVENTS.CALENDAR_EVENT_EXPANDED, {
                        event_title: ev.title, category: ev.category, event_type: ev.type,
                        status: st, is_bonus_eligible: !!ev.bonus,
                      });
                    }
                    setExpId(isExp ? null : eid);
                  }}
                  style={{
                    display:"grid", gridTemplateColumns:"52px 36px 1fr", gap:space.sm, alignItems:"start",
                    padding:`${space.sm}px ${space.sm}px`, margin:`${space.xs}px 0`, borderRadius:10, cursor:"pointer",
                    background: isNow ? "rgba(59,130,246,0.06)" : isExp ? "rgba(30,41,59,0.4)" : "transparent",
                    borderLeft: isNow ? "3px solid " + s.grn
                      : isFirst && !isNow ? "3px solid " + s.acc : "3px solid transparent",
                    opacity: isPast ? 0.4 : 1, transition:"all 0.15s",
                  }}
                  onMouseEnter={e => { if (!isPast) e.currentTarget.style.background = "rgba(30,41,59,0.5)"; }}
                  onMouseLeave={e => { e.currentTarget.style.background = isNow ? "rgba(59,130,246,0.06)" : "transparent"; }}
                >
                  {/* Date */}
                  <div style={{ textAlign:"right", paddingTop:space.xs }}>
                    <div style={{ fontSize:10, fontWeight:600, color: isPast ? "#475569" : isNow ? s.grn : s.dim, lineHeight:1.3 }}>
                      {fmtD(ev.date).split(" ")[0]}
                    </div>
                    <div style={{ fontSize: ev.tbd ? 12 : 17, fontWeight:800, color: isPast ? "#475569" : isNow ? s.grn : ev.tbd ? s.dim : "#f8fafc", lineHeight: ev.tbd ? 1.7 : 1.2 }}>
                      {ev.tbd ? "TBD" : fmtD(ev.date).split(" ")[1]}
                    </div>
                  </div>
 
                  {/* Icon */}
                  <div style={{
                    width:32, height:32, borderRadius:8,
                    background: isPast ? "#1e293b" : cat.color + "15",
                    border:"1px solid " + (isPast ? "#334155" : cat.color + "33"),
                    display:"flex", alignItems:"center", justifyContent:"center", fontSize:14, marginTop:space.xs,
                  }}>{cat.icon}</div>
 
                  {/* Content */}
                  <div style={{ minWidth:0 }}>
                    <div style={{ display:"flex", alignItems:"flex-start", gap:space.xs, flexWrap:"wrap" }}>
                      <span style={{ fontSize:type.base, fontWeight:700, lineHeight:1.3, flex:1,
                        color: isPast ? "#64748b" : isNow ? "#f8fafc" : "#e2e8f0" }}>{ev.title}</span>
                      <div style={{ display:"flex", gap:space.xs, flexShrink:0, marginTop:space.xs }}>
                        {ev.bonus && <span style={{ fontSize:8, fontWeight:700, padding:`${space.xs}px`, borderRadius:3,
                          background: isPast ? "#1e293b" : "rgba(234,179,8,0.12)",
                          color: isPast ? "#475569" : s.yel,
                          border:"1px solid " + (isPast ? "#334155" : "rgba(234,179,8,0.2)") }}>★ BONUS</span>}
                        <span style={{ fontSize:8, fontWeight:700, padding:`${space.xs}px`, borderRadius:3,
                          background: isPast ? "#1e293b" : tb.bg,
                          color: isPast ? "#64748b" : tb.color,
                          border:"1px solid " + (isPast ? "#334155" : tb.color + "33") }}>{tb.label}</span>
                      </div>
                    </div>
                    <div style={{ fontSize:type.sm, color: isPast ? "#475569" : "#94a3b8", marginTop:space.xs, lineHeight:1.4 }}>{ev.subtitle}</div>
                    {isPast && ev.result && <div style={{ marginTop:space.xs, fontSize:10, fontWeight:600, color:s.grn, opacity:0.8,
                      padding:`${space.xs}px ${space.sm}px`, background:"rgba(34,197,94,0.08)", borderRadius:4, display:"inline-block" }}>{ev.result}</div>}
                    <div style={{ marginTop:space.xs, display:"flex", gap:space.xs, alignItems:"center" }}>
                      <span style={{ fontSize:9, fontWeight:600, padding:`${space.xs}px ${space.sm}px`, borderRadius:10,
                        background: isPast ? "#1e293b" : cat.color + "12",
                        color: isPast ? "#475569" : cat.color }}>{ev.category}</span>
                      {isNow && <span style={{ fontSize:9, fontWeight:700, color:s.grn, display:"flex", alignItems:"center", gap:space.xs }}>
                        <span style={{ width:5, height:5, borderRadius:"50%", background:s.grn, display:"inline-block", animation:"calPulse 2s infinite" }}/>THIS WEEK
                      </span>}
                    </div>
                    {isExp && <div style={{ marginTop:space.sm, padding:`${space.sm}px`, borderRadius:10,
                      background:s.card, border:"1px solid " + s.bdr, fontSize:type.sm, color:s.mut, lineHeight:1.6 }}>
                      <div style={{ display:"grid", gridTemplateColumns:"auto 1fr", gap:`${space.xs}px ${space.md}px` }}>
                        <span style={{ color:s.dim, fontWeight:600 }}>Date</span>
                        <span>{ev.tbd ? `Not confirmed yet, expected around ${fmtD(ev.date)}`
                          : pD(ev.date).toLocaleDateString("en-US",{ weekday:"long", month:"long", day:"numeric", year:"numeric" })}</span>
                        <span style={{ color:s.dim, fontWeight:600 }}>Category</span>
                        <span style={{ color:cat.color }}>{cat.icon} {ev.category}</span>
                        <span style={{ color:s.dim, fontWeight:600 }}>Type</span>
                        <span style={{ color:tb.color }}>{tb.label}</span>
                        {ev.bonus && <><span style={{ color:s.dim, fontWeight:600 }}>Bonus</span>
                          <span style={{ color:s.yel }}>★ Eligible for Fantasy Life bonus points</span></>}
                        <span style={{ color:s.dim, fontWeight:600 }}>Status</span>
                        <span style={{ fontWeight:700, color: isPast ? s.dim : isNow ? s.grn : s.acc }}>
                          {ev.tbd ? "Date to be confirmed" : isPast ? "Completed" : isNow ? "Happening Now / This Week" : "Upcoming"}</span>
                      </div>
                    </div>}
                  </div>
                </div>
                </div>
              );
            })}
          </div>
        );
      })}
 
      {firstActiveIdx !== -1 && (
        <button
          onClick={() => activeRef.current?.scrollIntoView({ behavior:"smooth", block:"center" })}
          style={{
            position:"fixed", bottom:space.lg, right:space.lg, zIndex:50,
            display:"flex", alignItems:"center", gap:space.sm,
            background:s.card, border:"1px solid " + s.acc, borderRadius:999,
            padding:`${space.sm}px ${space.md}px`, color:s.acc, fontSize:12, fontWeight:700,
            cursor:"pointer", boxShadow:"0 8px 20px rgba(0,0,0,0.4)",
          }}>
          <Clock size={13} /> This Week
        </button>
      )}

      <style>{`@keyframes calPulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.4;transform:scale(.8)}}`}</style>
    </div>
  );
}
