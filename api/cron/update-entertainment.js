/**
 * Fantasy Life — Actor/Actress Box Office + RT Score Updater
 * Respects commissioner locks from seasons.locks column.
 * Fantasy year dates are read dynamically from seasons.fy_start and seasons.fy_end
 * so no code changes are needed when a new season starts.
 *
 * Tiebreaker: players with the same metric score split/average the base points
 * they collectively occupy.
 * e.g. all 12 tied at 0 → (12+11+...+1)/12 = 6.5 each
 *
 * CHANGELOG (May 2026):
 * - FIX: Cross-pick BO borrowing — if TMDB returns 0 revenue for a film,
 *   check if another pick already has non-zero BO for the same title and use it.
 * - FIX: Cross-pick RT borrowing — same logic for Rotten Tomatoes scores.
 * - FIX: Filter out premiere events, red carpets, TV episodes, and other
 *   non-theatrical TMDB entries before processing.
 * - FIX: Fuzzy title dedup threshold raised from 1 shared word to 2, to avoid
 *   false positives on unrelated films sharing one common word.
 * - FIX: Title containment dedup — "X" inside "Y: X" dedupes regardless of month.
 * - FIX: /gala/i → /\bgala\b/i so "Galaxy" is not filtered as non-theatrical.
 *
 * CHANGELOG (2026-11) — Automated Oscar bonus
 *   Bonus (CATEGORY_BONUS_RULES.Actor/Actress) used to be commissioner-only
 *   manual entry. Now resolved from the Academy Awards' own Wikipedia
 *   article — NOT Wikidata (its structured "award received" statements lag
 *   real-time editing of the article's own prose/tables by hours to days;
 *   Wikipedia's winners table gets edited live during the broadcast) — and
 *   kept entirely separate from update-projections.js's `applyOscarBonus`,
 *   which stays exactly what it is: a PRE-outcome probability estimate from
 *   Kalshi/Polymarket odds for the "Projected Final" toggle, never mutating
 *   a real score. This is the POST-outcome settlement of the real thing.
 *   Evergreen: the article is looked up as "{seasonYear + 1} Academy Awards"
 *   (a title Wikipedia redirects to the real ordinal-numbered article, e.g.
 *   "99th Academy Awards" for the 2026 season; see resolveOscars), and
 *   nominations score as soon as the article lists them; winners count
 *   from the article's own ceremony date on.
 *   Unlike the projections version, this covers the FULL bonus rule
 *   (Supporting categories included) since it isn't limited to whatever
 *   markets happen to exist.
 *   Confidence: moderate. The winner-is-bold-wikitext convention is
 *   long-standing and stable on this specific recurring article, but
 *   wasn't live-verified from this build's network-restricted sandbox —
 *   see docs/bonus-automation.md. Never guesses: if a category's winner
 *   can't be confidently parsed, it's skipped and logged, never faked.
 *
 * CHANGELOG (2026-12):
 * - FIX: getActorFilms() Layer 0.5 — filter out documentaries/retrospectives
 *   about the actor ("Becoming X", "X: A Look Back") and making-of/disc-extra
 *   entries ("X: Special Features") using TMDB's own genre_ids/video fields,
 *   not title guessing — see that layer's own comment. These were cluttering
 *   the per-film breakdown without affecting score (TMDB returns no box
 *   office/RT for them), reported by the commissioner.
 * - FIX: that filter no longer treats a self-referential `character`
 *   ("Self"/"Herself"/"Himself") as noise by itself — a real cameo-as-
 *   themselves in an actual theatrical release still counts. Added a
 *   genre_ids 10770 (TV Movie) check instead, to keep catching clip-show/
 *   recap specials ("Euphoria: A Look Back") without the self-character
 *   false positive on legitimate movie cameos.
 * - FIX: Documentary/TV Movie/video genre flags are no longer sufficient
 *   on their own either — a real theatrical documentary the pick stars in
 *   or narrates (e.g. "You Can See Everything") shouldn't be dropped just
 *   for sharing a genre tag with "Becoming Zendaya". Now also requires
 *   TMDB vote_count === 0 (no audience/critic engagement at all), which a
 *   vanity bio-doc/making-of reel has and a real release, however small,
 *   doesn't.
 * - FIX (Codex review on PR #108): getActorFilms() now also returns
 *   filteredTitles — the titles it just dropped as noise — so the caller
 *   can force-remove a matching row already sitting in film_entries from a
 *   run before this filter existed. Previously a filtered title simply
 *   wasn't in tmdbTitles, which the preservedFilms/zero-films paths both
 *   read as "a hand-added film TMDB stopped returning," so a stale noise
 *   row was carried forward on every run instead of ever being cleared.
 *
 * CHANGELOG (2026-12, round 2 — reported still showing noise post-merge):
 * - FIX: "Becoming Zendaya"/"Euphoria: A Look Back"/"The Odyssey: Special
 *   Features" kept surviving the Layer 0.5 structured filter above. Root
 *   cause (inferred — TMDB wasn't reachable to confirm live from this
 *   sandbox): the exact reason these are noise (barely catalogued) is
 *   also why they likely lack the genre_ids/video tags that filter
 *   depends on, unlike the better-catalogued "Generations: The Evolution
 *   of Spider-Man," which the filter did correctly drop. Added two narrow,
 *   title-only NON_FILM_PATTERNS entries for the colon-subtitle disc-
 *   extra/recap convention ("X: Special Features", "X: A Look Back" — not
 *   a real way a scripted film is ever titled, so no vote-count gating
 *   needed), plus a THIS-PICK'S-OWN-NAME-specific "Becoming {ActorName}"
 *   check in Layer 0.5 (still vote-count-gated, since a real biopic
 *   titled that way should still count, and scoped to the exact picked
 *   name so it can't misfire on an unrelated real biopic about someone
 *   else). *
 * CHANGELOG (2026-12, round 3 — release types instead of guessing):
 * - Noise is now decided from TMDB's release types (one /movie/{id} call
 *   with append_to_response=external_ids,release_dates, see
 *   getMovieDetails): a credit is kept if it has a theatrical (type 2/3)
 *   release anywhere, past or scheduled, or any box office. Removed the
 *   Layer 0.5 genre/vote/"Becoming {name}" heuristics above, which that
 *   covers. NON_FILM_PATTERNS stays, but only drops a credit with no box
 *   office. Unknown release types never drop a film.
 * - RT is looked up on OMDb by IMDb id (from the same TMDB call), title +
 *   year only when there's no id. Same number of OMDb calls per film, and
 *   none for a credit that's about to be dropped as noise.
 * - Commissioner deletions stick: a film row deleted in Settings is
 *   recorded as a "<cat>|<owner>|exclude|<title>" entry in seasons.locks
 *   and never re-imported (excludedFilmTitles).
 */

const { createClient } = require('@supabase/supabase-js');
const { writeScoreEventsAndNotify } = require('../_lib/push');
const { resolveFantasyYearEnd, parseInfoboxDate } = require('../_lib/fantasyYear');
const { applyRowLocks } = require('../_lib/rowLocks');
const { selectPicks, storedIdFor, namesAgree, createBackfiller } = require('../_lib/externalIds');
const { TRIGGER_HEADER } = require('../_lib/cronRuns');

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://cyojbvijcfbyprrlunyn.supabase.co';
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;
const TMDB_API_KEY = process.env.TMDB_API_KEY;
const OMDB_API_KEY = process.env.OMDB_API_KEY;
const TMDB_BASE = 'https://api.themoviedb.org/3';
 
const delay = (ms) => new Promise(r => setTimeout(r, ms));

// TMDB/OMDb fetch with a timeout and one retry. Without the timeout a single
// hung request could eat the whole function budget (and inside
// api/refresh-all.js, a kill mid-run can land between a pick's
// film_entries delete and re-insert). Retries once on a network error,
// timeout, 429 or 5xx; anything else is returned as-is for the caller to
// judge. Throws if the retry also fails, so callers can tell "the source
// said zero" apart from "we never got an answer".
const FETCH_TIMEOUT_MS = 8000;
const FETCH_RETRY_DELAY_MS = 1000;

// Request-rate cap per host. The concurrency limits below bound how many
// requests are in flight, not how many start per second: with fast TMDB
// responses, 12 parallel lookups could exceed TMDB's ~40-50 req/s. Each
// TMDB request (retries included) takes the next 25ms start slot, i.e. at
// most 40 starts/second. OMDb isn't paced: its free tier is a daily quota.
var HOST_MIN_GAP_MS = { 'api.themoviedb.org': 25 };
var nextStartAt = {};
async function paceHost(url) {
  var host;
  try { host = new URL(url).hostname; } catch (e) { return; }
  var gap = HOST_MIN_GAP_MS[host];
  if (!gap) return;
  var now = Date.now();
  var slot = Math.max(now, nextStartAt[host] || 0);
  nextStartAt[host] = slot + gap;
  if (slot > now) await delay(slot - now);
}

