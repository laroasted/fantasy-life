// Keeps a pick's breakdown rows (the lines in an expanded Scoreboard row) in
// step with what a cron just worked out. Used for sport_rounds
// (update-sports.js, update-college.js) and event_majors (update-events.js).
//
// - Rows are matched by name and updated in place. Unchanged rows aren't
//   rewritten.
// - Locks win: a locked bonus skips the pick, a locked row
//   (`<League>|<owner>|row<idx>`) or field (`<League>|<owner>|d<idx>|<field>`)
//   is left alone. idx is the row's position in display order, the same index
//   Settings and the Scoreboard use.
// - Display only: a failure is logged and never stops the scoring around it.

const { isFieldLocked, noteWriteError } = require('./scoring');

// Settings shows an empty text field as "—" and may save it that way, so the
// two count as equal. Otherwise a Settings save and the next cron run would
// keep flipping the row.
function blankDash(v) { return v === null || v === undefined || v === '' || v === '—' ? null : v; }

// Neither table has a unique key, so two runs at once can both add the same
// row. Each keeps only the lowest id per name, so they settle on one.
async function dedupeInsertedRows(supabase, { table, nameColumn, league }, pickId, names) {
  const { data: rows, error } = await supabase.from(table).select('id, ' + nameColumn).eq('pick_id', pickId).in(nameColumn, names);
  if (error || !rows) return;
  const seen = {}, extra = [];
  rows.slice().sort((a, b) => (a.id < b.id ? -1 : 1)).forEach((r) => {
    if (seen[r[nameColumn]]) extra.push(r.id); else seen[r[nameColumn]] = true;
  });
  if (extra.length === 0) return;
  const { error: delErr } = await supabase.from(table).delete().in('id', extra);
  noteWriteError(supabase, table + ' ' + league, delErr);
  if (delErr) console.error(`  ${league}: duplicate row cleanup failed for pick ${pickId}:`, delErr.message);
  else console.log(`  ${league}: removed ${extra.length} duplicate breakdown row(s) from a concurrent run`);
}

async function sync(supabase, opts) {
  const { table, nameColumn, orderColumn, textFields, league, picks, wantedFor, locks, memberNameById, orderFollowsWanted, afterPick } = opts;
  const jobs = picks.map((pick) => ({ pick, wanted: wantedFor(pick) || [] })).filter((j) => j.wanted.length > 0);
  if (jobs.length === 0) return;

  const { data: existing, error: readErr } = await supabase.from(table)
    .select(['id', 'pick_id', nameColumn, orderColumn, ...textFields, 'pts'].join(', ')).in('pick_id', jobs.map((j) => j.pick.id));
  noteWriteError(supabase, table + ' ' + league + ' read', readErr);
  if (readErr) { console.error(`  ${league}: ${table} read failed, skipping breakdown sync:`, readErr.message); return; }
  const byPick = {};
  (existing || []).forEach((row) => { (byPick[row.pick_id] = byPick[row.pick_id] || []).push(row); });

  let inserted = 0, changed = 0;
  for (const { pick, wanted } of jobs) {
    const ownerName = memberNameById[pick.member_id] || pick.member_id;
    if (isFieldLocked(locks, league, ownerName, 'bonus')) continue;
    const locked = (key) => !!locks[`${league}|${ownerName}|${key}`];
    const rows = (byPick[pick.id] || []).slice().sort((a, b) => (Number(a[orderColumn]) || 0) - (Number(b[orderColumn]) || 0));
    let lastOrder = rows.reduce((m, r) => Math.max(m, Number(r[orderColumn]) || 0), 0);
    const claimed = {}; // a stored row belongs to at most one wanted row
    const insertedNames = [];

    for (let w = 0; w < wanted.length; w++) {
      const { name, values, matches } = wanted[w];
      const isMatch = matches || ((stored) => stored === name);
      const idx = rows.findIndex((r, i) => !claimed[i] && isMatch(r[nameColumn]));
      if (idx >= 0) {
        claimed[idx] = true;
        if (locked('row' + idx)) continue;
        const row = rows[idx], patch = {};
        textFields.forEach((f) => {
          if (!locked(`d${idx}|${f}`) && blankDash(row[f]) !== blankDash(values[f])) patch[f] = values[f];
        });
        if (!locked(`d${idx}|pts`) && Number(row.pts) !== Number(values.pts)) patch.pts = values.pts;
        if (orderFollowsWanted && Number(row[orderColumn]) !== w + 1) patch[orderColumn] = w + 1;
        if (Object.keys(patch).length === 0) continue;
        const { error } = await supabase.from(table).update(patch).eq('id', row.id);
        noteWriteError(supabase, `${table} ${league} ${ownerName}`, error);
        if (error) console.error(`  ${league}: ${table} update failed for ${ownerName} / ${name}:`, error.message);
        else changed++;
      } else {
        lastOrder += 1;
        const order = orderFollowsWanted ? w + 1 : lastOrder;
        const { error } = await supabase.from(table).insert({ pick_id: pick.id, [nameColumn]: name, [orderColumn]: order, ...values });
        noteWriteError(supabase, `${table} ${league} ${ownerName}`, error);
        if (error) console.error(`  ${league}: ${table} insert failed for ${ownerName} / ${name}:`, error.message);
        else { inserted++; insertedNames.push(name); }
      }
    }
    if (insertedNames.length > 0) await dedupeInsertedRows(supabase, opts, pick.id, insertedNames);
    if (afterPick) await afterPick({ rows, wanted, ownerName });
  }
  if (inserted > 0 || changed > 0) console.log(`  ${league}: breakdown rows — ${inserted} added, ${changed} updated`);
}

/**
 * opts:
 *   table, nameColumn, orderColumn, textFields   the table's shape (pts is implied)
 *   league, picks, locks, memberNameById
 *   wantedFor(pick)      → [{ name, values, matches? }] in display order.
 *                          `matches(storedName)` replaces the exact-name match.
 *   orderFollowsWanted   true: every row's order is rewritten to its place in
 *                          the list. false: new rows go last, others keep theirs.
 *   afterPick({ rows, wanted, ownerName })       optional extra cleanup.
 */
async function syncBreakdownRows(supabase, opts) {
  try { await sync(supabase, opts); }
  catch (err) { console.error(`  ${opts.league}: breakdown row sync failed:`, err.message); }
}

const SPORT_ROUNDS = { table: 'sport_rounds', nameColumn: 'round_name', orderColumn: 'round_order', textFields: ['opponent', 'result', 'series', 'note'] };
const EVENT_MAJORS = { table: 'event_majors', nameColumn: 'event_name', orderColumn: 'event_order', textFields: ['result', 'score'] };

/** Turns `{ round_name, ...values }` rows into what wantedFor() returns. */
const roundsWanted = (rows) => (rows || []).map(({ round_name, ...values }) => ({ name: round_name, values }));

module.exports = { syncBreakdownRows, roundsWanted, SPORT_ROUNDS, EVENT_MAJORS };
