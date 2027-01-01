// Musician names: matching a pick to chart and Grammy credits, and telling a
// misspelled pick apart from an artist who simply hasn't charted.

const { normalizeStr } = require('./pickMatch');

// MusicBrainz asks API clients to identify the application.
const MUSICBRAINZ_USER_AGENT = 'FantasyLifeHub/1.0 (+https://github.com/laroasted/fantasy-life)';

// The chart data drops accents ("Beyonce", "ROSALIA") while MusicBrainz, which
// the draft's suggestions come from, keeps them ("Beyoncé", "ROSALÍA"). Accents,
// case and punctuation therefore never count: "A$AP Rocky" = "asap rocky",
// "P!nk" = "pink", "JAY‐Z" = "jay z".
function foldArtist(name) {
  const folded = normalizeStr(String(name || ''))
    .replace(/\$/g, 's').replace(/(\w)!(?=\w)/g, '$1i').replace(/['’‘]/g, '')
    .replace(/ø/g, 'o').replace(/æ/g, 'ae').replace(/ß/g, 'ss')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  return folded || String(name || '').toLowerCase().trim(); // a name that is all symbols
}

// True when `credit` ("Kendrick Lamar & SZA") includes the picked artist.
// Whole words only, so "Pink" isn't BLACKPINK and "Ye" isn't Yeat.
function artistMatches(pickedArtist, credit) {
  const picked = foldArtist(pickedArtist);
  if (!picked) return false;
  const inCredit = (name) => (' ' + foldArtist(credit) + ' ').includes(' ' + name + ' ');
  return inCredit(picked) || (picked.startsWith('the ') && inCredit(picked.slice(4)));
}

// Edits (insert, delete, replace, or swap two neighbours) to turn a into b.
function editDistance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const same = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + same);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}

const CREDIT_SEPARATOR = /\s*(?:,|&|\+|\/)\s*|\s+(?:featuring|feat\.?|ft\.?|with|and|x)\s+/i;

// The charting artist a pick looks like a typo of ("The Weekend" → "The
// Weeknd"), or null. One edit, or two for names of 10+ letters; names under 6
// are skipped, since short real names are often one letter apart.
function nearestChartArtist(pickName, credits) {
  const picked = foldArtist(pickName);
  if (picked.length < 6) return null;
  let best = null, bestDistance = picked.length >= 10 ? 3 : 2;
  const names = new Set(credits.flatMap((c) => [c, ...String(c).split(CREDIT_SEPARATOR)]));
  names.forEach((name) => {
    const folded = foldArtist(name);
    if (Math.abs(folded.length - picked.length) >= bestDistance) return;
    const distance = editDistance(picked, folded);
    if (distance > 0 && distance < bestDistance) { best = name.trim(); bestDistance = distance; }
  });
  return best;
}

const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// MusicBrainz artist search. It often answers 503 "busy", so that is retried.
// Returns a list, or null when it never answered: unknown, not "no such artist".
async function searchArtists(query, { limit = 6, tries = 2, waitMs = 1100 } = {}) {
  const url = 'https://musicbrainz.org/ws/2/artist?query=' + encodeURIComponent(query) + '&fmt=json&limit=' + limit;
  for (let i = 0; i < tries; i++) {
    if (i > 0) await pause(waitMs);
    try {
      const res = await fetch(url, { headers: { 'User-Agent': MUSICBRAINZ_USER_AGENT }, signal: AbortSignal.timeout(5000) });
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.artists)) return data.artists;
      } else if (res.status !== 503 && res.status !== 429) return null;
    } catch (err) { console.warn('MusicBrainz search failed:', err.message); }
  }
  return null;
}

/**
 * Checks picks with no chart weeks ([{ member, pick }]). Returns the ones that
 * look wrong, with a `suggestion` when there's a likely right name. A pick
 * MusicBrainz knows by exactly that name just hasn't charted. One it knows only
 * as an alias ("J-Lo") is reported, because charts print the main name. If
 * MusicBrainz can't be reached or time runs out, the pick is left out.
 */
async function findMisspelledArtists(picks, credits, { budgetMs = 20000, waitMs = 1100 } = {}) {
  const wrong = [], stopAt = Date.now() + budgetMs;
  let asked = 0;
  for (const { member, pick } of picks) {
    const near = nearestChartArtist(pick, credits);
    if (near) { wrong.push({ member, pick, suggestion: near }); continue; }
    if (Date.now() > stopAt) { console.log('  Musician name check ran out of time before "' + pick + '"'); continue; }
    if (asked++ > 0) await pause(waitMs); // at most one request a second
    const quoted = '"' + pick.replace(/["\\]/g, ' ') + '"';
    const found = await searchArtists('artist:' + quoted + ' OR alias:' + quoted, { limit: 10, tries: 3, waitMs });
    if (!found) { console.warn('  Could not check the spelling of "' + pick + '": MusicBrainz did not answer'); continue; }
    const same = (name) => foldArtist(name) === foldArtist(pick);
    if (found.some((a) => same(a.name))) continue;
    const alias = found.find((a) => (a.aliases || []).some((x) => same(x.name)));
    wrong.push(alias ? { member, pick, suggestion: alias.name } : { member, pick });
  }
  return wrong;
}

module.exports = { foldArtist, artistMatches, nearestChartArtist, searchArtists, findMisspelledArtists };
