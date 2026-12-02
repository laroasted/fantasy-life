// Honor Settings' row and field locks when a cron rebuilds a pick's detail
// rows from scratch (update-entertainment.js → film_entries,
// update-billboard.js → music_songs). Both crons delete and re-insert every
// row for a pick, so before this a commissioner's correction (a film's box
// office, a song's chart weeks) lasted only until the next run, lock or not.
//
// Lock keys are the ones SeasonSettings.jsx writes (its renderArrayEditor):
//   row lock:   "<cat>|<owner>|row<idx>"            (films)
//               "<cat>|<owner>|songs|row<idx>"      (Musician songs)
//   field lock: "<cat>|<owner>|d<idx>|<uiField>"
// where <idx> is the row's position in id order. storage.js and both crons
// read these tables ordered by id (an auto-increment, so insertion order),
// and the crons insert rows in list order, so a row's position survives the
// delete/re-insert. This helper keeps every locked row at its original
// position, so the lock goes on pointing at the same row after the rewrite.
//
// - A row lock keeps the stored row exactly as it is.
// - A field lock keeps just those fields; the rest of that row takes the
//   cron's fresh values when the cron has a row with the same key (title),
//   and otherwise keeps the stored row.
// - A fresh row with the same key as a kept row is dropped, so nothing is
//   listed twice.
// Unlocked rows come from the cron's list, in its order, around the kept
// ones.
//
// Underscore-prefixed directory: not a Vercel Serverless Function (Hobby
// 12-function cap, see AGENTS.md).

/**
 * @param {object} o
 * @param {Array}  o.current   rows now in the table for this pick, in read order (DB shape)
 * @param {Array}  o.next      rows the cron wants to write (DB shape)
 * @param {function} o.keyOf   row -> identity key (e.g. lower-cased title)
 * @param {object} o.locks     seasons.locks
 * @param {string} o.rowPrefix e.g. "Actor|Adam|row" or "Musician|Adam|songs|row"
 * @param {string} o.fieldPrefix e.g. "Actor|Adam|d"
 * @param {object} o.fieldMap  Settings UI field -> DB column
 * @returns {{ rows: Array, kept: number }}
 */
function applyRowLocks(o) {
  var locks = o.locks || {};
  var pinned = {}; // position -> row
  var pinnedKeys = {};
  var kept = 0;

  (o.current || []).forEach(function (row, i) {
    var rowLocked = !!locks[o.rowPrefix + i];
    var lockedCols = Object.keys(o.fieldMap).filter(function (f) { return !!locks[o.fieldPrefix + i + '|' + f]; })
      .map(function (f) { return o.fieldMap[f]; });
    if (!rowLocked && lockedCols.length === 0) return;
    var key = o.keyOf(row);
    var out;
    if (rowLocked) {
      out = Object.assign({}, row);
    } else {
      var fresh = (o.next || []).find(function (n) { return o.keyOf(n) === key; });
      out = Object.assign({}, fresh || row);
      lockedCols.forEach(function (c) { out[c] = row[c]; });
    }
    pinned[i] = out;
    pinnedKeys[key] = true;
    // A locked title can be renamed in Settings; drop the cron's copy under
    // the new name too.
    pinnedKeys[o.keyOf(out)] = true;
    kept++;
  });

  var rest = (o.next || []).filter(function (n) { return !pinnedKeys[o.keyOf(n)]; });
  var rows = [];
  var moved = 0;
  var maxPinned = Math.max.apply(null, [-1].concat(Object.keys(pinned).map(Number)));
  for (var pos = 0; pos <= maxPinned || rest.length > 0; pos++) {
    if (pinned[pos]) {
      if (rows.length !== pos) moved++;
      rows.push(pinned[pos]);
    } else if (rest.length > 0) {
      rows.push(rest.shift());
    }
    // else: fewer fresh rows than before, so a later locked row can't keep
    // its exact position; it's still kept, just earlier (counted in moved).
  }
  return { rows: rows, kept: kept, moved: moved };
}

module.exports = { applyRowLocks };
