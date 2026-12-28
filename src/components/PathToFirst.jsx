import { useState, useEffect, useMemo } from "react";
import { Lock, ChevronRight } from "lucide-react";
import { theme, space, type, radius } from "../constants/theme";
import { CATEGORY_LABELS } from "../constants/categories";
import { supabasePublic } from "../utils/storage";
import { isPaywalled } from "../utils/helpers";
import { isDateTbd } from "../utils/seasonDates";
import { buildPathToFirst, resultDate } from "../utils/pathToFirst";

const localToday = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const fmtDate = (iso) => new Date(`${iso}T12:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric" });
const ordinal = (n) => {
  const tail = n % 100 > 10 && n % 100 < 14 ? "th" : { 1: "st", 2: "nd", 3: "rd" }[n % 10] || "th";
  return `${n}${tail}`;
};
const icon = (category) => (category === "base" ? "📊" : CATEGORY_LABELS[category].split(" ")[0]);
// "SEA Seahawks" reads better as "Seahawks" in a sentence-like row.
const shortPick = (pick) => pick.replace(/^[A-Z]{2,3} (?=[A-Z0-9])/, "");

// Deeper steps of theme.up/theme.down, which glare on theme.srf.
const HIT = "#0ea5e9", MISS = "#ea6c0c";

function ResultList({ heading, color, results, events, showOwner }) {
  if (results.length === 0) return null;
  const rows = results.map((r) => ({ ...r, date: resultDate(r, events) }))
    .sort((a, b) => (a.date || "9999").localeCompare(b.date || "9999"));
  return (
    <div style={{ minWidth: 0 }}>
      <div style={{ display: "flex", alignItems: "center", gap: space.sm, fontSize: 11, fontWeight: 600, color: theme.dim, marginBottom: space.xs }}>
        <span aria-hidden="true" style={{ width: 8, height: 8, borderRadius: 2, background: color, flexShrink: 0 }} />{heading}
      </div>
      {rows.map((r) => (
        <div key={`${r.owner}|${r.category}`} style={{ display: "flex", gap: space.sm, padding: `6px 0` }}>
          <span aria-hidden="true" style={{ width: 18, flexShrink: 0, fontSize: type.base }}>{icon(r.category)}</span>
          <div style={{ flex: 1, minWidth: 0, lineHeight: 1.35 }}>
            <div style={{ fontSize: type.base, fontWeight: 700, color: theme.txt }}>
              {shortPick(r.pick)}
              {showOwner && <span style={{ fontSize: 11, fontWeight: 400, color: theme.dim }}> {r.ownerName}</span>}
            </div>
            <div style={{ fontSize: type.sm, color: theme.dim }}>{r.text}</div>
          </div>
          {r.date && <span style={{ fontSize: 11, color: theme.dim, whiteSpace: "nowrap", paddingTop: 2 }}>{fmtDate(r.date)}</span>}
        </div>
      ))}
    </div>
  );
}

/**
 * The results a member needs to finish first. Shown inside their expanded
 * row in the Overall view. Never rendered for a paywalled member (Scoreboard
 * shows the paywall panel instead); if the member they're measured against
 * is paywalled, everything here is hidden, since it would give away roughly
 * how many points that member has.
 */
export default function PathToFirst({ seasonData, memberId, isMobile }) {
  const path = useMemo(() => buildPathToFirst(seasonData, memberId), [seasonData, memberId]);
  const [events, setEvents] = useState([]);
  const [option, setOption] = useState(0);
  const year = seasonData.year;
  const hasPath = !!path;

  // Dates are a bonus on top: if this fails the panel just omits them.
  // Upcoming only: a season's calendar holds two Oscars, one already past.
  useEffect(() => {
    if (!hasPath) return undefined;
    let cancelled = false;
    (async () => {
      try {
        const { data, error } = await supabasePublic.from("calendar_events")
          .select("*").eq("season_year", year).gte("event_date", localToday()).order("event_date");
        if (!cancelled && !error) setEvents((data || []).filter((e) => !isDateTbd(e)));
      } catch (e) {
        console.warn("PathToFirst: calendar_events fetch failed, omitting dates:", e);
      }
    })();
    return () => { cancelled = true; };
  }, [year, hasPath]);

  if (!path) return null;
  const { me, target, place, paths, threat, projectedGap } = path;
  const boxStyle = {
    background: theme.srf, borderRadius: radius.sm, padding: isMobile ? space.sm + space.xs : space.md, marginBottom: space.sm,
  };
  if (isPaywalled(seasonData, target.id)) {
    return (
      <div style={{ ...boxStyle, fontSize: type.sm, color: theme.dim, display: "flex", alignItems: "center", gap: space.xs }}>
        <Lock size={12} color={theme.yel} /> {target.name} is paywalled, so {me.name}'s path is hidden.
      </div>
    );
  }

  const current = paths[Math.min(option, paths.length - 1)];
  // Several one-result paths are really one list: any of them will do.
  const anyOne = paths.length > 1 && paths.every((p) => p.results.length === 1);
  const safe = current.results.length === 0;
  const results = anyOne ? paths.map((p) => p.results[0]) : safe && threat ? threat.results : current.results;
  const hits = results.filter((r) => r.kind === "need");
  const misses = results.filter((r) => r.kind === "miss");
  const goal = place === 1 ? "to win it all" : `to finish ${ordinal(place)}`;

  const title = safe ? `${me.name} is on course ${goal}` : `What ${me.name} needs ${goal}`;
  const gap = Math.abs(projectedGap);
  const standing = gap === 0 ? `Projected level with ${target.name}`
    : `Projected ${gap} ${projectedGap > 0 ? "behind" : "ahead of"} ${target.name}`;
  const lead = anyOne ? "Any one of these is enough"
    : safe && threat ? `Unless ${threat.name} gets all of these`
      : place > 1 ? `${standing}. 1st looks out of reach` : standing;
  const twoColumns = !isMobile && !anyOne && hits.length > 0 && misses.length > 0;

  return (
    <div style={boxStyle}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: space.sm, marginBottom: results.length ? space.md : 0 }}>
        <div style={{ minWidth: 0 }}>
          <div style={{ fontSize: type.md, fontWeight: 700, color: theme.txt, lineHeight: 1.3 }}>{title}</div>
          <div style={{ fontSize: type.sm, color: theme.dim }}>{lead}</div>
        </div>
        {paths.length > 1 && !anyOne && (
          <button type="button" onClick={() => setOption((option + 1) % paths.length)} aria-label="Show another way"
            style={{ display: "inline-flex", alignItems: "center", gap: 2, flexShrink: 0, cursor: "pointer", fontSize: 11, fontWeight: 700,
              color: theme.txt, background: theme.bdr, border: "none", borderRadius: radius.pill, padding: `6px ${space.sm}px 6px 12px` }}>
            Path {option + 1} of {paths.length} <ChevronRight size={12} />
          </button>
        )}
      </div>

      <div style={{ display: "grid", gridTemplateColumns: twoColumns ? "minmax(0, 1fr) minmax(0, 1fr)" : "minmax(0, 1fr)", gap: twoColumns ? space.lg : space.md }}>
        <ResultList heading={anyOne ? "If this happens" : "Has to happen"} color={HIT} results={hits} events={events} />
        <ResultList heading={anyOne ? "If this falls short" : "Has to fall short"} color={MISS} results={misses} events={events} showOwner />
      </div>

      <div style={{ fontSize: 11, color: theme.dim, marginTop: space.md }}>{`Works even if ${safe && threat ? threat.name : me.name}'s other picks add nothing more. Everyone else's are assumed to land as projected.`}</div>
    </div>
  );
}
