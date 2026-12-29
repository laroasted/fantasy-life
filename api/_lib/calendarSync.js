// Keeps calendar_events filled in (table columns: supabase/phase30_calendar_sync.sql).
//
// Runs daily as api/push.js?action=calendar-sync, and right after a draft is
// finalized. For the active season it:
//   1. adds the fixed event list (calendarTemplate.js) if the season has no
//      events besides films yet;
//   2. sets the Oscar date from Wikipedia, the source scoring already uses;
//   3. matches film rows to film_entries, the films the scoreboard counts;
//   4. sets sports dates from ESPN's schedules (espnDates.js) as they come out.
//
// It never touches a row a person entered or changed: it only manages rows
// where auto_date is set and still equals event_date. It never deletes
// anything but film rows, and a failed read changes nothing.
//
// Lives under api/_lib/ so it doesn't count toward Vercel's 12-function cap.

const { seasonTemplate } = require('./calendarTemplate');
const { addDays, localDateString } = require('./dates');
const { fetchEspnDates } = require('./espnDates');
const { fetchWikipediaWikitext, resolveOscarNight } = require('./fantasyYear');

// A confirmed date, or any sports date, moving further than this is more likely
// a bad page edit or a misread schedule, so it's reported instead of applied.
const MAX_JUMP_DAYS = 14;
// Many credits are documentaries and TV specials that never earn anything.
// They're listed until this long after release, then dropped.
const NO_BOX_OFFICE_DAYS = 14;

const isManaged = (row) => !!row.auto_date && row.auto_date === row.event_date;
const normTitle = (t) => String(t || '').toLowerCase().replace(/&/g, 'and').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const daysBetween = (a, b) => Math.abs(Date.parse(a) - Date.parse(b)) / 86400000;

// film_entries.release_date is "MM-DD-YY" from the cron; Settings can hold
// anything typed. Same shapes as src/utils/filmDates.js.
function filmDateIso(str) {
  const s = String(str || '').trim();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  let y, mo, d;
  if (m) [y, mo, d] = [+m[1], +m[2], +m[3]];
  else if ((m = s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{2}|\d{4})$/))) [mo, d, y] = [+m[1], +m[2], +m[3] + (m[3].length === 2 ? 2000 : 0)];
  else return null;
  const date = new Date(Date.UTC(y, mo - 1, d));
  return date.getUTCMonth() === mo - 1 && date.getUTCDate() === d ? date.toISOString().slice(0, 10) : null;
}

/** One calendar row per film, listing every member whose pick is in it. */
function buildFilmRows({ year, picks, films, memberNameById, start, end, today }) {
  const pickById = {};
  picks.forEach((p) => { pickById[p.id] = p; });
  const byTitle = new Map();
  films.forEach((f) => {
    const pick = pickById[f.pick_id];
    const date = filmDateIso(f.release_date);
    const key = normTitle(f.title);
    if (!pick || !date || !key || date < start || date > end) return;
    if (!byTitle.has(key)) byTitle.set(key, { title: f.title, date, boxOffice: 0, credits: [] });
    const film = byTitle.get(key);
    film.boxOffice = Math.max(film.boxOffice, Number(f.box_office) || 0);
    if (!film.credits.some((c) => c.id === pick.id)) film.credits.push({ id: pick.id, name: pick.pick, owner: memberNameById[pick.member_id] || pick.member_id, category: pick.category });
  });
  const cutoff = addDays(today, -NO_BOX_OFFICE_DAYS);
  return [...byTitle.entries()].filter(([, f]) => f.boxOffice > 0 || f.date >= cutoff).map(([key, f]) => {
    const credits = f.credits.sort((a, b) => a.category.localeCompare(b.category) || a.owner.localeCompare(b.owner));
    return {
      season_year: year, event_key: 'film|' + key, event_date: f.date, auto_date: f.date, is_date_tbd: false,
      category: 'Film', event_type: 'film_release', is_bonus_eligible: false, title: f.title,
      subtitle: credits.length === 1 ? `${credits[0].name} (${credits[0].owner} · ${credits[0].category})`
        : credits.map((c) => `${c.name} (${c.owner})`).join(', '),
      sort_order: 2, status: 'upcoming',
    };
  });
}

/** What to insert, update and delete so film rows match `wanted`. */
function planFilmChanges(existing, wanted) {
  const wantedByTitle = new Map(wanted.map((w) => [normTitle(w.title), w]));
  const seen = new Set();
  const plan = { inserts: [], updates: [], deletes: [] };
  // Rows a person owns come first, so a duplicate the job made gives way.
  [...existing].sort((a, b) => isManaged(a) - isManaged(b)).forEach((row) => {
    const key = row.event_key && row.event_key.startsWith('film|') ? row.event_key.slice(5) : normTitle(row.title);
    const want = wantedByTitle.get(key);
    if (!isManaged(row)) { seen.add(key); return; }
    if (!want || seen.has(key)) { plan.deletes.push(row); return; }
    seen.add(key);
    const patch = {};
    ['event_date', 'title', 'subtitle', 'event_key'].forEach((k) => { if (row[k] !== want[k]) patch[k] = want[k]; });
    if (patch.event_date) patch.auto_date = want.auto_date;
    if (Object.keys(patch).length) plan.updates.push({ row, patch });
  });
  wantedByTitle.forEach((w, key) => { if (!seen.has(key)) plan.inserts.push(w); });
  return plan;
}