async function fetchWithRetry(url) {
  var lastErr;
  for (var attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await delay(FETCH_RETRY_DELAY_MS);
    await paceHost(url);
    try {
      var res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (res.status === 429 || res.status >= 500) { lastErr = new Error('HTTP ' + res.status); continue; }
      return res;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

// How many picks' TMDB/OMDb lookups run at once, and how many films within
// one pick. There used to be fixed 250ms/200ms sleeps between every call
// (~66s per run of pure waiting) with no documented reason: TMDB allows
// roughly 40-50 requests/second and OMDb's free tier is a per-day quota,
// not per-second. Worst case in flight: 4 picks x 3 films x 2 (BO + RT)
// = 24 requests. fetchWithRetry's own retry backoff still applies.
var PICK_CONCURRENCY = 4;
var FILM_CONCURRENCY = 3;

// Runs fn over items with at most `limit` in flight; results keep the input
// order.
async function mapWithConcurrency(items, limit, fn) {
  var out = new Array(items.length);
  var next = 0;
  async function worker() {
    while (next < items.length) {
      var i = next++;
      out[i] = await fn(items[i], i);
    }
  }
  var workers = [];
  for (var w = 0; w < Math.min(Math.max(1, limit), items.length); w++) workers.push(worker());
  await Promise.all(workers);
  return out;
}

// OMDb cache for manual Refresh. Refresh can run entertainment every few
// hours (api/_lib/refreshCooldowns.js), and each run spends one OMDb call
// per film against a 1,000/day free tier. A film released at least
// OMDB_CACHE_MIN_AGE_DAYS ago rarely changes its RT %, so on a Refresh it
// reuses this pick's stored RT (> 0) instead of calling OMDb. Scheduled
// runs still look every film up, so stored scores stay current weekly.
// A stored 0 ("no rating yet") is never reused: a film can gain a rating.
var OMDB_CACHE_MIN_AGE_DAYS = 60;

function isManualRefresh(req) {
  var headers = (req && req.headers) || {};
  return headers[TRIGGER_HEADER] === 'manual_refresh';
}

// Stored RT by pick id → lowercased title, for every pick in the category,
// in one read. null (no cache, every film looked up) when the read fails.
async function loadStoredRT(supabase, picks) {
  var ids = picks.map(function(p) { return p.id; });
  var { data, error } = await supabase.from('film_entries').select('pick_id, title, rotten_tom').in('pick_id', ids);
  if (error) {
    console.warn('  Stored RT read failed, looking every film up on OMDb this run:', error.message);
    return null;
  }
  var byPick = {};
  (data || []).forEach(function(f) {
    if (!f.title) return;
    (byPick[f.pick_id] = byPick[f.pick_id] || {})[f.title.toLowerCase()] = Number(f.rotten_tom) || 0;
  });
  return byPick;
}

// The stored RT to reuse for a film instead of calling OMDb, or null to
// look it up: no cache, a release under OMDB_CACHE_MIN_AGE_DAYS old (or no
// usable date), or no positive stored value under its title or aliases.
function cachedRTFor(film, storedRT, now) {
  if (!storedRT) return null;
  var released = Date.parse(String(film.releaseDate || '') + 'T00:00:00Z');
  if (isNaN(released)) return null;
  var nowMs = now instanceof Date ? now.getTime() : (now == null ? Date.now() : now);
  if (nowMs - released < OMDB_CACHE_MIN_AGE_DAYS * 24 * 60 * 60 * 1000) return null;
  var v = storedValueFor(storedRT, [film.title].concat(film.aliases || []));
  return v > 0 ? v : null;
}

// The network half of one pick's work: person lookup, film list, one
// TMDB details call per credit (box office + release types + IMDb id, see
// getMovieDetails), then RT for the films that survive dedup. No database
// access, so picks can run in parallel. Everything that reads or writes
// Supabase (stored-value fallbacks, sibling borrows, the noise decision,
// the film_entries rewrite) stays in the handler's sequential per-pick
// loop, in the same order as before, so a sibling borrow sees exactly the
// rows it used to.
//
// excludedTitles: lowercased titles the commissioner deleted from this
// pick in Settings (see excludedFilmTitles); never re-added. Applied after
// dedup, to the kept title and every duplicate title folded into it, so
// another TMDB copy of a deleted film can't bring it back.
// storedRT: this pick's stored RT by lowercased title when the OMDb cache
// applies (manual Refresh, see cachedRTFor), else null.
async function prefetchPickLookups(pick, FY_START, FY_END, excludedTitles, storedRT) {
  var person = await resolvePerson(pick);
  var personId = person.personId;
  if (!personId) return { personId: null };
  var backfillId = person.backfillId || null;
  var filmFetch = await getActorFilms(personId, FY_START, FY_END);
  if (filmFetch.failed) return { personId: personId, backfillId: backfillId, filmFetch: filmFetch };
  var excluded = excludedTitles || {};
  var candidates = filmFetch.films;
  var details = await mapWithConcurrency(candidates, FILM_CONCURRENCY, function(f) { return getMovieDetails(f.tmdbId); });
  candidates = candidates.map(function(f, i) { return Object.assign({}, f, { details: details[i] }); });
  var films = dedupeFilms(candidates).filter(function(f) {
    var hit = [f.title].concat(f.aliases || []).find(function(t) { return excluded[String(t).trim().toLowerCase()]; });
    if (!hit) return true;
    console.log('    Skipping "' + f.title + '": "' + hit + '" was deleted by the commissioner in Settings');
    return false;
  });
  var filmLookups = await mapWithConcurrency(films, FILM_CONCURRENCY, async function(film) {
    var boFetched = film.details ? film.details.boxOffice : null;
    // A credit that is about to be dropped as noise (see isLikelyNoise)
    // doesn't spend an OMDb call here: the free tier is 1,000/day. rtFetched
    // stays undefined ("not looked up"), which the handler treats like a
    // failed lookup (keep the stored RT) without counting it as a failure.
    // If the handler then keeps it anyway (stored or borrowed box office)
    // and has no RT for it, it makes that one OMDb call itself.
    if (isLikelyNoise(film)) return { boFetched: boFetched, rtFetched: undefined, details: film.details };
    var cachedRT = cachedRTFor(film, storedRT);
    if (cachedRT !== null) return { boFetched: boFetched, rtFetched: cachedRT, details: film.details, rtCached: true };
    var releaseYear = film.releaseDate.split('-')[0];
    var rtFetched = await getRTScore(film.title, releaseYear, film.details ? film.details.imdbId : null);
    return { boFetched: boFetched, rtFetched: rtFetched, details: film.details };
  });
  return { personId: personId, backfillId: backfillId, filmFetch: { films: films }, filmLookups: filmLookups };
}

// Lowercased film titles the commissioner deleted from one pick in
// Settings. SeasonSettings.jsx's deleteDetailRow records each deletion of a
// film row as a seasons.locks entry "<cat>|<owner>|exclude|<lowercased
// title>" (shown in Settings → Locks, where Unlock restores it). Without
// it, a deleted TMDB film came straight back on the next run, since this
// cron rebuilds a pick's rows from TMDB's credits.
function excludedFilmTitles(locks, category, ownerName) {
  var prefix = category + '|' + ownerName + '|exclude|';
  var out = {};
  Object.keys(locks || {}).forEach(function(k) {
    if (k.indexOf(prefix) === 0 && locks[k]) out[k.slice(prefix.length).trim().toLowerCase()] = true;
  });
  return out;
}

// ─── Non-theatrical patterns ────────────────────────────────────────────────
// TMDB sometimes returns premiere events, TV episodes, talk shows, etc.
// as movie credits. Since 2026-12 these titles are a second noise signal
// next to the release-type check (see isLikelyNoise), not a filter of their
// own: a matching credit is dropped only when its box office is 0, so a
// real film that happens to match ("The Interview") still counts. They
// stay because they need no TMDB data, so they still work when the
// details call fails.
const NON_FILM_PATTERNS = [
  /red carpet/i,
  /world premiere/i,
  /premiere of/i,
  /season \d+ episode/i,
  /episode \d+/i,
  /town hall/i,
  /tonight show/i,
  /late (night|show|late)/i,
  /\bCNN\b/i,
  /\bNBC\b.*special/i,
  /variety.*special/i,
  /award.*show/i,
  /behind the scenes/i,
  /making of/i,
  /talk show/i,
  /interview/i,
  /press conference/i,
  /\bgala\b/i,
  /photocall/i,
  // Disc-extra/clip-show subtitle conventions. These are specifically
  // COLON SUBTITLES ("X: Special Features", "X: A Look Back") — that
  // construction is the standard naming pattern for bonus/retrospective
  // content and essentially never how a real scripted film is titled, so
  // this is safe without any genre/vote gating (same as every other
  // pattern in this list). Added because entries like these turned out to
  // be too thinly catalogued on TMDB to reliably carry the genre_ids/video
  // tags the Layer 0.5 structured filter below depends on — the very
  // reason they're noise (barely catalogued) is why that filter can miss
  // them.
  /:\s*special features\b/i,
  /:\s*a look back\b/i,
];
 
/**
 * Assigns base points with split/average tiebreaker logic.
 * Input array must already be sorted descending by totalScore before calling.
 */
function assignBasePointsWithTiebreaker(rankings, totalMembers) {
  var n = rankings.length;
  var i = 0;
  while (i < n) {
    var j = i;
    while (j < n && rankings[j].totalScore === rankings[i].totalScore) j++;
    var pointSum = 0;
    for (var p = i; p < j; p++) pointSum += (totalMembers - p);
    var avgPoints = Math.round((pointSum / (j - i)) * 100) / 100;
    for (var p = i; p < j; p++) {
      rankings[p].base = avgPoints;
      rankings[p].rank = i + 1;
    }
    i = j;
  }
  return rankings;
}
 
function isFieldLocked(locks, category, ownerName, field) {
  if (!locks) return false;
  return !!locks[category + '|' + ownerName + '|' + field];
}

// ═══════════════════════════════════════════════════════════════════════
// OSCAR BONUS — resolved from the Academy Awards' own Wikipedia article.
// See the 2026-11 changelog above for why Wikipedia (not Wikidata) and why
// this is a separate concern from update-projections.js's market-based
// version.
// ═══════════════════════════════════════════════════════════════════════
const OSCAR_CATEGORIES = {
  Actor: [
    { label: 'Best Actor', keywords: ['actor in a leading role'], winTier: 10, nomTier: 3 },
    { label: 'Best Supporting Actor', keywords: ['actor in a supporting role'], winTier: 7, nomTier: 2 },
  ],
  Actress: [
    { label: 'Best Actress', keywords: ['actress in a leading role'], winTier: 10, nomTier: 3 },
    { label: 'Best Supporting Actress', keywords: ['actress in a supporting role'], winTier: 7, nomTier: 2 },
  ],
};

async function fetchWikipediaWikitext(title) {
  try {
    var url = 'https://en.wikipedia.org/w/api.php?action=parse&page=' + encodeURIComponent(title) + '&prop=wikitext&format=json&redirects=1';
    var res = await fetch(url, { headers: { 'User-Agent': 'FantasyLifeHub/1.0 (private league scoring tool)' }, signal: AbortSignal.timeout(10000) });
    if (!res.ok) return null;
    var data = await res.json();
    if (data.error) return null;
    return (data.parse && data.parse.wikitext && data.parse.wikitext['*']) || null;
  } catch (err) { console.error('  Wikipedia fetch failed for "' + title + '":', err.message); return null; }
}

// FIX (2026-11, Codex review on PR #55): categories on these ceremony
// pages are NOT ==heading== sections — verified live against the 97th
// Academy Awards article's real wikitext. Each category is a
// `{{Award category|color|[[Real Name|Display Name]]}}` template marker
// inside a wikitable (two categories per row, `|-` separating rows), e.g.:
//   | {{Award category|#F9EFAA|[[Academy Award for Best Actor|Best Actor in a Leading Role]]}}
//   * '''[[Adrien Brody]] – ''[[The Brutalist]]'' as László Tóth ‡'''
//   ** [[Timothée Chalamet]] – ''[[A Complete Unknown]]'' as [[Bob Dylan]]
//   ** ...
// Matches the keyword against the marker line itself (its target or
// display text, either way) rather than a heading, and the block runs
// until the next marker, the next table row, or the next real heading.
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

// One acting entry line, `[[Person]] – ''[[Film]]'' as Role`, as the person's
// names (link target and shown text) and the film. Only the text before the
// dash names the nominee: the film and the role can link to people too
// (Jessie Buckley's Hamnet line links "Anne Hathaway (wife of Shakespeare)").
function parseActingLine(line) {
  var text = line.replace(/^[\s*]+/, '').replace(/'{3}/g, '').replace(/<ref[^>]*\/>|<ref[\s\S]*?<\/ref>/g, '');
  var person = text.split(/\s+[–—-]\s+|\{\{snd\}\}|\{\{spaced ndash\}\}/i)[0];
  var link = person.match(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/);
  var names = link ? [link[1], link[2]] : [person.replace(/\{\{ill\|([^|}]*)[^}]*\}\}/i, '$1')];
  var film = text.slice(person.length).replace(/\[\[(?:[^\]|]*\|)?([^\]]*)\]\]/g, '$1').match(/''(.+?)''/);
  return { names: names.filter(Boolean).map(function (n) { return n.trim(); }).filter(Boolean), film: film ? film[1].trim() : '' };
}

