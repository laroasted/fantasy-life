// Draft-day checks on the Draft tab. The commissioner sees all the members;
// everyone else sees only what their own device still needs.
import { useState, useEffect, useCallback } from "react";
import { CheckCircle2, AlertTriangle, ClipboardCheck } from "lucide-react";
import { fetchDraftReadiness } from "../utils/push";
import { MEMBER_COLORS } from "../constants/members";
import { theme, cardStyle, buttonStyle, space, type } from "../constants/theme";

export function readinessOf(r) {
  if (!r) return { ok: false, text: "Not checked" };
  if (r.claim === "auto") {
    return r.devices > 0 ? { ok: true, text: "Ready" } : { ok: true, warn: true, text: "Can draft, but turn alerts are off" };
  }
  if (!r.onEmailList) return { ok: false, text: "Email isn't on the member list" };
  if (!r.claim) return { ok: false, text: "Hasn't signed in yet" };
  if (!r.emailMatches) return { ok: false, text: "Signed in with a different Google account than the one on the list" };
  // Opening the app verifies an old claim, but not one made by picking a name.
  return { ok: false, text: r.claim === "unchecked" ? "Needs to open the app once" : "Right account, but not verified yet" };
}

export function LeagueReadiness({ members }) {
  const [state, setState] = useState({ loading: true });
  const load = useCallback(async () => {
    setState((s) => ({ ...s, loading: true }));
    setState(await fetchDraftReadiness());
  }, []);
  useEffect(() => { load(); }, [load]);
  const rows = members.map((m) => ({ m, s: readinessOf(state.members && (state.members[m.id] || { claim: null, onEmailList: false, devices: 0 })) }));
  const ready = rows.filter((r) => r.s.ok).length;
  return (
    <div style={{ ...cardStyle, marginBottom: space.md }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: space.sm }}>
        <h3 style={{ margin: 0, fontSize: 16, display: "flex", alignItems: "center", gap: space.xs }}>
          <ClipboardCheck size={16} /> Who's ready{state.members ? ` (${ready} of ${members.length})` : ""}
        </h3>
        <button onClick={load} disabled={state.loading}
          style={{ ...buttonStyle(theme.srf), fontSize: 11, padding: `${space.xs}px ${space.sm}px`, border: `1px solid ${theme.bdr}` }}>
          {state.loading ? "Checking…" : "Check again"}
        </button>
      </div>
      {state.error && <div role="alert" style={{ color: theme.red, fontSize: type.base }}>Couldn't check: {state.error}</div>}
      {state.members && rows.map(({ m, s }) => {
        const color = !s.ok ? theme.red : s.warn ? theme.yel : theme.grn;
        const Icon = s.ok && !s.warn ? CheckCircle2 : AlertTriangle;
        return (
          <div key={m.id} style={{ display: "flex", alignItems: "center", gap: space.sm, padding: `${space.xs}px 0`, fontSize: type.base }}>
            <Icon size={14} color={color} style={{ flexShrink: 0 }} />
            <span style={{ fontWeight: 700, minWidth: 64, color: MEMBER_COLORS[m.id] }}>{m.name}</span>
            <span style={{ color: s.ok && !s.warn ? theme.dim : color }}>{s.text}</span>
          </div>
        );
      })}
      {state.members && ready < members.length && (
        <div style={{ fontSize: 11, color: theme.dim, marginTop: space.sm }}>You can always make a pick for anyone who can't.</div>
      )}
    </div>
  );
}

export function MyReadiness({ signedIn, memberId, onSignIn, pushSupported, pushEnabled, onEnablePush, pushBusy }) {
  let text, action = null;
  if (!signedIn) {
    text = "Sign in to make your own picks.";
    action = <button onClick={onSignIn} style={buttonStyle(theme.acc)}>Sign in with Google</button>;
  } else if (!memberId) {
    text = "You're signed in, but this email isn't linked to a league member. Ask the commissioner to add it, then sign in again.";
  } else if (pushSupported && !pushEnabled) {
    text = "Get an alert when it's your turn.";
    action = <button onClick={onEnablePush} disabled={pushBusy} style={buttonStyle(theme.acc)}>{pushBusy ? "Turning on…" : "Turn on alerts"}</button>;
  } else if (!pushSupported && /iPhone|iPad/.test(navigator.userAgent)) {
    text = "For turn alerts on iPhone, tap Share, then Add to Home Screen, and open the app from there.";
  } else return null;
  return (
    <div style={{ ...cardStyle, marginBottom: space.md, border: "1px solid " + theme.yel, display: "flex", alignItems: "center", gap: space.md, flexWrap: "wrap" }}>
      <span style={{ flex: "1 1 200px", fontSize: type.base, color: theme.txt }}>{text}</span>
      {action}
    </div>
  );
}
