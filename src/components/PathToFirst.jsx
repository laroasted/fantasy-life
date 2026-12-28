import { useState, useEffect, useMemo } from "react";
import { Lock } from "lucide-react";
import { theme, font, space, type, radius } from "../constants/theme";
import { CATEGORY_LABELS } from "../constants/categories";
import { supabasePublic } from "../utils/storage";
import { isPaywalled } from "../utils/helpers";
import { buildPathToFirst, nextBonusEvents } from "../utils/pathToFirst";

const localToday = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const fmtDate = (iso) => new Date(`${iso}T12:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric" });

const CHASE = {
  close: "Within reach",
  own_upside: "Needs upsets",
  needs_help: "Needs help",
  long_shot: "Long shot",
};
// One color per side of the race, used for its bar segment and its list.
// Deeper steps of theme.up/theme.down: those glare as large fills on theme.srf.
const GAIN = "#0ea5e9", MISS = "#ea6c0c";

const names = (list) => list.length < 2 ? list.join("") : `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}`;
const icon = (category) => CATEGORY_LABELS[category].split(" ")[0];

function Row({ emoji, label, title, date, value }) {
  return (
    <div title={title} style={{ display: "flex", alignItems: "baseline", gap: space.sm, padding: `${space.xs}px 0`, fontSize: type.sm }}>
      <span aria-hidden="true" style={{ width: 18, flexShrink: 0 }}>{emoji}</span>
      <span style={{ flex: 1, minWidth: 0, color: theme.txt, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{label}</span>
      {date && <span style={{ color: theme.dim, fontSize: 11, whiteSpace: "nowrap" }}>{date}</span>}
      <b style={{ color: theme.txt, width: 32, textAlign: "right", flexShrink: 0, fontVariantNumeric: "tabular-nums" }}>{value}</b>
    </div>
  );
}

function Side({ color, heading, rows, empty }) {
  return (
    <div style={{ minWidth: 0 }}>
      <div style={{ display: "flex", alignItems: "center", gap: space.sm, fontSize: 11, fontWeight: 600, color: theme.dim, marginBottom: space.xs }}>
        <span aria-hidden="true" style={{ width: 8, height: 8, borderRadius: 2, background: color, flexShrink: 0 }} />{heading}
      </div>
      {rows.length === 0
        ? <div style={{ fontSize: type.sm, color: theme.dim, padding: `${space.xs}px 0` }}>{empty}</div>
        : rows.map((r) => <Row key={r.key} {...r} />)}
    </div>
  );
}

/**
 * The gap as a finish line. Blue is what the chaser could gain, orange is
 * what the leader could lose; the race is open if the fill passes the line.
 */
function GapBar({ gap, gain, miss, label }) {
  const scale = Math.max(gap, gain + miss, 1) * 1.04;
  const pct = (v) => `${(v / scale) * 100}%`;
  const at = Math.min(100, (gap / scale) * 100);
  return (
    <div role="img" aria-label={label} style={{ position: "relative", paddingTop: 18, margin: `${space.md}px 0` }}>
      <div style={{ display: "flex", gap: 2, height: 10, borderRadius: radius.pill, overflow: "hidden", background: theme.bdr }}>
        <div style={{ width: pct(gain), background: GAIN }} />
        <div style={{ width: pct(miss), background: MISS, borderRadius: "0 4px 4px 0" }} />
      </div>
      <div style={{ position: "absolute", left: `${at}%`, top: 14, bottom: -4, width: 2, marginLeft: -1, background: theme.txt, boxShadow: `0 0 0 2px ${theme.srf}` }} />
      <div style={{ position: "absolute", left: `${Math.min(97, Math.max(3, at))}%`, top: -3, transform: "translateX(-50%)", fontSize: 11, fontWeight: 700, color: theme.txt }}>1st</div>
    </div>
  );
}

/**
 * What a member needs to finish first. Shown inside their expanded row in
 * the Overall view. Never rendered for a paywalled member (Scoreboard shows
 * the paywall panel instead); a paywalled TARGET hides everything here that
 * would give away their numbers.
 */
export default function PathToFirst({ seasonData, memberId, isMobile }) {
  const path = useMemo(() => buildPathToFirst(seasonData, memberId), [seasonData, memberId]);
  const [events, setEvents] = useState({});
  const year = seasonData.year;
  const hasPath = !!path;

  // Dates are a bonus on top: if this fails the panel just omits them.
  useEffect(() => {
    if (!hasPath) return undefined;
    let cancelled = false;
    const today = localToday();
    (async () => {
      try {
        const { data, error } = await supabasePublic.from("calendar_events")
          .select("title, event_date, category, is_bonus_eligible")
          .eq("season_year", year).gte("event_date", today).order("event_date");
        if (!cancelled && !error) setEvents(nextBonusEvents(data, today));
      } catch (e) {
        console.warn("PathToFirst: calendar_events fetch failed, omitting dates:", e);
      }
    })();
    return () => { cancelled = true; };
  }, [year, hasPath]);

  if (!path) return null;
  const { me, target, isLeader } = path;
  const boxStyle = {
    background: theme.srf, borderRadius: radius.sm, padding: isMobile ? space.sm : space.md, marginBottom: space.sm,
  };
  const title = isLeader ? "Staying in 1st" : "Path to 1st";

  if (isPaywalled(seasonData, target.id)) {
    return (
      <div style={boxStyle}>
        <div style={{ fontSize: type.base, fontWeight: 700, color: theme.txt, marginBottom: space.xs }}>{title}</div>
        <div style={{ fontSize: type.sm, color: theme.dim, display: "flex", alignItems: "center", gap: space.xs }}>
          <Lock size={12} color={theme.yel} /> {target.name} is paywalled, so this comparison is hidden.
        </div>
      </div>
    );
  }

  // Same picture from either side: whoever is behind chases whoever leads.
  const chaser = isLeader ? target : me;
  const leader = isLeader ? me : target;
  const swingGain = Math.round(chaser.swingUp), swingMiss = Math.round(leader.swingDown);
  const toRow = (sign, key) => (c) => ({
    key: c.category, emoji: icon(c.category), label: c.pick, title: c.note || undefined,
    date: events[c.category] && fmtDate(events[c.category].date), value: `${sign}${c[key]}`,
  });
  const listFor = (chances, key, sign, swing) => chances.filter((c) => c[key] > 0)
    .sort((a, b) => b[key] - a[key]).map(toRow(sign, key))
    .concat(swing > 0 ? [{ key: "swing", emoji: "📊", label: "Base points", value: `${sign}${swing}` }] : []);
  const gains = listFor(chaser.chances, "extra", "+", swingGain);
  const misses = listFor(leader.chances, "atRisk", "−", swingMiss);
  const counted = me.chances.filter((c) => c.projectedAdd > 0).sort((a, b) => b.projectedAdd - a.projectedAdd);
  // Paywalled members are left out: how close they are would hint at their score.
  const threats = path.threats.filter((t) => t.id !== target.id && !isPaywalled(seasonData, t.id)).map((t) => t.name);

  const gap = Math.abs(path.projectedGap);
  const today = path.currentGap === 0 ? "Level today"
    : `${Math.abs(path.currentGap)} ${path.currentGap > 0 ? "back" : "clear"} today`;

  return (
    <div style={boxStyle}>
      <div style={{ display: "flex", alignItems: "center", gap: space.md }}>
        <div style={{ fontFamily: font.display, fontSize: 40, lineHeight: 1, fontWeight: 800, color: theme.txt }}>{gap === 0 ? "<1" : gap}</div>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: type.base, fontWeight: 700, color: theme.txt }}>{isLeader ? "clear of" : "back of"} {target.name}</div>
          <div style={{ fontSize: 11, color: theme.dim }}>projected · {today}</div>
        </div>
        {path.chase && (
          <span style={{ fontSize: 11, fontWeight: 700, color: theme.txt, background: theme.bdr, borderRadius: radius.pill, padding: `${space.xs}px ${space.sm}px`, whiteSpace: "nowrap" }}>
            {CHASE[path.chase]}
          </span>
        )}
      </div>

      <GapBar gap={leader.projected - chaser.projected} gain={chaser.extra + chaser.swingUp} miss={leader.atRisk + leader.swingDown}
        label={`${chaser.name} is projected ${gap} points behind ${leader.name}. Beating projections could add up to ${Math.round(chaser.extra + chaser.swingUp)}, and ${leader.name} missing could close up to ${Math.round(leader.atRisk + leader.swingDown)}.`} />

      <div style={{ display: "grid", gridTemplateColumns: isMobile ? "minmax(0, 1fr)" : "minmax(0, 1fr) minmax(0, 1fr)", gap: isMobile ? space.md : space.lg }}>
        <Side color={GAIN} heading={`If ${chaser.name} beats projections`} rows={gains} empty="Nothing left to gain" />
        <Side color={MISS} heading={`If ${leader.name} misses`} rows={misses} empty="Nothing left to lose" />
      </div>

      <details style={{ marginTop: space.sm, fontSize: 11, color: theme.dim, lineHeight: 1.6 }}>
        <summary style={{ cursor: "pointer" }}>More detail</summary>
        {counted.length > 0 && <div>Already counted for {me.name}: {counted.map((c) => `${c.pick} +${c.projectedAdd}`).join(", ")}.</div>}
        {path.alsoToPass.length > 0 && <div>Also projected ahead: {names(path.alsoToPass.map((m) => m.name))}.</div>}
        {threats.length > 0 && <div>{names(threats)} could also catch {me.name}.</div>}
        <div>The race is open if the bar reaches the 1st line. These are best cases, not odds. Stock moves and surprise award nominations aren't counted.</div>
      </details>
    </div>
  );
}
