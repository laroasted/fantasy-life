// Game-day push: one push per claimed member on a day when any of their
// picks plays, listing each game with its start time. Built from ESPN's
// daily scoreboards (and Jolpica's F1 calendar), not calendar_events, which
// only holds league-level dates.
//
// Triggered by api/push.js?action=game-day (CRON_SECRET-gated), which
// vercel.json's "game-day" schedule hits every morning US Eastern. Lives
// under api/_lib/ so it doesn't count against the Hobby plan's 12-function
// cap (see AGENTS.md).
//
// What counts as "plays today" (Eastern date of the start time):
//   - NFL, NBA, NHL, MLB, MLS, NCAAF, NCAAB: a game on that league's ESPN
//     scoreboard for today that involves the pick's team. Preseason games,
//     finished games and postponed or canceled ones are left out. The pick
//     is resolved against the league's full team list the same way the
//     scoring crons do (api/_lib/pickMatch.js), then found in today's games
//     by ESPN team id, so a pick never matches a different team that just
//     happens to be playing today.
//   - Golf: a PGA tournament in progress today with the golfer in the
//     field (a golfer marked CUT, WD or DQ is left out).
//   - Tennis: an ATP men's singles match today with the player in it
//     (the league scores men's singles only).
//   - F1: a Grand Prix whose race starts today; every F1 pick gets it.
//   - Actor, Actress, Musician, Country, Stock: nothing to push.
//
// A league whose read fails is skipped for the day and named in
// `failedReads`; the other leagues still go out. Not deduplicated: a
// duplicate schedule delivery would send a second copy that day.

const { sendPushToMember } = require('./push');
const { selectPicks } = require('./externalIds');
const { resolveTeamForPick, resolveCollegeTeamById, matchCollegeTeam, matchAthleteStrict } = require('./pickMatch');

const GAME_DAY_TIME_ZONE = 'America/New_York';
const ESPN = 'https://site.api.espn.com/apis/site/v2/sports';
const MAX_LINES = 4;

const TEAM_LEAGUES = {
  NFL: { sport: 'football', league: 'nfl' },
  NBA: { sport: 'basketball', league: 'nba' },
  NHL: { sport: 'hockey', league: 'nhl' },
  MLB: { sport: 'baseball', league: 'mlb' },
  MLS: { sport: 'soccer', league: 'usa.1' },
  // groups=80 is FBS, groups=50 is Division I; without them ESPN's college
  // scoreboards return only a featured slice of the day's games.
  NCAAF: { sport: 'football', league: 'college-football', college: true, scoreboardParams: '&groups=80&limit=300' },
  NCAAB: { sport: 'basketball', league: 'mens-college-basketball', college: true, scoreboardParams: '&groups=50&limit=400' },
};

// "YYYY-MM-DD" for `date` as seen in `timeZone`.
function localDateString(date, timeZone = GAME_DAY_TIME_ZONE) {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

function startTimeText(iso, timeZone = GAME_DAY_TIME_ZONE) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', minute: '2-digit' }).format(d) + ' ET';
}

function isOnDay(iso, today) {
  const d = new Date(iso);
  return !Number.isNaN(d.getTime()) && localDateString(d) === today;
}

