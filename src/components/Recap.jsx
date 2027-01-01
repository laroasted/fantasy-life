// The Recap tab: one season's draft, or the league's whole history.
import { useState } from "react";
import DraftRecap from "./DraftRecap";
import LeagueHistory from "./LeagueHistory";
import { theme, radius, space, type } from "../constants/theme";
import { track, EVENTS } from "../utils/analytics";

const SECTIONS = [["season", "Draft recap"], ["history", "League history"]];

export default function Recap({ seasonYear, isCommissioner }) {
  const [section, setSection] = useState("season");
  return (
    <div style={{ maxWidth: 760, margin: "0 auto" }}>
      <div style={{ display: "flex", marginBottom: space.lg, background: theme.srf, borderRadius: radius.sm, padding: space.xs }}>
        {SECTIONS.map(([id, label]) => (
          <button key={id} aria-pressed={section === id}
            onClick={() => { track(EVENTS.DRAFT_RECAP_VIEW_CHANGED, { view: id }); setSection(id); }}
            style={{ flex: 1, padding: space.sm, border: "none", borderRadius: radius.sm, cursor: "pointer", fontSize: type.base, fontWeight: 700,
              background: section === id ? theme.card : "transparent", color: section === id ? theme.acc : theme.dim }}>
            {label}
          </button>
        ))}
      </div>
      {section === "season" ? <DraftRecap seasonYear={seasonYear} isCommissioner={isCommissioner} /> : <LeagueHistory />}
    </div>
  );
}