// Winners = the bolded bullet lines (more than one in a tie); every other
// bullet is a nominee. Nominations score as soon as they're announced, so a
// category with no bold line yet is all nominees. `allowWinner: false`
// (ceremony hasn't happened) ignores bold text, so a premature edit can't
// pay out a win.
function extractWinnerAndNominees(sectionText, allowWinner) {
  if (!sectionText) return null;
  var winners = [], nominees = [];
  sectionText.split('\n').filter(function (l) { return /^\s*\*/.test(l); }).forEach(function (l) {
    var entry = parseActingLine(l);
    if (entry.names.length === 0) return;
    (allowWinner !== false && l.includes("'''") ? winners : nominees).push(entry);
  });
  return winners.length + nominees.length > 0 ? { winners: winners, nominees: nominees } : null;
}

function namesMatch(pickName, candidateName) {
  var a = (pickName || '').toLowerCase().trim();
  var b = (candidateName || '').toLowerCase().trim();
  if (!a || !b) return false;
  return a === b || a.includes(b) || b.includes(a);
}

// Each category's parsed result, cached for reuse across every pick in
// that category. An unresolved category has winners/nominees null.
function computeOscarCategoryResults(wikitext, categories, allowWinner) {
  return categories.map(function (cat) {
    var parsed = extractWinnerAndNominees(extractCategoryBlock(wikitext, cat.keywords), allowWinner);
    if (!parsed) console.warn('  Oscar: no nominees resolved for "' + cat.label + '"');
    return Object.assign({ cat: cat, winners: null, nominees: null }, parsed);
  });
}

