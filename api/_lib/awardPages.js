// Reading Wikipedia's ceremony pages, shared by the Oscar bonus
// (update-entertainment.js) and the Grammy bonus (update-billboard.js). How
// winners and nominees are read inside a block differs, so each keeps its own.

/**
 * The wikitext under one award category, or null. Categories on these pages
 * aren't headings: each is an `{{Award category|color|[[Name]]}}` marker in a
 * table. The keyword is matched against that marker line, and the block runs to
 * the next marker, table row or heading.
 */
function extractCategoryBlock(wikitext, categoryKeywords) {
  var lines = wikitext.split('\n');
  var markerRegex = /\{\{Award category\|/i;
  var startIdx = -1;
  for (var i = 0; i < lines.length; i++) {
    if (markerRegex.test(lines[i])) {
      var lower = lines[i].toLowerCase();
      if (categoryKeywords.some(function (k) { return lower.includes(k); })) { startIdx = i; break; }
    }
  }
  if (startIdx === -1) return null;
  var buffer = [];
  for (var j = startIdx + 1; j < lines.length; j++) {
    var line = lines[j];
    if (markerRegex.test(line)) break;   // next category's marker
    if (/^\s*\|-/.test(line)) break;     // table row separator
    if (/^={2,4}/.test(line)) break;     // next real heading
    buffer.push(line);
  }
  return buffer.length > 0 ? buffer.join('\n') : null;
}

module.exports = { extractCategoryBlock };
