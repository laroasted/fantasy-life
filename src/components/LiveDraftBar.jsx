// Shown on every tab but Draft while a draft is running, so nobody misses
// their turn because they were looking at the scoreboard.
import { useState, useEffect } from "react";
import { Target } from "lucide-react";
import { fetchDraftSession, subscribeDraftSession } from "../utils/storage";
import { picksUntilTurn, useTurnAlert } from "../utils/draftTurn";
import { theme, cardStyle, space, type } from "../constants/theme";

export default function LiveDraftBar({ memberId, onOpen }) {
  const [session, setSession] = useState(null);
  useEffect(() => {
    let cancelled = false;
    const apply = (row) => { if (!cancelled && row !== undefined) setSession(row); };
    const refresh = () => fetchDraftSession().then(apply);
    const onVisible = () => { if (document.visibilityState === "visible") refresh(); };
    refresh();
    const unsubscribe = subscribeDraftSession(apply, refresh);
    document.addEventListener("visibilitychange", onVisible);
    return () => { cancelled = true; unsubscribe(); document.removeEventListener("visibilitychange", onVisible); };
  }, []);
  // Realtime can go quiet without saying so. Only worth checking mid-draft.
  const live = !!session && session.status !== "complete";
  useEffect(() => {
    if (!live) return undefined;
    const id = setInterval(() => fetchDraftSession().then((row) => { if (row !== undefined) setSession(row); }), 30000);
    return () => clearInterval(id);
  }, [live]);

  const wait = live ? picksUntilTurn(session, memberId) : null;
  useTurnAlert(wait === 0);
  if (!live) return null;
  const onClock = session.draft_order.find((m) => m.id === session.snake_order[session.current_pick]?.memberId);
  return (
    <button onClick={onOpen} style={{ ...cardStyle, width: "100%", marginBottom: space.md, padding: space.md, cursor: "pointer",
      display: "flex", alignItems: "center", gap: space.sm, textAlign: "left", fontSize: type.base, color: theme.txt,
      border: `2px solid ${wait === 0 ? theme.grn : theme.acc}` }}>
      <Target size={16} color={wait === 0 ? theme.grn : theme.acc} style={{ flexShrink: 0 }} />
      <span style={{ flex: 1 }}>
        {wait === 0 ? <b style={{ color: theme.grn }}>You're on the clock!</b>
          : <><b>The draft is live.</b> {onClock ? onClock.name : "Someone"} is picking{wait ? `. You're up in ${wait} ${wait === 1 ? "pick" : "picks"}` : ""}.</>}
      </span>
      <b style={{ color: theme.acc, flexShrink: 0 }}>{wait === 0 ? "Pick now" : "Open"}</b>
    </button>
  );
}