async function defaultFetchJson(url) {
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

// ── Team leagues ──

// Same {id, teamName, displayName, nickname, abbreviation, location} shape
// the scoring crons match against.
function parseTeamList(data) {
  const teams = data?.sports?.[0]?.leagues?.[0]?.teams || [];
  const out = [];
  for (const t of teams) {
    const team = t.team || {};
    if (!team.id) continue;
    out.push({
      id: String(team.id), teamName: team.name || '', displayName: team.displayName || '',
      nickname: team.nickname || '', abbreviation: team.abbreviation || '', location: team.location || '',
    });
  }
  return out;
}

function isUnplayable(statusType) {
  if (!statusType) return false;
  if (statusType.state === 'post' || statusType.completed) return true;
  return /POSTPONED|CANCELED|CANCELLED|SUSPENDED|FORFEIT/i.test(statusType.name || '');
}

// Today's games from one league's scoreboard: { id, start, timeValid,
// note, teams: [{ id, homeAway, name }] }.
function parseTeamGames(data, today) {
  const out = [];
  for (const e of data?.events || []) {
    const comp = e?.competitions?.[0];
    if (!comp) continue;
    if (e?.season?.type === 1) continue; // preseason
    if (isUnplayable(comp?.status?.type || e?.status?.type)) continue;
    const start = comp.date || e.date;
    if (!start || !isOnDay(start, today)) continue;
    const teams = (comp.competitors || []).map((c) => ({
      id: String(c?.team?.id ?? ''),
      homeAway: c?.homeAway,
      name: c?.team?.shortDisplayName || c?.team?.name || c?.team?.displayName || '',
    })).filter((t) => t.id);
    if (teams.length !== 2) continue;
    const note = (comp.notes || []).map((n) => n?.headline).find(Boolean) || '';
    out.push({ id: String(e.id || ''), start, timeValid: comp.timeValid !== false, note, teams });
  }
  return out;
}

function resolvePickTeam(pick, teams, category, config) {
  if (config.college) return resolveCollegeTeamById(pick, teams, null, category) || matchCollegeTeam(pick.pick, teams);
  return resolveTeamForPick(pick, teams, category).team;
}

function teamGameLine(game, teamId) {
  const me = game.teams.find((t) => t.id === teamId);
  const opp = game.teams.find((t) => t.id !== teamId);
  if (!me || !opp) return null;
  const sep = me.homeAway === 'away' ? '@' : 'vs';
  const when = game.timeValid ? startTimeText(game.start) : 'time TBD';
  return `${me.name} ${sep} ${opp.name} ${when}${game.note ? ` (${game.note})` : ''}`.trim();
}

async function teamLeagueItems(category, config, picks, today, fetchJson) {
  const ymd = today.replace(/-/g, '');
  const base = `${ESPN}/${config.sport}/${config.league}`;
  const [teamData, boardData] = await Promise.all([
    fetchJson(`${base}/teams?limit=1000`),
    fetchJson(`${base}/scoreboard?dates=${ymd}${config.scoreboardParams || ''}`),
  ]);
  const teams = parseTeamList(teamData);
  if (teams.length === 0) throw new Error('empty team list');
  const games = parseTeamGames(boardData, today);
  const items = [];
  for (const pick of picks) {
    const team = resolvePickTeam(pick, teams, category, config);
    if (!team) continue;
    for (const g of games) {
      if (!g.teams.some((t) => t.id === String(team.id))) continue;
      const text = teamGameLine(g, String(team.id));
      if (text) items.push({ memberId: pick.member_id, category, pick: pick.pick, start: g.start, text });
    }
  }
  return items;
}

// ── Golf ──

function parseGolfField(data, today) {
  const out = [];
  for (const e of data?.events || []) {
    if (isUnplayable(e?.status?.type)) continue;
    const startDay = e.date ? localDateString(new Date(e.date)) : null;
    const endDay = e.endDate ? localDateString(new Date(e.endDate)) : startDay;
    if (!startDay || today < startDay || today > endDay) continue;
    const athletes = [];
    for (const c of e?.competitions?.[0]?.competitors || []) {
      const name = c?.athlete?.displayName || c?.athlete?.fullName;
      if (!name) continue;
      const pos = String(c?.status?.position?.displayValue || c?.status?.displayValue || '');
      if (/^(CUT|MC|WD|DQ)$/i.test(pos.trim())) continue;
      athletes.push({ name });
    }
    out.push({ name: e.shortName || e.name || 'PGA Tour event', athletes });
  }
  return out;
}

async function golfItems(picks, today, fetchJson) {
  const data = await fetchJson(`${ESPN}/golf/pga/scoreboard`);
  const items = [];
  for (const event of parseGolfField(data, today)) {
    for (const pick of picks) {
      const hit = matchAthleteStrict(pick.pick, event.athletes);
      if (hit) items.push({ memberId: pick.member_id, category: 'Golf', pick: pick.pick, start: null, text: `${hit.name} plays ${event.name}` });
    }
  }
  return items;
}

// ── Tennis (ATP men's singles) ──

function parseTennisMatches(data, today) {
  const out = [];
  for (const e of data?.events || []) {
    const grouping = (e.groupings || []).find((g) => g?.grouping?.slug === 'mens-singles');
    const comps = grouping ? grouping.competitions || [] : [];
    for (const c of comps) {
      if (isUnplayable(c?.status?.type)) continue;
      const start = c.date || c.startDate;
      if (!start || !isOnDay(start, today)) continue;
      const players = (c.competitors || []).map((ct) => ({ name: ct?.athlete?.displayName || ct?.athlete?.name || '' })).filter((p) => p.name);
      if (players.length !== 2) continue;
      out.push({ tournament: e.shortName || e.name || '', start, players });
    }
  }
  return out;
}

async function tennisItems(picks, today, fetchJson) {
  const data = await fetchJson(`${ESPN}/tennis/atp/scoreboard`);
  const items = [];
  for (const m of parseTennisMatches(data, today)) {
    for (const pick of picks) {
      const hit = matchAthleteStrict(pick.pick, m.players);
      if (!hit) continue;
      const opp = m.players.find((p) => p !== hit);
      const text = `${hit.name} vs ${opp.name} ${startTimeText(m.start)}${m.tournament ? ` (${m.tournament})` : ''}`;
      items.push({ memberId: pick.member_id, category: 'Tennis', pick: pick.pick, start: m.start, text });
    }
  }
  return items;
}

// ── F1 ──

function findRaceToday(data, today) {
  const races = data?.MRData?.RaceTable?.Races || [];
  for (const r of races) {
    if (!r.date) continue;
    const start = `${r.date}T${r.time || '00:00:00Z'}`;
    if (isOnDay(start, today)) return { name: r.raceName || 'Grand Prix', start };
  }
  return null;
}

async function f1Items(picks, today, fetchJson) {
  const year = today.slice(0, 4);
  const data = await fetchJson(`https://api.jolpi.ca/ergast/f1/${year}/races.json?limit=40`);
  const race = findRaceToday(data, today);
  if (!race) return [];
  return picks.map((pick) => ({
    memberId: pick.member_id, category: 'F1', pick: pick.pick, start: race.start,
    text: `${pick.pick}: ${race.name} ${startTimeText(race.start)}`,
  }));
}

// ── Message ──

// Pure text builder: { title, body, url } for one member's items.
function buildGameDayPush(items) {
  if (!items || items.length === 0) return null;
  const sorted = items.slice().sort((a, b) => {
    if (!a.start && !b.start) return 0;
    if (!a.start) return -1; // all-day (golf) first
    if (!b.start) return 1;
    return new Date(a.start) - new Date(b.start);
  });
  const lines = sorted.slice(0, MAX_LINES).map((i) => i.text);
  if (sorted.length > MAX_LINES) lines.push(`+${sorted.length - MAX_LINES} more`);
  const title = sorted.length === 1 ? 'Game day: your pick plays today' : `Game day: ${sorted.length} of your picks play today`;
  return { title, body: lines.join(' · '), url: '/?tab=scoreboard' };
}

// ── Run ──

async function runGameDay(supabase, { memberId = null, dryRun = false, now = new Date(), send = sendPushToMember, fetchJson = defaultFetchJson } = {}) {
  const result = (extra) => Object.assign({ ok: true, sent: 0, failed: 0, pushes: [], failedReads: [] }, extra);

  const { data: season, error: sErr } = await supabase
    .from('seasons').select('year, fy_start, fy_end')
    .eq('status', 'active').maybeSingle();
  if (sErr) throw new Error(`season lookup failed: ${sErr.message}`);
  if (!season) return result({ skipped: 'no_active_season' });

  const today = localDateString(now);
  if ((season.fy_start && today < season.fy_start) || (season.fy_end && today > season.fy_end)) {
    return result({ skipped: 'offseason' });
  }

  let subQuery = supabase.from('push_subscriptions').select('member_id').not('member_id', 'is', null);
  if (memberId) subQuery = subQuery.eq('member_id', memberId);
  const { data: subs, error: subErr } = await subQuery;
  if (subErr) throw new Error(`push_subscriptions lookup failed: ${subErr.message}`);
  const recipients = new Set((subs || []).map((s) => s.member_id));
  if (recipients.size === 0) return result({ skipped: 'no_subscription' });

  const { data: picks, error: pErr } = await selectPicks(supabase, 'id, member_id, category, pick', (q) => q.eq('season_year', season.year));
  if (pErr) throw new Error(`picks lookup failed: ${pErr.message}`);
  const byCategory = {};
  (picks || []).forEach((p) => {
    if (!recipients.has(p.member_id) || !p.pick) return;
    (byCategory[p.category] = byCategory[p.category] || []).push(p);
  });

  const jobs = [];
  Object.keys(TEAM_LEAGUES).forEach((cat) => {
    if (byCategory[cat]) jobs.push([cat, () => teamLeagueItems(cat, TEAM_LEAGUES[cat], byCategory[cat], today, fetchJson)]);
  });
  if (byCategory.Golf) jobs.push(['Golf', () => golfItems(byCategory.Golf, today, fetchJson)]);
  if (byCategory.Tennis) jobs.push(['Tennis', () => tennisItems(byCategory.Tennis, today, fetchJson)]);
  if (byCategory.F1) jobs.push(['F1', () => f1Items(byCategory.F1, today, fetchJson)]);

  const out = result({});
  const settled = await Promise.allSettled(jobs.map(([, fn]) => fn()));
  const items = [];
  settled.forEach((s, i) => {
    if (s.status === 'fulfilled') items.push(...s.value);
    else {
      console.error(`game-day: ${jobs[i][0]} read failed:`, s.reason && s.reason.message);
      out.failedReads.push(jobs[i][0]);
    }
  });
  // Every league read failed: an outage, not a day with no games.
  if (jobs.length > 0 && out.failedReads.length === jobs.length) {
    throw new Error(`every schedule read failed (${out.failedReads.join(', ')})`);
  }

  const byMember = {};
  items.forEach((it) => { (byMember[it.memberId] = byMember[it.memberId] || []).push(it); });
  for (const id of Object.keys(byMember)) {
    const push = buildGameDayPush(byMember[id]);
    if (!push) continue;
    out.pushes.push(Object.assign({ memberId: id }, push));
    if (dryRun) continue;
    try {
      const r = await send(supabase, id, push);
      out.sent += (r && r.sent) || 0;
      out.failed += (r && r.failed) || 0;
      // Same as the weekly digest: a sender that couldn't try at all counts
      // as a failure; 'no_subscriptions' does not.
      if (r && (r.reason === 'not_configured' || r.reason === 'lookup_failed')) out.failed += 1;
    } catch (err) {
      console.error(`game-day: send to ${id} failed:`, err.message);
      out.failed += 1;
    }
  }
  if (out.pushes.length === 0) out.skipped = 'no_games_today';
  return out;
}

module.exports = {
  GAME_DAY_TIME_ZONE,
  TEAM_LEAGUES,
  localDateString,
  startTimeText,
  parseTeamList,
  parseTeamGames,
  teamGameLine,
  parseGolfField,
  parseTennisMatches,
  findRaceToday,
  buildGameDayPush,
  runGameDay,
};
