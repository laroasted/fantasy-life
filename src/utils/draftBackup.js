// Copies of the live draft kept on every device that has it open, so a draft
// that is cancelled or lost can carry on from its last pick.
const KEY = "fl-draft-backups";
const MAX_BACKUPS = 3;
const MAX_AGE_MS = 7 * 86400000;

// The draft as a row that can be put back, or null if it doesn't add up:
// every pick must belong to the member whose turn it was.
export function cleanDraft(d) {
  if (!d || !Array.isArray(d.draft_order) || !Array.isArray(d.snake_order) || !Array.isArray(d.pick_history) || !d.season_name) return null;
  const { draft_order, snake_order, pick_history } = d;
  const ids = new Set(draft_order.map((m) => m && m.id));
  if (ids.size < 2 || snake_order.length === 0 || pick_history.length > snake_order.length) return null;
  if (!snake_order.every((s) => s && ids.has(s.memberId))) return null;
  const picks = {};
  for (let i = 0; i < pick_history.length; i++) {
    const h = pick_history[i];
    const key = h && h.memberId + "-" + h.categoryId;
    if (!h || h.memberId !== snake_order[i].memberId || !h.categoryId || !h.selection || picks[key]) return null;
    picks[key] = h.selection;
  }
  return {
    season_name: String(d.season_name), created_at: d.created_at, timer_duration: d.timer_duration || 120,
    draft_order, snake_order, pick_history, picks, current_pick: pick_history.length,
    status: pick_history.length === snake_order.length ? "complete" : "drafting",
  };
}

export function readDraftBackups(now = Date.now()) {
  try {
    return JSON.parse(localStorage.getItem(KEY) || "[]").filter((b) => now - b.savedAt < MAX_AGE_MS && cleanDraft(b.draft));
  } catch (e) { return []; }
}

// One copy per draft, newest first. A brand-new draft never pushes out the
// copy of the one before it.
export function saveDraftBackup(session, now = Date.now()) {
  const draft = cleanDraft(session);
  if (!draft || draft.current_pick === 0) return;
  const rest = readDraftBackups(now).filter((b) => b.draft.created_at !== draft.created_at);
  try { localStorage.setItem(KEY, JSON.stringify([{ savedAt: now, draft }, ...rest].slice(0, MAX_BACKUPS))); } catch (e) { /* storage full or off */ }
}

export function parseDraftBackup(text) {
  try { return cleanDraft(JSON.parse(text)); } catch (e) { return null; }
}
