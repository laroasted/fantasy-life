import { useEffect } from "react";

// Picks until this member is up: 0 = on the clock now, null = no picks left.
export function picksUntilTurn(session, memberId) {
  if (!session || !memberId) return null;
  const i = session.snake_order.findIndex((s, idx) => idx >= session.current_pick && s.memberId === memberId);
  return i === -1 ? null : i - session.current_pick;
}

// Puts "Your pick!" in the browser tab and buzzes the phone (Android only).
export function useTurnAlert(isMyTurn) {
  useEffect(() => {
    if (!isMyTurn) return undefined;
    const title = document.title;
    document.title = "⏰ Your pick! · " + title;
    try { navigator.vibrate?.([200, 100, 200]); } catch (e) { /* not allowed yet */ }
    return () => { document.title = title; };
  }, [isMyTurn]);
}
