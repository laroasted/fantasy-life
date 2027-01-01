// Shown on the draft setup screen when this device holds a copy of a draft
// that isn't running any more. Only the commissioner can put one back.
import { useState, useRef } from "react";
import { History, Upload } from "lucide-react";
import { readDraftBackups, parseDraftBackup } from "../utils/draftBackup";
import { saveFile } from "../utils/draftExport";
import { theme, cardStyle, buttonStyle, space, type } from "../constants/theme";

export const downloadBackup = (draft) =>
  saveFile(`draft_backup_${draft.season_name}_pick${draft.current_pick}.json`, JSON.stringify(draft), "application/json");

export default function SavedDrafts({ isCommissioner, currentSeasonYear, onRestore }) {
  const [backups] = useState(() => readDraftBackups());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const fileRef = useRef(null);
  // A draft for the season already running was finalized, not lost.
  const open = (d) => !(parseInt(d.season_name, 10) <= currentSeasonYear);
  const list = backups.filter((b) => open(b.draft));

  const restore = async (draft) => {
    setBusy(true); setError("");
    const problem = await onRestore(draft);
    if (problem) { setError(problem); setBusy(false); }
  };
  const onFile = async (e) => {
    const file = e.target.files[0];
    e.target.value = "";
    if (!file) return;
    const draft = parseDraftBackup(await file.text());
    if (!draft) setError("That file isn't a complete draft backup.");
    else if (!open(draft)) setError(`That backup is for ${draft.season_name}, which has already been launched.`);
    else restore(draft);
  };
  if (!isCommissioner && list.length === 0) return null;
  const small = { ...buttonStyle(theme.srf), fontSize: 12, border: `1px solid ${theme.bdr}` };
  return (
    <div style={{ ...cardStyle, marginBottom: space.md, ...(list.length > 0 ? { border: "1px solid " + theme.yel } : {}) }}>
      {list.map(({ savedAt, draft }) => {
        const last = draft.pick_history[draft.pick_history.length - 1];
        const who = draft.draft_order.find((m) => m.id === last.memberId);
        return (
          <div key={savedAt} style={{ marginBottom: space.md }}>
            <div style={{ fontWeight: 700, display: "flex", alignItems: "center", gap: space.sm }}>
              <History size={16} color={theme.yel} /> Saved {draft.season_name} draft: {draft.current_pick} of {draft.snake_order.length} picks
            </div>
            <div style={{ fontSize: type.base, color: theme.dim, margin: `${space.xs}px 0 ${space.sm}px` }}>
              Last pick: {who ? who.name : last.memberId}, {last.selection}. Saved {new Date(savedAt).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}.
            </div>
            <div style={{ display: "flex", gap: space.sm, flexWrap: "wrap" }}>
              {isCommissioner && <button onClick={() => restore(draft)} disabled={busy} style={buttonStyle(theme.grn)}>{busy ? "Resuming…" : "Resume this draft"}</button>}
              <button onClick={() => downloadBackup(draft)} style={small}>Download backup</button>
            </div>
          </div>
        );
      })}
      {isCommissioner && (
        <>
          <button onClick={() => fileRef.current.click()} disabled={busy} style={{ ...small, display: "flex", alignItems: "center", gap: space.xs }}>
            <Upload size={13} /> Resume a draft from a backup file
          </button>
          <input ref={fileRef} type="file" accept=".json,application/json" onChange={onFile} style={{ display: "none" }} />
        </>
      )}
      {error && <div role="alert" style={{ color: theme.red, fontSize: type.base, marginTop: space.sm }}>{error}</div>}
    </div>
  );
}
