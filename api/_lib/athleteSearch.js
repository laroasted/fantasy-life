// Tells "a real player ranked below ESPN's list" apart from "a name ESPN
// doesn't know", for update-events.js.
//
// ESPN's rankings feeds stop at a fixed depth: the ATP JSON
// (site.api.espn.com/.../tennis/atp/rankings) lists exactly 150 players and
// ignores ?limit, and the core API's weekly ranking is the same 150. The golf
// rankings page (espn.com/golf/rankings) lists the top 200. A correctly
// spelled pick who falls below that (e.g. Holger Rune at ~#321 in Dec 2026
// after an injury) used to read "Not found" and trip the "check spelling"
// alert. No free ESPN endpoint carries the rank or points below the cutoff
// (the athlete and athlete-statistics endpoints have neither), so this only
// confirms the player exists, via ESPN's public search API; the caller keeps
// last-place metric for them.

const SEARCH_URL = 'https://site.web.api.espn.com/apis/common/v3/search';

// Returns one of:
//   { status: 'found', name, id }  a player in `sport` (and `league`, when
//                                  given) whose name `match` accepts
//   { status: 'not_found' }        search answered, no such player
//   { status: 'error', error }     network/HTTP/timeout/bad JSON: unknown
// `match(pickName, candidates)` is the caller's strict name matcher over
// `{ name, id }` candidates (update-events passes matchAthleteStrict, so a
// same-surname player never counts).
async function findEspnPlayer(pickName, opts) {
  const { sport, league, match, timeoutMs = 8000 } = opts || {};
  const url = SEARCH_URL + '?limit=10&type=player&query=' + encodeURIComponent(String(pickName).trim());
  let data;
  try {
    const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return { status: 'error', error: 'HTTP ' + res.status };
    data = await res.json();
  } catch (err) {
    return { status: 'error', error: (err && err.message) || String(err) };
  }
  if (!data || !Array.isArray(data.items)) return { status: 'error', error: 'unexpected search response' };
  const candidates = data.items
    .filter((it) => it && it.type === 'player' && it.sport === sport && (!league || it.league === league))
    .map((it) => ({ name: it.displayName || '', id: it.id || null }))
    .filter((c) => c.name);
  const hit = candidates.length ? match(pickName, candidates) : null;
  return hit ? { status: 'found', name: hit.name, id: hit.id } : { status: 'not_found' };
}

module.exports = { findEspnPlayer, SEARCH_URL };
