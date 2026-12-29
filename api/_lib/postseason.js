// Reading a team's postseason from ESPN, shared by update-sports.js and
// update-college.js. Each keeps its own round tables and points.

/**
 * The most advanced round whose keywords appear in `text`, or null. Checked
 * from the championship back, so text naming two rounds gets the later one.
 */
function classifyRound(text, rounds) {
  const lower = (text || '').toLowerCase();
  for (let i = rounds.length - 1; i >= 0; i--) {
    if (rounds[i].keywords.some((k) => lower.includes(k))) return { index: i, round: rounds[i] };
  }
  return null;
}

/** ESPN's schedule events for one team, or null if the read failed (never "no games"). */
async function fetchTeamScheduleEvents(sport, league, teamId, query = '') {
  try {
    const url = `https://site.api.espn.com/apis/site/v2/sports/${sport}/${league}/teams/${teamId}/schedule${query}`;
    const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(10000) });
    if (!res.ok) return null;
    const data = await res.json();
    return data?.events || [];
  } catch (err) {
    console.error(`  Team schedule fetch failed for team ${teamId}:`, err.message);
    return null;
  }
}

const scoreText = (c) => c?.score?.displayValue ?? (c?.score?.value != null ? String(c.score.value) : null);

/**
 * One schedule event from `teamId`'s side. `text` joins every field that can
 * carry a round name, for classifyRound(). `extraText` adds more of them.
 */
function parseScheduleGame(event, teamId, extraText = []) {
  const comp = event?.competitions?.[0];
  const competitors = comp?.competitors || [];
  const isTeam = (c) => String(c?.team?.id ?? c?.id) === String(teamId);
  const own = competitors.find(isTeam);
  const other = competitors.find((c) => !isTeam(c));
  const headlines = (comp?.notes || []).map((n) => n?.headline);
  return {
    completed: !!(comp?.status || event?.status)?.type?.completed,
    won: !!own?.winner,
    opponent: other?.team?.displayName || other?.team?.name || null,
    score: scoreText(own),
    opponentScore: scoreText(other),
    text: [event?.name, event?.shortName, event?.week?.text, ...extraText, ...headlines].filter(Boolean).join(' | '),
    noteHeadline: headlines[0] || '',
    dateMs: event?.date ? new Date(event.date).getTime() : 0,
  };
}

module.exports = { classifyRound, fetchTeamScheduleEvents, parseScheduleGame };
