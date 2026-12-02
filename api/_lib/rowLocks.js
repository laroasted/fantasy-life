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
// ones. If the fresh list is too short to keep every locked row at its
// position, the pick's stored rows are returned unchanged (unchanged: true).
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
// Loose title comparison, used only to pair a locked row whose title the
// commissioner edited with the provider row it came from (so that row isn't
// added back alongside it): ignores case, punctuation and featured-artist
// credits (so "Song X" and "Song X (feat. Y)" compare equal), then accepts
// only a near-identical spelling (a small typo fix). No "one title contains
// the other" rule: "Dune" and "Dune: Part Two" are different films.
function normTitle(t) {
  // Only credit annotations are dropped ("(feat. Y)", "[with Y]", " ft. Y").
  // Other qualifiers ("(Remix)", "(Live)", "(Taylor's Version)") mark a
  // different work and must keep the titles apart.
  return String(t || '').toLowerCase()
    .replace(/[\(\[]\s*(feat\.?|ft\.?|featuring|with)\b[^\)\]]*[\)\]]/g, ' ')
    .replace(/\s(feat\.?|ft\.?|featuring)\s.*$/, ' ')
    .replace(/[^a-z0-9]+/g, ' ').trim();
}
function editDistance(a, b) {
  var prev = [], cur, i, j;
  for (j = 0; j <= b.length; j++) prev[j] = j;
  for (i = 1; i <= a.length; i++) {
    cur = [i];
    for (j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}
function sameWork(a, b) {
  var x = normTitle(a), y = normTitle(b);
  if (!x || !y) return false;
  if (x === y) return true;
  var longer = x.length >= y.length ? x : y;
  // Short titles never fuzzy-match ("Up" vs "Us"); longer ones may differ by
  // about 15% of their length.
  return longer.length >= 5 && editDistance(x, y) <= Math.floor(longer.length * 0.15);
}

function applyRowLocks(o) {
  var locks = o.locks || {};
  var current = o.current || [];
  var next = o.next || [];
  var pinned = {}; // position -> row
  var claimed = {}; // index into next -> true
  var kept = 0;

  current.forEach(function (row, i) {
    var rowLocked = !!locks[o.rowPrefix + i];
    var lockedCols = Object.keys(o.fieldMap).filter(function (f) { return !!locks[o.fieldPrefix + i + '|' + f]; })
      .map(function (f) { return o.fieldMap[f]; });
    if (!rowLocked && lockedCols.length === 0) return;
    var key = o.keyOf(row);
    // The provider row this locked row stands for: same title, or, if the
    // commissioner edited the title, the one close match no other locked
    // row has claimed. That provider row is then not written a second time.
    var freshIdx = next.findIndex(function (n, k) { return !claimed[k] && o.keyOf(n) === key; });
    if (freshIdx === -1) {
      var close = next.map(function (n, k) { return k; }).filter(function (k) {
        return !claimed[k] && !current.some(function (c) { return o.keyOf(c) === o.keyOf(next[k]); }) && sameWork(next[k].title, row.title);
      });
      if (close.length === 1) freshIdx = close[0];
    }
    var fresh = freshIdx === -1 ? null : next[freshIdx];
    if (freshIdx !== -1) claimed[freshIdx] = true;
    var out;
    if (rowLocked) {
      out = Object.assign({}, row);
    } else {
      out = Object.assign({}, fresh || row);
      lockedCols.forEach(function (c) { out[c] = row[c]; });
    }
    pinned[i] = out;
    // Any other fresh copy under the kept row's own title is a duplicate.
    next.forEach(function (n, k) { if (!claimed[k] && o.keyOf(n) === o.keyOf(out)) claimed[k] = true; });
    kept++;
  });

  var rest = next.filter(function (n, k) { return !claimed[k]; });
  var maxPinned = Math.max.apply(null, [-1].concat(Object.keys(pinned).map(Number)));
  // A locked row keeps its lock only at its original position. If there
  // aren't enough fresh rows to fill the positions before it, writing it
  // earlier would leave its lock pointing at a different row (or none), and
  // the next run could overwrite it. Fail safe instead: keep this pick's
  // stored rows exactly as they are this run.
  var unpinnedBefore = 0;
  for (var p = 0; p <= maxPinned; p++) if (!pinned[p]) unpinnedBefore++;
  if (unpinnedBefore > rest.length) {
    return { rows: current.map(function (r) { return Object.assign({}, r); }), kept: kept, moved: 1, unchanged: true };
  }
  var rows = [];
  for (var pos = 0; pos <= maxPinned || rest.length > 0; pos++) {
    if (pinned[pos]) rows.push(pinned[pos]);
    else rows.push(rest.shift());
  }
  return { rows: rows, kept: kept, moved: 0, unchanged: false };
}

module.exports = { applyRowLocks };