// Every write repeats the "still managed" check in the database, so a date
// changed by hand while the job runs isn't overwritten.
const guarded = (query, row) => query.eq('id', row.id).eq('event_date', row.event_date).eq('auto_date', row.auto_date);

const check = (what, { data, error }) => {
  if (error) throw Object.assign(new Error(`${what} failed: ${error.message}`), { code: error.code });
  return data || [];
};

async function runCalendarSync(supabase, { now = new Date(), fetchWikitext = fetchWikipediaWikitext, fetchSchedule } = {}) {
  const today = localDateString(now);
  const { data: season, error: seasonErr } = await supabase.from('seasons').select('year, fy_start, fy_end').eq('status', 'active').maybeSingle();
  if (seasonErr) throw new Error('season lookup failed: ' + seasonErr.message);
  if (!season) return { skipped: 'no_active_season' };
  const year = season.year;

  const read = await supabase.from('calendar_events').select('id, title, subtitle, event_date, event_type, event_key, auto_date, is_date_tbd').eq('season_year', year);
  if (read.error && /event_key|auto_date|is_date_tbd/.test(read.error.message || '')) return { season: year, skipped: 'phase30_sql_not_run' };
  let rows = check('calendar read', read);
  const counts = { events_added: 0, films_added: 0, films_updated: 0, films_removed: 0, dates_set: 0 };
  const held = [];
  const setDate = async (row, date, trusted) => {
    if (row.event_date === date && !row.is_date_tbd) return;
    if (!trusted && daysBetween(row.event_date, date) > MAX_JUMP_DAYS) {
      held.push({ title: row.title, from: row.event_date, to: date });
      return;
    }
    check(`${row.title} date update`, await guarded(supabase.from('calendar_events').update({ event_date: date, auto_date: date, is_date_tbd: false }), row));
    counts.dates_set++;
  };

  // 1. A new season: add the fixed list. One insert, so it's all or nothing.
  if (!rows.some((r) => r.event_type !== 'film_release')) {
    const template = seasonTemplate(year, season.fy_start || today);
    const res = await supabase.from('calendar_events').insert(template).select('id, title, subtitle, event_date, event_type, event_key, auto_date, is_date_tbd');
    // 23505: another run (the finalize call and the schedule) got there first.
    if (res.error && res.error.code !== '23505') check('adding events', res);
    if (!res.error) { rows = rows.concat(res.data || []); counts.events_added = template.length; }
  }

  // 2. Oscar night.
  const oscarRows = rows.filter((r) => (r.event_key === 'oscars' || r.event_key === 'season_end') && isManaged(r));
  let oscarNight = null;
  if (oscarRows.length > 0) {
    const found = await resolveOscarNight(year, fetchWikitext);
    // The ceremony closing season Y is always early in Y+1.
    if (found && found >= `${year + 1}-01-15` && found <= `${year + 1}-05-31`) oscarNight = found;
    for (const row of oscarNight ? oscarRows : []) await setDate(row, oscarNight, row.is_date_tbd);
  }

  // 3. Films.
  const picks = check('picks read', await supabase.from('picks').select('id, member_id, category, pick').eq('season_year', year).in('category', ['Actor', 'Actress']));
  const films = picks.length === 0 ? [] : check('film read', await supabase.from('film_entries').select('pick_id, title, release_date, box_office').in('pick_id', picks.map((p) => p.id)));
  // No films at all means the film job hasn't run yet (or is mid-rewrite),
  // not that every film was cancelled.
  if (films.length > 0) {
    const members = check('members read', await supabase.from('members').select('id, name'));
    const memberNameById = {};
    members.forEach((m) => { memberNameById[m.id] = m.name; });
    const oscarRow = rows.find((r) => r.event_type === 'awards_show' && /academy awards/i.test(r.title) && r.event_date > `${year + 1}-01-01`);
    const wanted = buildFilmRows({
      year, picks, films, memberNameById, today, start: season.fy_start || `${year}-01-01`,
      end: oscarNight || (oscarRow && oscarRow.event_date) || season.fy_end || `${year + 1}-03-31`,
    });
    const plan = planFilmChanges(rows.filter((r) => r.event_type === 'film_release'), wanted);
    // Deletes first: an old row may hold the key a renamed row needs.
    for (const row of plan.deletes) check('film delete', await guarded(supabase.from('calendar_events').delete(), row));
    for (const { row, patch } of plan.updates) check('film update', await guarded(supabase.from('calendar_events').update(patch), row));
    if (plan.inserts.length > 0) check('film insert', await supabase.from('calendar_events').upsert(plan.inserts, { onConflict: 'season_year,event_key', ignoreDuplicates: true }));
    counts.films_added = plan.inserts.length;
    counts.films_updated = plan.updates.length;
    counts.films_removed = plan.deletes.length;
  }

  // 4. Sports. Last, so a slow ESPN can't hold up anything above. A confirmed
  // date is rechecked until it passes, in case the event moves.
  const sportsRows = rows.filter((r) => r.event_key && isManaged(r) && (r.is_date_tbd || r.event_date >= today));
  const espn = await fetchEspnDates(year, sportsRows.map((r) => r.event_key), fetchSchedule);
  for (const row of sportsRows) if (espn.dates[row.event_key]) await setDate(row, espn.dates[row.event_key], false);

  return Object.assign({ season: year, held, espn_failed: espn.failed }, counts);
}

module.exports = { runCalendarSync, __testing: { buildFilmRows, planFilmChanges, filmDateIso, normTitle } };
