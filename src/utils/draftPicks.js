// Draft pick → `picks` row plumbing, including the external entity ID a
// confirmed draft-lookup suggestion carries (roadmap 6a,
// supabase/phase26_pick_external_ids.sql). Pure functions so the finalize
// row building and the "SQL not applied yet" fallbacks are testable
// without rendering DraftTool.jsx.

// Must match the whitelist in phase26's submit_draft_pick and the
// `source` values api/draft-lookup.js emits.
export const EXTERNAL_SOURCES = ["espn_team", "tmdb_person", "musicbrainz_artist", "ticker"];

// A draft-lookup candidate ({ id, source, ... }) → { externalId,
// externalSource }, or null when it doesn't carry a usable pair. Null is
// the normal case: curated dropdown picks and raw typed Custom picks have
// no id, and scoring keeps matching those by name.
export function externalRefFromCandidate(candidate) {
  if (!candidate) return null;
  const id = candidate.id == null ? "" : String(candidate.id).trim();
  const source = candidate.source;
  if (!id || id.length > 64 || !EXTERNAL_SOURCES.includes(source)) return null;
  return { externalId: id, externalSource: source };
}

// External ref for one member's pick in one category, read back from
// pick_history (where submit_draft_pick, or the local mock draft, records
// it). Only trusted when the history entry's selection still equals the
// pick actually on the board, so an id can never end up attached to a
// different name than the one it was confirmed for.
export function externalRefForPick(pickHistory, memberId, categoryId, selection) {
  const list = Array.isArray(pickHistory) ? pickHistory : [];
  for (let i = list.length - 1; i >= 0; i--) {
    const h = list[i];
    if (!h || h.memberId !== memberId || h.categoryId !== categoryId) continue;
    if (h.selection !== selection) return null;
    return externalRefFromCandidate({ id: h.externalId, source: h.externalSource });
  }
  return null;
}

// One `picks` row per member per category, in CATEGORY_ORDER. Same rows
// handleFinalize always inserted, plus external_id/external_source (null
// unless the pick was a confirmed lookup suggestion).
export function buildPickRows({ yearNum, draftOrder, picks, pickHistory, categoryOrder, categoryKeyToId }) {
  const rows = [];
  categoryOrder.forEach((catKey) => {
    const catId = categoryKeyToId[catKey];
    draftOrder.forEach((m) => {
      const selection = picks[m.id + "-" + catId] || "—";
      const ref = externalRefForPick(pickHistory, m.id, catId, selection);
      rows.push({
        season_year: yearNum,
        member_id: m.id,
        category: catKey,
        pick: selection,
        base: 0,
        bonus: 0,
        // Do NOT include total — it's a generated column
        external_id: ref ? ref.externalId : null,
        external_source: ref ? ref.externalSource : null,
      });
    });
  });
  return rows;
}

// True when an insert failed only because phase26 hasn't been run yet
// (PostgREST: PGRST204 "Could not find the 'external_id' column of
// 'picks' in the schema cache"; Postgres: 42703 undefined_column).
export function isMissingExternalColumnError(error) {
  if (!error) return false;
  const msg = String(error.message || "");
  const mentionsColumn = /external_(id|source)/.test(msg);
  if (error.code === "PGRST204" || error.code === "42703") return mentionsColumn;
  return mentionsColumn && /column/i.test(msg) && /(not find|does not exist)/i.test(msg);
}

export function stripExternalColumns(rows) {
  return rows.map(({ external_id, external_source, ...rest }) => rest);
}

// True when an RPC call failed because the database has no function with
// the given parameter names, i.e. submit_draft_pick is still the
// pre-phase26 4-arg version (PostgREST PGRST202). Postgres never ran
// anything in that case, so retrying the old call shape is safe.
export function isMissingRpcSignatureError(error) {
  if (!error) return false;
  if (error.code === "PGRST202") return true;
  return /could not find the function/i.test(String(error.message || ""));
}

// Remembers, for this page load, that the database rejected the 6-arg
// submit_draft_pick, so later picks don't pay for a failed call first.
const rpcSupport = { externalIds: true };
export function _resetRpcSupportForTests() { rpcSupport.externalIds = true; }

// Calls submit_draft_pick through `rpc` (supabase.rpc). The two external
// params are sent only when there is an id to send, so a pick without one
// uses exactly the pre-phase26 call shape. If the database doesn't know
// the 6-arg version yet, the pick is retried without the id: the pick
// itself always matters more than its scoring hint.
// Returns the same { data, error } shape supabase.rpc does.
export async function callSubmitDraftPick(rpc, { expectedPick, categoryId, selection, isCustom, externalRef }) {
  const base = {
    p_expected_pick: expectedPick,
    p_category_id: categoryId,
    p_selection: selection,
    p_is_custom: !!isCustom,
  };
  const ref = externalRef && externalRefFromCandidate({ id: externalRef.externalId, source: externalRef.externalSource });
  if (ref && rpcSupport.externalIds) {
    const res = await rpc("submit_draft_pick", {
      ...base,
      p_external_id: ref.externalId,
      p_external_source: ref.externalSource,
    });
    if (!isMissingRpcSignatureError(res.error)) return res;
    rpcSupport.externalIds = false;
    console.warn("submit_draft_pick has no external-id params yet (phase26 not applied); picking without the id.");
  }
  return rpc("submit_draft_pick", base);
}

// Inserts finalize's pick rows through `insert` (rows => supabase
// .from("picks").insert(rows)). If phase26 hasn't added the columns yet,
// retries once without them. A failed insert writes nothing, so the retry
// can't duplicate rows. Returns { error, droppedExternalIds }.
export async function insertPickRowsWithFallback(insert, rows) {
  const { error } = await insert(rows);
  if (!isMissingExternalColumnError(error)) return { error: error || null, droppedExternalIds: false };
  console.warn("picks.external_id/external_source missing (phase26 not applied); inserting picks without them.");
  const retry = await insert(stripExternalColumns(rows));
  return { error: retry.error || null, droppedExternalIds: true };
}
