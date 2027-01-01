// The commissioner's copy of a draft: one CSV with the draft order, every
// team, and all the picks in the order they were made.
import { CATEGORY_ORDER, CATEGORY_KEY_TO_ID } from "../constants/categories";

const ID_TO_KEY = Object.fromEntries(Object.entries(CATEGORY_KEY_TO_ID).map(([key, id]) => [id, key]));

const cell = (v) => {
  const s = v == null ? "" : String(v);
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};

// A live or practice draft's picks in the shape buildDraftCsv takes.
export function picksFromHistory(pickHistory, snakeOrder) {
  return pickHistory.map((h, i) => ({
    pickNum: i + 1,
    round: snakeOrder[i].round + 1,
    memberId: h.memberId,
    category: ID_TO_KEY[h.categoryId] || h.categoryId,
    pick: h.selection,
  }));
}

/**
 * @param {Array} members - [{ id, name }] in draft order
 * @param {Array} picks - [{ pickNum, round, memberId, category, pick }] in the order made
 */
export function buildDraftCsv({ seasonName, members, picks }) {
  const nameOf = Object.fromEntries(members.map((m) => [m.id, m.name]));
  const rows = [
    [`Fantasy Life ${seasonName} Draft`],
    [],
    ["DRAFT ORDER"],
    ["Slot", "Member"],
    ...members.map((m, i) => [i + 1, m.name]),
    [],
    ["EVERY PICK, IN ORDER"],
    ["Pick", "Round", "Pick in round", "Member", "Category", "Selection"],
    ...picks.map((p) => [p.pickNum, p.round, ((p.pickNum - 1) % members.length) + 1, nameOf[p.memberId] || p.memberId, p.category, p.pick]),
    [],
    ["TEAMS"],
    ["Member", ...CATEGORY_ORDER],
    ...members.map((m) => [m.name, ...CATEGORY_ORDER.map((cat) => (picks.find((p) => p.memberId === m.id && p.category === cat) || {}).pick)]),
  ];
  // The leading mark makes Excel read accented names correctly.
  return "\uFEFF" + rows.map((r) => r.map(cell).join(",")).join("\r\n");
}

// Phones get the share sheet ("Save to Files"), since a Home Screen app
// can't always download. Anything else gets a normal download.
export async function saveFile(name, text, type) {
  const file = new File([text], name, { type });
  if (window.matchMedia?.("(pointer: coarse)").matches && navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file] }); return; } catch (e) { if (e.name === "AbortError") return; }
  }
  const url = URL.createObjectURL(file);
  const a = document.createElement("a");
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
