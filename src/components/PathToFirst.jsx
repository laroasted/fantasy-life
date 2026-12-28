import { useState, useEffect, useMemo } from "react";
import { Lock } from "lucide-react";
import { theme, space, type, radius } from "../constants/theme";
import { CATEGORY_LABELS } from "../constants/categories";
import { supabasePublic } from "../utils/storage";
import { isPaywalled } from "../utils/helpers";
import { buildPathToFirst, nextBonusEvents } from "../utils/pathToFirst";

const pts = (n) => `${n} ${n === 1 ? "pt" : "pts"}`;
const localToday = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const fmtDate = (iso) => new Date(`${iso}T12:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric" });

const CHASE = {
  close: { label: "Within reach", color: theme.up },
  own_upside: { label: "Needs your upsets", color: theme.acc },
  needs_help: { label: "Needs help", color: theme.down },
  long_shot: { label: "Long shot", color: theme.dim },
};

function chaseSentence(path) {
  const { chase, me, target, shortfall } = path;
  if (chase === "close") return `Ordinary swings in the standings could close this before the season ends.`;
  if (chase === "own_upside") return `${me.name} can get there without help, but only by beating these projections.`;
  if (chase === "needs_help") return `${me.name}'s own picks can't cover it alone. ${target.name} also has to miss some projected bonuses.`;
  return `Even if everything below goes ${me.name}'s way and ${target.name}'s projected bonuses all miss, it still comes up about ${pts(shortfall)} short.`;
}

function gapSentence(path) {
  const { currentGap, projectedGap, target, me } = path;
  const today = currentGap > 0 ? `${pts(currentGap)} behind ${target.name} today`
    : currentGap < 0 ? `${pts(-currentGap)} ahead of ${target.name} today` : `Tied with ${target.name} today`;
  const g = Math.abs(projectedGap);
  const ahead = me.projected >= target.projected;
  const final = g === 0 ? "less than a point apart in the projected final"
    : `${pts(g)} ${ahead ? "ahead" : "behind"} in the projected final`;
  return `${today}, ${final}.`;
}

const headingStyle = { fontSize: type.sm, fontWeight: 700, color: theme.txt, marginBottom: space.xs };

function ChanceRow({ chance, value, detail, event }) {
  return (
    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: space.sm, padding: `${space.xs}px 0` }}>
      <div style={{ minWidth: 0 }}>
        <div style={{ fontSize: type.sm, color: theme.txt }}>
          <span style={{ color: theme.dim }}>{CATEGORY_LABELS[chance.category]}</span> <b>{chance.pick}</b>
        </div>
        <div style={{ fontSize: 11, color: theme.dim }}>{detail}</div>
        {event && <div style={{ fontSize: 11, color: theme.mut }}>Next: {event.title}, {fmtDate(event.date)}</div>}
      </div>
      <b style={{ fontSize: type.sm, color: theme.txt, whiteSpace: "nowrap", flexShrink: 0 }}>{value}</b>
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
        <div style={headingStyle}>{title}</div>
        <div style={{ fontSize: type.sm, color: theme.dim, display: "flex", alignItems: "center", gap: space.xs }}>
          <Lock size={12} color={theme.yel} /> {target.name} is paywalled, so this comparison is hidden.
        </div>
      </div>
    );
  }

  const chase = path.chase && CHASE[path.chase];
  const mine = me.chances.slice().sort((a, b) => (b.projectedAdd + b.extra) - (a.projectedAdd + a.extra));
  const theirs = target.chances.filter((c) => c.atRisk > 0).sort((a, b) => b.atRisk - a.atRisk);
  // Paywalled members are left out: how close they are would hint at their score.
  const threats = path.threats.filter((t) => !isPaywalled(seasonData, t.id));
  const alsoToPass = path.alsoToPass.map((m) => m.name);
  const swing = Math.round(me.swingUp);

  return (
    <div style={boxStyle}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: space.sm, marginBottom: space.xs }}>
        <div style={{ fontSize: type.base, fontWeight: 700, color: theme.txt }}>{title}</div>
        {chase && (
          <span style={{ fontSize: 11, fontWeight: 700, color: chase.color, border: `1px solid ${chase.color}55`, borderRadius: radius.pill, padding: `2px ${space.sm}px`, whiteSpace: "nowrap" }}>
            {chase.label}
          </span>
        )}
      </div>
      <div style={{ fontSize: type.sm, color: theme.txt, lineHeight: 1.5 }}>
        {gapSentence(path)}{" "}
        {!isLeader && chaseSentence(path)}
        {isLeader && (threats.length > 0
          ? `Still able to catch ${me.name}: ${threats.map((t) => t.name).join(", ")}.`
          : `Nobody else can catch ${me.name} on the outcomes counted here.`)}
      </div>
      {alsoToPass.length > 0 && (
        <div style={{ fontSize: 11, color: theme.dim, marginTop: space.xs }}>Also projected ahead: {alsoToPass.join(", ")}.</div>
      )}

      <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "1fr 1fr", gap: space.md, marginTop: space.md }}>
        <div>
          <div style={headingStyle}>What {me.name} can still win</div>
          {mine.length === 0 && <div style={{ fontSize: 11, color: theme.dim }}>No bonuses left that the projections or results point to.</div>}
          {mine.map((c) => (
            <ChanceRow key={c.category} chance={c} event={events[c.category]}
              value={`up to +${Math.round((c.projectedAdd + c.extra) * 10) / 10}`}
              detail={c.projectedAdd > 0
                ? `${c.note || "Projected"} (+${c.projectedAdd} already in the projection)`
                : "Still alive, but nothing projected"} />
          ))}
          {swing > 0 && (
            <div style={{ fontSize: 11, color: theme.dim, marginTop: space.xs }}>
              A good run in the regular standings could add about {pts(swing)} more.
            </div>
          )}
        </div>
        <div>
          <div style={headingStyle}>What {target.name} still has to win</div>
          {theirs.length === 0
            ? <div style={{ fontSize: 11, color: theme.dim }}>Nothing. {target.name}'s projected bonuses are already banked.</div>
            : theirs.map((c) => (
              <ChanceRow key={c.category} chance={c} event={events[c.category]}
                value={`−${c.atRisk} if it misses`} detail={c.note || "Projected"} />
            ))}
        </div>
      </div>

      <div style={{ fontSize: type.xs, color: theme.dim, marginTop: space.md, lineHeight: 1.5 }}>
        Estimates, not odds. Projections update daily. Stock moves and surprise award nominations aren't counted.
      </div>
    </div>
  );
}
