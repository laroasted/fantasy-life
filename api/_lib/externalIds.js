// Stored external entity IDs on picks (roadmap 6b; columns from
// supabase/phase26_pick_external_ids.sql, written at draft time by 6a).
//
// Helpers the scoring crons share so each one resolves a pick the same way:
//   1. selectPicks(): read picks with external_id/external_source, falling
//      back to the old column list if phase26 hasn't been run.
//   2. namesAgree(): the stored id is member-supplied (and a pick's name can
//      later be edited in Settings without touching its id), so an entity
//      resolved by id is only trusted when its name still agrees with the
//      pick. On a mismatch the cron logs a warning and matches by name, as
//      it always has. Nothing here ever zeroes a score.
//   3. backfillExternalId(): when a cron resolves a pick by name with an
//      unambiguous exact match, it may record that id so later runs use it.
//      Only fills a null id (conditional UPDATE ... WHERE external_id IS
//      NULL), never overwrites one, and never touches base/bonus.

const EXTERNAL_COLUMNS = 'external_id, external_source';

// PostgREST reports an unknown selected/updated column as 42703 ("column
// picks.external_id does not exist") or PGRST204 (schema cache). Same test
// as src/utils/draftPicks.js's isMissingExternalColumnError (that file is
// ESM, so it can't be required from here).
function isMissingExternalColumnError(error) {
  if (!error) return false;
  const msg = String(error.message || '');
  const mentionsColumn = /external_(id|source)/.test(msg);
  if (error.code === 'PGRST204' || error.code === '42703') return mentionsColumn;
  return mentionsColumn && /column/i.test(msg) && /(not find|does not exist)/i.test(msg);
}

// selectPicks(supabase, 'id, member_id, pick, base, bonus', (q) => q.eq(...))
// → { data, error, hasExternalColumns }. When phase26 isn't applied, the
// first select errors on the missing column and the same query is retried
// with the original column list, so the cron behaves exactly as before.
async function selectPicks(supabase, columns, applyFilters) {
  const first = await applyFilters(supabase.from('picks').select(columns + ', ' + EXTERNAL_COLUMNS));
  if (!first.error || !isMissingExternalColumnError(first.error)) {
    return { data: first.data, error: first.error, hasExternalColumns: !first.error };
  }
  console.warn('  picks.external_id not found (phase26 not applied?) — matching picks by name only');
  const retry = await applyFilters(supabase.from('picks').select(columns));
  return { data: retry.data, error: retry.error, hasExternalColumns: false };
}

// The pick's stored id when it is from `source`, else null.
function storedIdFor(pick, source) {
  if (!pick || pick.external_source !== source) return null;
  const id = pick.external_id == null ? '' : String(pick.external_id).trim();
  return id || null;
}

// Lowercase, accents folded ("Montréal" → "montreal"), punctuation dropped,
// whitespace collapsed.
function normalizeName(name) {
  return String(name || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

// True when the pick's text names the same entity as any of `names`,
// compared after normalizing. Deliberately equality only: a confirmed draft
// suggestion submits the entity's own name as the pick, so a real match is
// equal, and substring rules let "Texas" agree with "Texas Tech Red
// Raiders". Callers add their own looser check where one is safe (the team
// crons also accept their league's name matcher).
function namesAgree(pickName, names) {
  const pick = normalizeName(pickName);
  if (!pick) return false;
  return (names || []).some((n) => normalizeName(n) === pick);
}

// One run's backfill state: once a write fails because the columns don't
// exist, stop trying for the rest of the run.
function createBackfiller(supabase, { enabled = true, job = 'cron' } = {}) {
  let disabled = !enabled;
  let written = 0;
  async function backfill(pick, id, source) {
    if (disabled || !pick || pick.id == null || id == null || id === '') return false;
    if (pick.external_id) return false; // never overwrite
    try {
      const { data, error } = await supabase
        .from('picks')
        .update({ external_id: String(id), external_source: source })
        .eq('id', pick.id)
        .is('external_id', null)
        .select('id');
      if (error) {
        if (isMissingExternalColumnError(error)) disabled = true;
        console.warn('  ' + job + ': could not record external id for "' + pick.pick + '": ' + error.message);
        return false;
      }
      if (data && data.length > 0) {
        written++;
        console.log('  ' + job + ': recorded ' + source + ' ' + id + ' for "' + pick.pick + '"');
        return true;
      }
      return false;
    } catch (err) {
      console.warn('  ' + job + ': could not record external id for "' + pick.pick + '": ' + err.message);
      return false;
    }
  }
  return { backfill, count: () => written };
}

module.exports = {
  EXTERNAL_COLUMNS,
  isMissingExternalColumnError,
  selectPicks,
  storedIdFor,
  normalizeName,
  namesAgree,
  createBackfiller,
};