// The ceremony's own infobox date (e.g. "| date = March 2, 2025"), not
// which year's ARTICLE happened to resolve — needed because "the most
// recent ceremony with a winner" is wrong the moment a new season starts
// (new picks drafted) before THAT season's own ceremony has aired: the
// prior, already-decided ceremony would otherwise get silently credited
// to the new season's unrelated picks (Codex review on PR #55).
function extractCeremonyDate(wikitext) {
  var m = wikitext.match(/\{\{Infobox[^\n]*/);
  if (!m) return null;
  var block = wikitext.slice(m.index, m.index + 3000); // date field lives near the top
  var dm = block.match(/\|\s*date\s*=\s*([^\n|]+)/);
  if (!dm) return null;
  var parsed = new Date(dm[1].trim());
  return isNaN(parsed.getTime()) ? null : parsed;
}

// League rule (confirmed by the commissioner, 2026-11): the Oscars are
// always the LAST scored event of a fantasy year, so a season's Oscars are
// the ceremony held in the FOLLOWING calendar year, e.g. the 99th Academy
// Awards (March 2027) close out the 2026 season. The draft
// lands on or near Oscar night, so the ceremony on/around draft day (the
// 98th, March 15 2026, for the 2026 season) belongs to the PRIOR season.
// The old lookup tried every calendar year the fy_start..fy_end window
// spanned and accepted any ceremony inside it, which let draft-day's
// ceremony score for the new season until the next one aired. Now only
// "{seasonYear + 1} Academy Awards" is ever considered (Wikipedia
// redirects that title to the real ordinal article). Returns
// { wikitext, allowWinner } once nominees are listed, else null.
async function resolveOscars(seasonYear) {
  var allCategories = OSCAR_CATEGORIES.Actor.concat(OSCAR_CATEGORIES.Actress);
  var title = (Number(seasonYear) + 1) + ' Academy Awards';
  var wikitext = await fetchWikipediaWikitext(title);
  if (!wikitext) { console.log('  Oscar: no Wikipedia page resolved for "' + title + '"'); return null; }
  var ceremonyDate = extractCeremonyDate(wikitext);
  var dateStr = ceremonyDate ? ceremonyDate.toISOString().slice(0, 10) : 'unknown';
  var allowWinner = !ceremonyDate || Date.now() >= ceremonyDate.getTime();
  var hasNominees = computeOscarCategoryResults(wikitext, allCategories, allowWinner).some(function (r) { return r.nominees; });
  if (hasNominees) { console.log('  Oscar: using "' + title + '" (ceremony ' + dateStr + ') for the ' + seasonYear + ' season'); return { wikitext: wikitext, allowWinner: allowWinner }; }
  console.log('  Oscar: "' + title + '" has no nominees listed yet (ceremony ' + dateStr + ')');
  return null;
}

// PRIOR-SEASON OSCAR CARRY-OVER. The Oscars close each fantasy year, but
// the active season only switches at the next draft, and the draft can be
// on Oscar day itself (2026's was). The ceremony then airs AFTER the switch,
// and the main pass above (active season only, looking up next year's
// Oscars) would never score it for the season it belongs to. So this also
// settles the {activeYear} Academy Awards (= the prior season's Oscars)
// onto the prior season's picks, bonus only. Limited to 30 days after that
// ceremony so it can't rewrite older, already-settled seasons later on.
async function settlePriorSeasonOscars(supabase, activeYear, memberNameById, scoreEvents) {
  var prevYear = Number(activeYear) - 1;
  var oscars = await resolveOscars(prevYear);
  if (!oscars) return { status: 'skipped', reason: 'no ' + activeYear + ' Academy Awards nominees yet' };
  var wikitext = oscars.wikitext;
  var ceremony = parseInfoboxDate(wikitext) || extractCeremonyDate(wikitext);
  var ageDays = ceremony ? (Date.now() - ceremony.getTime()) / 864e5 : Infinity;
  if (!(ageDays >= -1 && ageDays <= 30)) return { status: 'skipped', reason: 'outside 30-day carry-over window' };

  var { data: prevSeason } = await supabase.from('seasons').select('year, locks').eq('year', prevYear).maybeSingle();
  if (!prevSeason) return { status: 'skipped', reason: 'no ' + prevYear + ' season row' };
  var prevLocks = prevSeason.locks || {};
  var updated = 0;

  for (var category of ['Actor', 'Actress']) {
    var catResults = computeOscarCategoryResults(wikitext, OSCAR_CATEGORIES[category], oscars.allowWinner);
    var { data: prevPicks } = await supabase.from('picks').select('id, member_id, pick, bonus, bonus_note').eq('season_year', prevYear).eq('category', category);
    for (var pp of (prevPicks || [])) {
      var entry = resolveOscarBonusForPick(pp.pick, catResults, pp.bonus_note);
      if (!entry) continue;
      var own = memberNameById[pp.member_id] || pp.member_id;
      if (isFieldLocked(prevLocks, category, own, 'bonus')) { console.log('  ' + prevYear + ' ' + own + ': Oscar bonus locked, skipping'); continue; }
      var oldBonus = Number(pp.bonus) || 0;
      if (oldBonus === entry.tier) continue;
      var q = supabase.from('picks').update({ bonus: entry.tier, bonus_note: entry.label }).eq('id', pp.id);
      q = pp.bonus === null || pp.bonus === undefined ? q.is('bonus', null) : q.eq('bonus', pp.bonus);
      var { data: rows, error } = await q.select('id');
      if (error || !rows || rows.length === 0) continue; // failed or a concurrent run already applied it
      updated++;
      scoreEvents.push({
        season_year: prevYear,
        member_id: pp.member_id,
        category: category,
        delta: Math.round((entry.tier - oldBonus) * 10) / 10,
        cause: pp.pick + ' — ' + entry.label,
        source: 'update-entertainment',
      });
    }
  }
  console.log('  Prior-season Oscars: ' + updated + ' ' + prevYear + ' pick(s) updated');
  return { status: 'updated', season: prevYear, updated: updated };
}

// SUMS credit across every DISTINCT category this pick's name matches —
// NOT a max (this file previously assumed max; corrected after Codex's
// review on PR #55 traced the actual convention this league already
// uses — see update-billboard.js's copy of this function for the
// verified musician.js example proving it's additive). A Lead + a
// Supporting nomination/win in the same year is rare but real Oscar
// history, so this has to accumulate the same way. Within a single
// category a win always replaces a nomination, and several nominations in
// one category (allowed since the 99th Oscars) still score once.
//
// `storedNote` is the pick's current bonus_note, written by this function on
// an earlier run. A category the page currently doesn't resolve keeps its
// stored credit, and a stored win isn't undone by a page showing no winner.
function resolveOscarBonusForPick(pickName, categoryResults, storedNote) {
  var total = 0, labels = [], anyFresh = false;
  var stored = String(storedNote || '').split(' | ');
  var storedLabel = function (verb, cat) {
    return stored.find(function (l) { return l === verb + cat.label || l.startsWith(verb + cat.label + ' ('); });
  };
  var matches = function (entry) { return entry.names.some(function (n) { return namesMatch(pickName, n); }); };
  for (var r of categoryResults) {
    var decided = !!r.winners && r.winners.length > 0;
    var won = (r.winners || []).filter(matches), nominated = (r.nominees || []).filter(matches);
    var keptWin = !decided && storedLabel('Won ', r.cat);
    var keptNom = !r.nominees && storedLabel('Nominated ', r.cat);
    if (won.length + nominated.length > 0) anyFresh = true;
    if (won.length > 0 || keptWin) {
      total += r.cat.winTier;
      labels.push(keptWin || oscarLabel('Won ', r.cat, won));
    } else if (nominated.length > 0 || keptNom) {
      total += r.cat.nomTier;
      labels.push(keptNom || oscarLabel('Nominated ', r.cat, nominated));
    }
  }
  return anyFresh ? { tier: total, label: labels.join(' | ') } : null;
}

// "Nominated Best Actor (Marty Supreme)"
function oscarLabel(verb, cat, entries) {
  var films = entries.map(function (e) { return e.film; }).filter(Boolean);
  return verb + cat.label + (films.length > 0 ? ' (' + films.join(', ') + ')' : '');
}

// TMDB person search by name. Picks the result whose name equals the pick
// (case-insensitive), else the first result: that fuzzy fallback can land on
// a real but wrong person, which is why a stored tmdb_person id is used
// first when the pick has one (resolvePerson below). `unambiguous` is true
// only for an exact name match no other result shares; only those are
// recorded back to the pick as its id.
async function findPersonMatch(name) {
  try {
    var url = TMDB_BASE + '/search/person?api_key=' + TMDB_API_KEY + '&query=' + encodeURIComponent(name);
    var res = await fetchWithRetry(url);
    if (!res.ok) return null;
    var data = await res.json();
    if (!data.results || data.results.length === 0) return null;
    var lower = name.toLowerCase();
    var exacts = data.results.filter(function(p) { return (p.name || '').toLowerCase() === lower; });
    if (exacts.length > 0) return { id: exacts[0].id, exact: true, unambiguous: exacts.length === 1 };
    console.warn('  No exact TMDB name match for "' + name + '"; using first result "' + data.results[0].name + '" (' + data.results[0].id + ')');
    return { id: data.results[0].id, exact: false, unambiguous: false };
  } catch (err) {
    console.error('  TMDB search error for "' + name + '":', err.message);
    return null;
  }
}

// One TMDB person by id: { id, name, also_known_as } or null on any failure.
async function fetchPersonById(personId) {
  try {
    var res = await fetchWithRetry(TMDB_BASE + '/person/' + encodeURIComponent(personId) + '?api_key=' + TMDB_API_KEY);
    if (!res.ok) return null;
    var data = await res.json();
    return data && data.id ? data : null;
  } catch (err) {
    console.error('  TMDB person lookup error for ' + personId + ':', err.message);
    return null;
  }
}

// Stored tmdb_person id first (roadmap 6b), checked against the pick name
// (and TMDB's also_known_as, for a renamed person) because the id is
// member-supplied and survives a pick rename in Settings; name search
// otherwise, exactly as before. Returns { personId, via, backfillId }.
async function resolvePerson(pick) {
  var storedId = storedIdFor(pick, 'tmdb_person');
  if (storedId) {
    var person = await fetchPersonById(storedId);
    if (person && namesAgree(pick.pick, [person.name].concat(person.also_known_as || []))) {
      return { personId: person.id, via: 'id', backfillId: null };
    }
    console.warn('  Stored tmdb_person ' + storedId + ' for "' + pick.pick + '" ' +
      (person ? 'is "' + person.name + '", which doesn\'t match the pick' : 'could not be loaded') + ' — searching by name instead');
  }
  var match = await findPersonMatch(pick.pick);
  if (!match) return { personId: null, via: null, backfillId: null };
  return { personId: match.id, via: 'name', backfillId: !storedId && match.unambiguous ? match.id : null };
}

// A credit's film list entry, before any network lookups beyond the
// credits call itself: in the fantasy-year window, one per TMDB movie id,
// flagged when its title matches NON_FILM_PATTERNS. Noise is no longer
// dropped here: that needs the film's box office and release types
// (getMovieDetails), so it's decided per film in the handler, and title
// dedup runs after those details are known (dedupeFilms).
//
// Removed 2026-12: the old Layer 0.5 (Documentary / TV Movie / video genre
// flags plus vote_count === 0, and a "Becoming {pick name}" title check).
// The release-type check covers everything it was guessing at (a bio-doc,
// making-of reel or TV special has no theatrical release) and also the
// noise it kept missing: "Becoming Zendaya" on Tom Holland's pick, concert
// films, streaming and direct-to-video titles, fake TMDB entries.
async function getActorFilms(personId, FY_START, FY_END) {
  try {
    var url = TMDB_BASE + '/person/' + personId + '/movie_credits?api_key=' + TMDB_API_KEY;
    var res = await fetchWithRetry(url);
    if (!res.ok) return { films: [], failed: true };
    var data = await res.json();
    var raw = (data.cast || []).filter(function(f) {
      return f.title && f.release_date && f.release_date >= FY_START && f.release_date <= FY_END;
    });
    // Deduplicate by exact TMDB movie ID (the same film credited twice).
    var seenIds = {};
    var films = [];
    raw.forEach(function(f) {
      if (seenIds[f.id]) return;
      seenIds[f.id] = true;
      films.push({
        tmdbId: f.id, title: f.title, releaseDate: f.release_date,
        titleNoise: NON_FILM_PATTERNS.some(function(pattern) { return pattern.test(f.title); }),
      });
    });
    return { films: films };
  } catch (err) {
    console.error('    TMDB film list error for person ' + personId + ':', err.message);
    return { films: [], failed: true };
  }
}

// True when a credit will almost certainly be dropped as noise, judged
// from TMDB alone: its fetched box office is 0 and it either has no
// theatrical release or a non-film title. Used to rank duplicates and to
// skip its OMDb call. The handler makes the final call, after the pick's
// own stored box office and the sibling-pick borrow (a film with any box
// office is never dropped).
function isLikelyNoise(film) {
  var d = film.details;
  if (!d) return !!film.titleNoise; // details lookup failed: only the title is known
  return d.boxOffice === 0 && (d.theatrical === false || !!film.titleNoise);
}

// Title dedup over one pick's credits. Two checks (either triggers a dedup):
//   A) Title containment — one title is a substring of the other (any month)
//      e.g. "The Mandalorian and Grogu" inside "Star Wars: The Mandalorian and Grogu"
//   B) 2+ shared words of 4+ chars in the same release month
// Of two duplicates, the one with box office wins (dedup must never lose
// revenue: it runs before the handler's stored-value fallbacks), then a
// likely-noise entry loses to one that isn't (so a junk TMDB copy can't
// push out the real film and then get dropped itself), then a confirmed
// theatrical release wins, then the longer title, as before.
function dedupeFilms(films) {
  function rank(f) {
    return [f.details && f.details.boxOffice > 0 ? 1 : 0, isLikelyNoise(f) ? 0 : 1, f.details && f.details.theatrical === true ? 1 : 0, f.title.length];
  }
  function better(a, b) {
    var ra = rank(a), rb = rank(b);
    for (var i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return ra[i] > rb[i];
    return false;
  }
  var final = [];
  for (var j = 0; j < films.length; j++) {
    var film = films[j];
    var dominated = false;
    var filmLower = film.title.toLowerCase().replace(/[^a-z0-9\s]/g, '').trim();
    var filmWords = filmLower.split(/\s+/).filter(function(w) { return w.length >= 4; });

    for (var k = 0; k < final.length; k++) {
      var existing = final[k];
      var existingLower = existing.title.toLowerCase().replace(/[^a-z0-9\s]/g, '').trim();
      var isDupe = false;

      if (filmLower.indexOf(existingLower) >= 0 || existingLower.indexOf(filmLower) >= 0) isDupe = true;

      if (!isDupe && film.releaseDate.substring(0, 7) === existing.releaseDate.substring(0, 7)) {
        var existingWords = existingLower.split(/\s+/).filter(function(w) { return w.length >= 4; });
        var sharedWords = 0;
        for (var w = 0; w < filmWords.length; w++) {
          if (existingWords.indexOf(filmWords[w]) >= 0) sharedWords++;
        }
        if (sharedWords >= 2) isDupe = true;
      }

      if (isDupe) {
        console.log('    Dedup: "' + film.title + '" looks like duplicate of "' + existing.title + '"');
        dominated = true;
        var winner = better(film, existing) ? film : existing;
        var loser = winner === film ? existing : film;
        // The kept credit remembers the titles it stands for, so the
        // handler's stored-row and sibling-pick fallbacks also look under
        // them: box office filed under the dropped copy's title isn't lost.
        winner.aliases = (winner.aliases || []).concat([loser.title], loser.aliases || []);
        final[k] = winner;
        if (winner === film) console.log('    Keeping "' + film.title + '" over "' + existing.title + '"');
        break;
      }
    }
    if (!dominated) final.push(film);
  }
  return final;
}

// TMDB release types (GET /movie/{id}/release_dates): 1 Premiere,
// 2 Theatrical (limited), 3 Theatrical, 4 Digital, 5 Physical, 6 TV.
var THEATRICAL_RELEASE_TYPES = [2, 3];

// One TMDB /movie/{id} call with append_to_response=external_ids,release_dates,
// so the noise check and the IMDb id for OMDb cost no extra request over
// the box office lookup this already was. Returns null when the lookup
// failed (error, timeout, rate limit), else:
//   boxOffice   revenue in $M (0 when TMDB reports none)
//   imdbId      "tt..." or null
//   theatrical  true if any country lists a type 2 or 3 release (past or
//               scheduled), false if TMDB returned release dates with none,
//               null if the release_dates part is missing from the response
//               (unknown: the film is never dropped for it).
async function getMovieDetails(tmdbId) {
  try {
    var url = TMDB_BASE + '/movie/' + tmdbId + '?api_key=' + TMDB_API_KEY + '&append_to_response=external_ids,release_dates';
    var res = await fetchWithRetry(url);
    if (!res.ok) return null;
    var data = await res.json();
    var theatrical = null;
    var rd = data.release_dates;
    if (rd && Array.isArray(rd.results)) {
      theatrical = rd.results.some(function(country) {
        return (country.release_dates || []).some(function(r) { return THEATRICAL_RELEASE_TYPES.indexOf(Number(r.type)) >= 0; });
      });
    }
    var imdbId = data.imdb_id || (data.external_ids && data.external_ids.imdb_id) || null;
    if (imdbId && !/^tt\d+$/.test(imdbId)) imdbId = null;
    return { boxOffice: (data.revenue || 0) / 1000000, imdbId: imdbId, theatrical: theatrical };
  } catch (err) {
    console.error('    TMDB details error for movie ' + tmdbId + ':', err.message);
    return null;
  }
}

// Returns box office in $M, 0 when TMDB genuinely reports no revenue, or
// null when the lookup failed (error, timeout, rate limit). null must never
// be scored as 0: the caller falls back to the stored value instead.
async function getBoxOffice(tmdbId) {
  var details = await getMovieDetails(tmdbId);
  return details ? details.boxOffice : null;
}

// Returns the Rotten Tomatoes %, 0 when OMDb has no RT rating for the film,
// or null when the lookup failed (error, timeout, daily limit reached).
// Looks the film up by IMDb id when TMDB gave one: the old title + year
// query missed whenever OMDb's title or year differed from TMDB's
// (punctuation, subtitles, festival year vs release year). Title + year is
// only the fallback for a film with no IMDb id. Still one OMDb call per film.
async function getRTScore(title, year, imdbId) {
  try {
    var query = imdbId
      ? '&i=' + encodeURIComponent(imdbId)
      : '&t=' + encodeURIComponent(title) + '&y=' + year + '&type=movie';
    var url = 'https://www.omdbapi.com/?apikey=' + OMDB_API_KEY + query;
    var res = await fetchWithRetry(url);
    if (!res.ok) return null;
    var data = await res.json();
    if (data.Response === 'False') {
      // "Movie not found!" is a real "no rating"; anything else (e.g.
      // "Request limit reached!", "Invalid API key!", "Incorrect IMDb ID.")
      // is treated as a failed lookup, so the stored value is kept.
      return /not found/i.test(data.Error || '') ? 0 : null;
    }
    var ratings = data.Ratings || [];
    var rt = ratings.find(function(r) { return r.Source === 'Rotten Tomatoes'; });
    return (rt && rt.Value) ? (parseInt(rt.Value.replace('%', '')) || 0) : 0;
  } catch (err) {
    console.error('    OMDb error for "' + title + '":', err.message);
    return null;
  }
}

// A pick's stored value for a film: its own title's if positive, else the
// first positive one under a duplicate title dedup folded into it, else
// the own title's (0 or undefined).
function storedValueFor(byTitle, titles) {
  for (var i = 0; i < titles.length; i++) {
    var v = byTitle[String(titles[i]).toLowerCase()];
    if (v > 0) return v;
  }
  return byTitle[String(titles[0]).toLowerCase()];
}

// Picks the box office / RT value to score a film with. `fetched` is
// getBoxOffice()/getRTScore()'s result; `stored` is this pick's own saved
// value for the same title (0 if none). A failed lookup (null) keeps the
// stored value, so a transient outage can never drop a score to zero.
// Returns 0 if there's nothing better; the caller's sibling-pick borrow
// still runs on 0, as before.
function resolveFilmValue(fetched, stored) {
  if (fetched === null || fetched === undefined) return Number(stored) || 0;
  return fetched;
}
 
function formatDate(isoDate) {
  if (!isoDate) return '';
  var p = isoDate.split('-');
  return p.length === 3 ? p[1] + '-' + p[2] + '-' + p[0].slice(2) : isoDate;
}
 
async function handler(req, res) {
  var authHeader = req.headers['authorization'], cronSecret = process.env.CRON_SECRET;
  if (!cronSecret || authHeader !== 'Bearer ' + cronSecret) return res.status(401).json({ error: 'Unauthorized' });
  if (!SUPABASE_SERVICE_KEY) return res.status(500).json({ error: 'Missing SUPABASE_SERVICE_KEY' });
  if (!TMDB_API_KEY) return res.status(500).json({ error: 'Missing TMDB_API_KEY' });
  if (!OMDB_API_KEY) return res.status(500).json({ error: 'Missing OMDB_API_KEY' });
 
  var supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);
  console.log('  Fantasy Life — Updating Actor/Actress Box Office...\n');
 
  var { data: season } = await supabase.from('seasons').select('year, locks, fy_start, fy_end').eq('status', 'active').single();
  if (!season) return res.status(200).json({ message: 'No active season found' });
  if (!season.fy_start || !season.fy_end) return res.status(500).json({ error: 'Active season is missing fy_start or fy_end — please set these in the seasons table' });
 
  var seasonYear = season.year;
  var locks = season.locks || {};
  var FY_START = season.fy_start;
  // Ends on Oscar night, which moves every year — see api/_lib/fantasyYear.js.
  var FY_END = await resolveFantasyYearEnd(seasonYear, season.fy_end, fetchWikipediaWikitext);
 
  console.log('  Fantasy Year window: ' + FY_START + ' → ' + FY_END + '\n');
 
  var { data: membersArr } = await supabase.from('members').select('id, name');
  var memberNameById = {};
  (membersArr || []).forEach(function(m) { memberNameById[m.id] = m.name; });
 
  var results = {};
  // Collected across both categories, then batch-written once at the end
  // via writeScoreEventsAndNotify (api/_lib/push.js) — same pattern
  // update-sports.js established first.
  var scoreEvents = [];

  // Fetched once (same Wikipedia article serves both Actor and Actress
  // categories), not per category — see resolveOscars() above.
  var oscars = await resolveOscars(seasonYear);

  for (var category of ['Actor', 'Actress']) {
    console.log('  Processing ' + category + '...');

    var pickRead = await selectPicks(supabase, 'id, member_id, pick, base, bonus, bonus_note', function(q) { return q.eq('season_year', seasonYear).eq('category', category); });
    var picks = pickRead.data, pickErr = pickRead.error;
    if (pickErr || !picks || picks.length === 0) { results[category] = { status: 'skipped', reason: 'no picks' }; continue; }
    // Records an exact, unambiguous name match's TMDB id on a pick that has
    // none (api/_lib/externalIds.js). Sequential, in the per-pick loop below.
    var backfiller = createBackfiller(supabase, { enabled: pickRead.hasExternalColumns, job: 'update-entertainment' });

    var oscarCategoryResults = oscars ? computeOscarCategoryResults(oscars.wikitext, OSCAR_CATEGORIES[category], oscars.allowWinner) : [];

    var rankings = [];
    var filmReadFailed = false;
    // Lookups that failed this run and fell back to stored values; reported
    // in the results so a bad run is visible without reading the logs.
    var fetchFailures = 0;

    // All TMDB/OMDb lookups for this category, a few picks at a time (see
    // prefetchPickLookups). Results are in pick order.
    // Manual Refresh only: reuse stored RT for older films (see cachedRTFor).
    var storedRTByPick = isManualRefresh(req) ? await loadStoredRT(supabase, picks) : null;
    // Films scored from the OMDb cache this run instead of an OMDb call.
    var omdbCached = 0;
    var lookups = await mapWithConcurrency(picks, PICK_CONCURRENCY, function(p) {
      return prefetchPickLookups(p, FY_START, FY_END, excludedFilmTitles(locks, category, memberNameById[p.member_id] || p.member_id),
        storedRTByPick ? (storedRTByPick[p.id] || {}) : null);
    });
 
    for (var pickIdx = 0; pickIdx < picks.length; pickIdx++) {
      var pick = picks[pickIdx];
      var pickLookup = lookups[pickIdx];
      var actorName = pick.pick, ownerName = memberNameById[pick.member_id] || pick.member_id;
      console.log('  ' + pick.member_id + ': ' + actorName);
 
      var personId = pickLookup.personId;
      if (personId && pickLookup.backfillId) await backfiller.backfill(pick, pickLookup.backfillId, 'tmdb_person');
      if (!personId) {
        console.log('    Could not find "' + actorName + '" on TMDB');
        var { data: existingFilms, error: existingFilmsErr } = await supabase.from('film_entries').select('score').eq('pick_id', pick.id);
        if (existingFilmsErr) { console.error('    ' + ownerName + ': could not read stored films:', existingFilmsErr.message); filmReadFailed = true; continue; }
        var existingTotal = (existingFilms || []).reduce(function(sum, f) { return sum + Number(f.score || 0); }, 0);
        rankings.push({ member: pick.member_id, pick: actorName, totalScore: existingTotal, films: [], status: 'not found on TMDB' });
        continue;
      }
 
      var filmFetch = pickLookup.filmFetch;
      if (filmFetch.failed) {
        // Couldn't get this person's film list at all. Rank on the stored
        // films and leave the rows untouched, same as the not-found path
        // above; an empty list here would otherwise look like "no films".
        console.log('    Could not fetch film list for "' + actorName + '"; keeping stored films this run');
        fetchFailures++;
        var { data: keptFilms, error: keptFilmsErr } = await supabase.from('film_entries').select('score').eq('pick_id', pick.id);
        if (keptFilmsErr) { console.error('    ' + ownerName + ': could not read stored films:', keptFilmsErr.message); filmReadFailed = true; continue; }
        var keptTotal = (keptFilms || []).reduce(function(sum, f) { return sum + Number(f.score || 0); }, 0);
        rankings.push({ member: pick.member_id, pick: actorName, totalScore: keptTotal, films: [], status: 'TMDB film list unavailable' });
        continue;
      }
      var films = filmFetch.films;
      // Lowercased titles dropped as noise this run (see the check after
      // the box office fallbacks below). A stored row with one of these
      // titles is a stale noise row and is removed, unless it's locked or
      // has box office.
      var filteredNoiseTitles = [];
 
      // Load existing RT scores for this pick (for RT fallback on same pick)
      var { data: existingFilmRows } = await supabase.from('film_entries').select('title, box_office, rotten_tom').eq('pick_id', pick.id);
      var existingRT = {}, existingBO = {};
      (existingFilmRows || []).forEach(function(f) {
        existingRT[f.title.toLowerCase()] = Number(f.rotten_tom) || 0;
        existingBO[f.title.toLowerCase()] = Number(f.box_office) || 0;
      });
 
      var filmResults = [];
      for (var filmIdx = 0; filmIdx < films.length; filmIdx++) {
        var film = films[filmIdx];
        var boFetched = pickLookup.filmLookups[filmIdx].boFetched;
        var rtFetched = pickLookup.filmLookups[filmIdx].rtFetched;
        var filmDetails = pickLookup.filmLookups[filmIdx].details;
        if (pickLookup.filmLookups[filmIdx].rtCached) omdbCached++;
        if (boFetched === null || rtFetched === null) fetchFailures++;
        // This credit's own title first, then any duplicate titles dedup
        // folded into it (dedupeFilms), for every stored/sibling fallback.
        var filmTitles = [film.title].concat(film.aliases || []);
        var storedBO = storedValueFor(existingBO, filmTitles);
        var storedRT = storedValueFor(existingRT, filmTitles);
        var boMillions = resolveFilmValue(boFetched, storedBO);
        var rtScore = resolveFilmValue(rtFetched, storedRT);
        if (boFetched === null && boMillions > 0) console.log('    ' + film.title + ': box office lookup failed, keeping stored $' + boMillions.toFixed(1) + 'M');
        if (rtFetched === null && rtScore > 0) console.log('    ' + film.title + ': RT lookup failed, keeping stored ' + rtScore + '%');
 
        // ── RT fallback 1: check this pick's existing DB row ──
        if (rtScore === 0) {
          var ev = storedRT;
          if (ev > 0) {
            rtScore = ev;
            console.log('    ' + film.title + ': Using existing RT from own DB row (' + rtScore + '%)');
          }
        }
 
        // ── RT fallback 2: check OTHER picks' film_entries for same title ──
        if (rtScore === 0) {
          for (var rti = 0; rti < filmTitles.length && rtScore === 0; rti++) {
            try {
              var { data: siblingRT } = await supabase
                .from('film_entries')
                .select('rotten_tom')
                .ilike('title', filmTitles[rti])
                .gt('rotten_tom', 0)
                .limit(1);
              if (siblingRT && siblingRT.length > 0) {
                rtScore = Number(siblingRT[0].rotten_tom);
                console.log('    ' + film.title + ': Borrowed RT from sibling pick (' + rtScore + '%)');
              }
            } catch (e) { /* ignore lookup failures */ }
          }
        }
 
        // ── BO fallback: check OTHER picks' film_entries for same title ──
        if (boMillions === 0) {
          for (var boi = 0; boi < filmTitles.length && boMillions === 0; boi++) {
            try {
              var { data: siblingBO } = await supabase
                .from('film_entries')
                .select('box_office, rotten_tom')
                .ilike('title', filmTitles[boi])
                .gt('box_office', 0)
                .limit(1);
              if (siblingBO && siblingBO.length > 0) {
                boMillions = Number(siblingBO[0].box_office);
                console.log('    ' + film.title + ': Borrowed BO from sibling pick ($' + boMillions.toFixed(1) + 'M)');
                // Also grab RT if we still don't have it
                if (rtScore === 0 && Number(siblingBO[0].rotten_tom) > 0) {
                  rtScore = Number(siblingBO[0].rotten_tom);
                  console.log('    ' + film.title + ': Also borrowed RT from sibling pick (' + rtScore + '%)');
                }
              }
            } catch (e) { /* ignore lookup failures */ }
          }
        }
 
        // ── Noise check ──
        // Keep a credit only if it has a theatrical (type 2 or 3) release
        // somewhere, past or scheduled, or any box office (fetched, this
        // pick's stored value, or borrowed above). Score is box office ×
        // RT, so a dropped credit always had 0 to contribute: the filter
        // can't change a score. Unknown release types (the details lookup
        // failed, or came back without release_dates) never drop a film on
        // their own; a NON_FILM_PATTERNS title with no box office still
        // does, as it did before.
        var noTheatricalRelease = !!filmDetails && filmDetails.theatrical === false;
        var hasStoredBO = storedBO > 0;
        if (boMillions === 0 && !hasStoredBO && (noTheatricalRelease || film.titleNoise)) {
          console.log('    Filtered out ' + (noTheatricalRelease ? 'credit with no theatrical release' : 'non-theatrical title') + ' and no box office: "' + film.title + '"');
          // Its duplicate titles too: a stale row stored under one of them
          // is the same noise credit (locked rows and rows with box office
          // are still never removed).
          filmTitles.forEach(function(t) { filteredNoiseTitles.push(String(t).toLowerCase()); });
          continue;
        }

        // Kept after all, but its OMDb call was skipped as likely noise (see
        // prefetchPickLookups) and no stored or borrowed RT turned up: look
        // it up now, so a film with box office isn't scored at 0%. Still at
        // most one OMDb call for this film this run.
        if (rtFetched === undefined && rtScore === 0) {
          var lateRT = await getRTScore(film.title, film.releaseDate.split('-')[0], filmDetails ? filmDetails.imdbId : null);
          if (lateRT === null) fetchFailures++;
          else rtScore = lateRT;
        }

        var score = Math.round((boMillions * rtScore / 100) * 100) / 100;
        filmResults.push({ aliases: film.aliases || [], title: film.title, releaseDate: formatDate(film.releaseDate), bo: Math.round(boMillions * 100) / 100, rt: rtScore, score: score });
        console.log('    ' + film.title + ': BO=' + boMillions.toFixed(1) + 'M, RT=' + rtScore + '%, Score=' + score.toFixed(2));
      }
 
      var totalScore = filmResults.reduce(function(sum, f) { return sum + f.score; }, 0);
 
      if (filmResults.length > 0) {
        // Titles TMDB returned this run, including duplicate titles dedup
        // folded into a kept film: a stored row under one of those is the
        // same film, so it's replaced rather than kept as "hand-added"
        // (which would count it twice).
        var tmdbTitles = [];
        filmResults.forEach(function(f) { [f.title].concat(f.aliases).forEach(function(t) { tmdbTitles.push(t.toLowerCase()); }); });
        var { data: currentFilms, error: currentFilmsErr } = await supabase.from('film_entries').select('*').eq('pick_id', pick.id).order('id');
        // Fail closed: without the stored rows, the rewrite below would drop
        // locked films and hand-added (non-TMDB) films alike, and this
        // pick's total would be wrong. Leave its films untouched and skip
        // this category's base/bonus writes this run (see below).
        if (currentFilmsErr) {
          console.error('    ' + ownerName + ': could not read current films, leaving them untouched this run:', currentFilmsErr.message);
          filmReadFailed = true;
          rankings.push({ member: pick.member_id, pick: actorName, totalScore: 0, films: [], status: 'film read failed' });
          continue;
        }
        // Locked films are left out here: applyRowLocks keeps them itself, and
        // pairs a renamed locked film with TMDB's copy under the original
        // title. Carrying it over as a "hand-added" film first would make it
        // look already present, so TMDB's copy would be written too and the
        // film counted twice.
        var filmLockedAt = function(i) {
          return !!locks[category + '|' + ownerName + '|row' + i] ||
            ['title', 'date', 'bo', 'rt', 'note'].some(function(k) { return !!locks[category + '|' + ownerName + '|d' + i + '|' + k]; });
        };
        // A row NOT returned by TMDB this run is normally assumed hand-added
        // (preserved below) — but if its title is one we just filtered as
        // noise (filteredNoiseTitles), it's actually a stale row from before
        // this filter existed, not a real hand-added film, so it's dropped
        // here instead of carried forward forever. Never a row with box
        // office (the noise check already looked at this pick's stored box
        // office, so this is a second guard, not the main one).
        var preservedFilms = (currentFilms || []).filter(function(f, i) {
          if (filmLockedAt(i)) return false;
          var titleLower = f.title.toLowerCase();
          if (tmdbTitles.includes(titleLower)) return false;
          if (filteredNoiseTitles.includes(titleLower) && !(Number(f.box_office) > 0)) {
            console.log('    ' + ownerName + ': removing stale noise film row now filtered: "' + f.title + '"');
            return false;
          }
          return true;
        }).map(function(f) { return { title: f.title, releaseDate: f.release_date, bo: Number(f.box_office) || 0, rt: Number(f.rotten_tom) || 0, score: Number(f.score) || 0, note: f.note }; });
        var freshRows = filmResults.concat(preservedFilms).map(function(f) { return { title: f.title, release_date: f.releaseDate || '', box_office: f.bo, rotten_tom: f.rt, score: f.score, note: f.note || null }; });

        // Commissioner locks from Settings (row and per-field) survive the
        // rewrite below; see api/_lib/rowLocks.js. A film whose box office
        // or RT was field-locked gets its score recomputed from the kept
        // values (BO × RT%), the same formula as above.
        var locked = applyRowLocks({
          current: (currentFilms || []).map(function(f) { return { title: f.title, release_date: f.release_date, box_office: Number(f.box_office) || 0, rotten_tom: Number(f.rotten_tom) || 0, score: Number(f.score) || 0, note: f.note }; }),
          next: freshRows,
          keyOf: function(f) { return String(f.title || '').toLowerCase(); },
          locks: locks,
          rowPrefix: category + '|' + ownerName + '|row',
          fieldPrefix: category + '|' + ownerName + '|d',
          fieldMap: { title: 'title', date: 'release_date', bo: 'box_office', rt: 'rotten_tom', note: 'note' },
        });
        if (locked.unchanged) console.log('    ' + ownerName + ': fewer films than before, so a locked film could not keep its position; left this pick\'s films as stored. Re-check its locks in Settings.');
        else if (locked.kept > 0) console.log('    ' + ownerName + ': kept ' + locked.kept + ' locked film row(s)');
        // Score is always derived from box_office × rotten_tom% — for a
        // fresh TMDB row, a field-locked row (recomputed from its kept
        // values, as before), and now also a preserved row (TMDB stopped
        // returning this credit, e.g. an ensemble/re-release title another
        // pick's cross-pick borrow had already filled in box_office/
        // rotten_tom for) — EXCEPT a fully row-locked film, which rowLocks.js
        // guarantees is "kept ... exactly as it is"; recomputing its score
        // too would silently change a commissioner-protected value even
        // though its box_office/rotten_tom didn't move. Before this, a
        // preserved-and-unlocked row's score was never recomputed either,
        // so real box_office/rotten_tom (borrowed from a sibling pick) and
        // a stale score of 0 could sit inconsistently forever, with no run
        // ever fixing it short of a commissioner Settings save (which
        // already force-recomputes every film's score unconditionally).
        var rowLockedTitles = {};
        (currentFilms || []).forEach(function(f, i) {
          if (locks[category + '|' + ownerName + '|row' + i]) rowLockedTitles[String(f.title).toLowerCase()] = true;
        });
        var filmRows = locked.rows.map(function(f) {
          var score = rowLockedTitles[String(f.title).toLowerCase()]
            ? Number(f.score) || 0
            : Math.round(((Number(f.box_office) || 0) * (Number(f.rotten_tom) || 0) / 100) * 100) / 100;
          return { pick_id: pick.id, title: f.title, release_date: f.release_date || '', box_office: f.box_office, rotten_tom: f.rotten_tom, score: score, note: f.note || null };
        });
        var allFilms = filmRows.map(function(f) { return { title: f.title, releaseDate: f.release_date, bo: f.box_office, rt: f.rotten_tom, score: f.score, note: f.note }; });

        await supabase.from('film_entries').delete().eq('pick_id', pick.id);
        var { error: filmErr } = await supabase.from('film_entries').insert(filmRows);
        if (filmErr) console.error('    Failed to update films for ' + actorName + ':', filmErr.message);
 
        totalScore = allFilms.reduce(function(sum, f) { return sum + f.score; }, 0);
 
        if (!isFieldLocked(locks, category, ownerName, 'metric')) {
          await supabase.from('picks').update({ metric: Math.round(totalScore * 100) / 100, updated_at: new Date().toISOString() }).eq('id', pick.id);
        } else { console.log('    ' + ownerName + ': metric is locked, skipping'); }
 
        rankings.push({ member: pick.member_id, pick: actorName, totalScore: Math.round(totalScore * 100) / 100, filmCount: allFilms.length, films: allFilms.map(function(f) { return f.title + ' (' + f.bo + 'M × ' + f.rt + '% = ' + f.score + ')'; }) });
      } else {
        // No real films survived this run's filters — but a stale noise row
        // from before this filter existed may still be sitting in
        // film_entries (the pick's ONLY credit was noise, so there's no
        // fresh TMDB row to trigger the normal rewrite path above). Clear
        // any such row here too, same filteredNoiseTitles check, skipping
        // locked rows.
        var { data: currentFilmsEmpty, error: currentFilmsEmptyErr } = await supabase.from('film_entries').select('*').eq('pick_id', pick.id).order('id');
        if (currentFilmsEmptyErr) {
          console.error('    ' + ownerName + ': could not read current films, leaving them untouched this run:', currentFilmsEmptyErr.message);
        } else {
          var filmLockedAtEmpty = function(i) {
            return !!locks[category + '|' + ownerName + '|row' + i] ||
              ['title', 'date', 'bo', 'rt', 'note'].some(function(k) { return !!locks[category + '|' + ownerName + '|d' + i + '|' + k]; });
          };
          var staleNoiseRows = (currentFilmsEmpty || []).filter(function(f, i) {
            return !filmLockedAtEmpty(i) && !(Number(f.box_office) > 0) && filteredNoiseTitles.includes(f.title.toLowerCase());
          });
          // Locks are keyed by row position (api/_lib/rowLocks.js). Removing
          // a row ahead of a locked one would shift that lock onto a
          // different row, so in that case leave this pick's rows as they
          // are (the same fail-safe applyRowLocks uses).
          var firstStaleIdx = (currentFilmsEmpty || []).findIndex(function(f) { return staleNoiseRows.indexOf(f) >= 0; });
          var lockAfterStale = firstStaleIdx >= 0 && (currentFilmsEmpty || []).some(function(f, i) { return i > firstStaleIdx && filmLockedAtEmpty(i); });
          if (lockAfterStale) {
            console.log('    ' + ownerName + ': a locked film sits after a stale noise row; left this pick\'s films as stored. Re-check its locks in Settings.');
            staleNoiseRows = [];
          }
          if (staleNoiseRows.length > 0) {
            console.log('    ' + ownerName + ': removing ' + staleNoiseRows.length + ' stale noise film row(s) now filtered (' + staleNoiseRows.map(function(f) { return f.title; }).join(', ') + ')');
            var keptRows = (currentFilmsEmpty || []).filter(function(f) { return staleNoiseRows.indexOf(f) === -1; })
              .map(function(f) { return { pick_id: pick.id, title: f.title, release_date: f.release_date, box_office: f.box_office, rotten_tom: f.rotten_tom, score: f.score, note: f.note }; });
            await supabase.from('film_entries').delete().eq('pick_id', pick.id);
            if (keptRows.length > 0) {
              var { error: reinsertErr } = await supabase.from('film_entries').insert(keptRows);
              if (reinsertErr) console.error('    Failed to rewrite films for ' + actorName + ' after removing stale noise rows:', reinsertErr.message);
            }
          }
        }
        var { data: existingAll, error: existingAllErr } = await supabase.from('film_entries').select('score').eq('pick_id', pick.id);
        if (existingAllErr) { console.error('    ' + ownerName + ': could not read stored films:', existingAllErr.message); filmReadFailed = true; continue; }
        var existingTot = (existingAll || []).reduce(function(sum, f) { return sum + Number(f.score || 0); }, 0);
        rankings.push({ member: pick.member_id, pick: actorName, totalScore: existingTot, filmCount: 0, films: [], status: 'no TMDB films in FY window' });
      }
    }
 
    // Sort descending by totalScore, then apply tiebreaker
    if (filmReadFailed) {
      console.error('  ' + category + ': a film read failed, so this ranking is incomplete; skipping base/bonus writes for ' + category + ' this run');
      results[category] = { status: 'skipped', reason: 'film read failed for at least one pick; base/bonus not updated this run',
        unmatched: rankings.filter(function(r) { return r.status === 'not found on TMDB'; }).map(function(r) { return { member: r.member, pick: r.pick }; }) };
      continue;
    }

    rankings.sort(function(a, b) { return b.totalScore - a.totalScore; });
    rankings = assignBasePointsWithTiebreaker(rankings, picks.length);
 
    var updated = 0;
    for (var r of rankings) {
      var matchingPick = picks.find(function(p) { return p.member_id === r.member; });
      if (matchingPick) {
        var own = memberNameById[matchingPick.member_id] || matchingPick.member_id;
        var baseLocked = isFieldLocked(locks, category, own, 'base');

        // Oscar bonus (see OSCAR_CATEGORIES/resolveOscarBonusForPick above) —
        // matched by fuzzy name against each category's precomputed
        // winner/nominee candidates, never overwriting a lock, never
        // guessed if nothing was confidently resolved for this person.
        var bonusEntry = resolveOscarBonusForPick(r.pick, oscarCategoryResults, matchingPick.bonus_note);
        var bonusLocked = isFieldLocked(locks, category, own, 'bonus');
        var bonusWritable = !!bonusEntry && !bonusLocked;
        r.bonusDetected = bonusEntry ? bonusEntry.label : undefined;

        var updateObj = {};
        if (!baseLocked) updateObj.base = r.base;
        else console.log('    ' + own + ': base is locked, skipping');
        if (bonusWritable) { updateObj.bonus = bonusEntry.tier; updateObj.bonus_note = bonusEntry.label; }
        else if (bonusEntry && bonusLocked) console.log('    ' + own + ': bonus is locked, skipping');

        // newBaseVal/newBonusVal/writeFailed feed the score_events diff
        // below — a locked field is a legitimate no-op (value unchanged),
        // a failed write is NOT (nothing actually changed in the DB, so
        // there's nothing to log a delta for).
        var newBaseVal, newBonusVal, writeFailed = false;
        if (Object.keys(updateObj).length > 0) {
          // Optimistic concurrency on whichever of base/bonus this cycle
          // writes — same fix, same reasoning as update-sports.js's
          // identical comment: without conditioning on the pre-update
          // value just read (matchingPick.base/bonus), two near-
          // simultaneous invocations of this cron (the scheduled weekly
          // run and a visitor's manual Refresh via api/refresh-all.js, or
          // a retried Vercel cron trigger) both push their own
          // score_events row for the same real change. A lost race is
          // folded into the existing `writeFailed` path below — it
          // already means "nothing changed from this invocation's own
          // perspective," which is exactly right here too: a concurrent
          // run already applied it, so this one must not record it again.
          var updateQuery = supabase.from('picks').update(updateObj).eq('id', matchingPick.id);
          if (!baseLocked) updateQuery = updateQuery.eq('base', matchingPick.base);
          if (bonusWritable) updateQuery = updateQuery.eq('bonus', matchingPick.bonus);
          var { data: updatedPickRows, error } = await updateQuery.select('id');
          if (!error && updatedPickRows && updatedPickRows.length > 0) {
            updated++;
            newBaseVal = baseLocked ? (Number(matchingPick.base) || 0) : (Number(r.base) || 0);
            newBonusVal = bonusWritable ? bonusEntry.tier : (Number(matchingPick.bonus) || 0);
          } else {
            if (!error) console.log('    ' + own + ': base/bonus changed under us (a concurrent run already applied this) — skipping duplicate score event');
            writeFailed = true;
            newBaseVal = Number(matchingPick.base) || 0;
            newBonusVal = Number(matchingPick.bonus) || 0;
          }
        } else {
          updated++;
          newBaseVal = Number(matchingPick.base) || 0;
          newBonusVal = Number(matchingPick.bonus) || 0;
        }

        // Diff against the pre-update row (matchingPick.base/bonus) — same
        // pattern as update-sports.js, just computed here in the second
        // pass since that's where base actually gets written for this
        // cron (base is ranked/assigned only after ALL picks' metrics
        // are known, unlike sports/college/events/billboard where it's
        // inline in the same per-pick loop). Now accounts for a bonus
        // change too, not just base.
        if (!writeFailed) {
          var oldTotal = (Number(matchingPick.base) || 0) + (Number(matchingPick.bonus) || 0);
          var newTotal = newBaseVal + newBonusVal;
          var delta = Math.round((newTotal - oldTotal) * 10) / 10;
          if (delta !== 0) {
            var causeParts = [];
            if (!baseLocked) causeParts.push((Math.round((r.totalScore || 0) * 100) / 100) + ' pts' +
              (r.filmCount ? ' (' + r.filmCount + ' film' + (r.filmCount === 1 ? '' : 's') + ')' : '') +
              (r.status ? ' [' + r.status + ']' : ''));
            if (bonusWritable) causeParts.push(bonusEntry.label);
            scoreEvents.push({
              season_year: seasonYear,
              member_id: matchingPick.member_id,
              category: category,
              delta: delta,
              cause: r.pick + ' — ' + (causeParts.join(' — ') || 'updated'),
              source: 'update-entertainment',
            });
          }
        }
      }
    }

    console.log('  ' + category + ': Updated ' + updated + '/' + picks.length + ' picks\n');
    // `status` is kept on each row: cron_runs' extractor reads 'not found on
    // TMDB' from it (api/_lib/cronRuns.js). noneMatched: every pick failed
    // the TMDB person search at once, which means TMDB was unreachable or
    // changed, not that every name is wrong.
    var notFoundCount = rankings.filter(function(r) { return r.status === 'not found on TMDB'; }).length;
    results[category] = { status: 'updated', updated: updated, total: picks.length, fetchFailures: fetchFailures, omdbCached: omdbCached, noneMatched: notFoundCount > 0 && notFoundCount === picks.length, rankings: rankings.map(function(r) { return { rank: r.rank, member: r.member, pick: r.pick, totalScore: r.totalScore, filmCount: r.filmCount, base: r.base, bonusDetected: r.bonusDetected, films: r.films, status: r.status }; }) };
  }

  results.priorSeasonOscars = await settlePriorSeasonOscars(supabase, seasonYear, memberNameById, scoreEvents);

  await writeScoreEventsAndNotify(supabase, scoreEvents, memberNameById);

  console.log('  Done!');
  return res.status(200).json({ message: 'Actor/Actress box office update complete', season: seasonYear, fantasyYear: { start: FY_START, end: FY_END }, timestamp: new Date().toISOString(), results: results });
};

module.exports = handler;
// Exposed for tests (src/cron/updateEntertainment.test.js).
module.exports.getBoxOffice = getBoxOffice;
module.exports.getRTScore = getRTScore;
module.exports.getMovieDetails = getMovieDetails;
module.exports.dedupeFilms = dedupeFilms;
module.exports.isLikelyNoise = isLikelyNoise;
module.exports.excludedFilmTitles = excludedFilmTitles;
module.exports.resolveFilmValue = resolveFilmValue;
module.exports.cachedRTFor = cachedRTFor;
module.exports.assignBasePointsWithTiebreaker = assignBasePointsWithTiebreaker;
module.exports.mapWithConcurrency = mapWithConcurrency;
module.exports.resolvePerson = resolvePerson;
module.exports.computeOscarCategoryResults = computeOscarCategoryResults;
module.exports.resolveOscarBonusForPick = resolveOscarBonusForPick;
module.exports.OSCAR_CATEGORIES = OSCAR_CATEGORIES;
// Test hook: run with different concurrency (1/1 = the old one-at-a-time order).
module.exports.setConcurrency = function(picks, films) { PICK_CONCURRENCY = picks; FILM_CONCURRENCY = films; };

// Run log + Health panel + failure alerts (api/_lib/cronRuns.js). Keep last:
// it wraps the export and keeps every helper attached to it above.
module.exports = require('../_lib/cronRuns').withRunLog('update-entertainment', module.exports);
