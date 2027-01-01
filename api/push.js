// Consolidated push endpoint — handles subscribe, unsubscribe, and the
// manual test trigger as ONE Vercel Serverless Function instead of
// three, dispatched by an ?action= query param (req.query.action)
// rather than a URL path segment.
//
// Why one function: the Hobby plan caps a deployment at 12 Serverless
// Functions total. This repo was already at exactly 12 (api/refresh-all.js
// + the 9 api/cron/*.js jobs + two push routes) before a third push file
// pushed it to 13 and broke every deployment.
//
// Why a flat file + query param, not api/push/[action].js: tried that
// first — it builds fine (still just one function) but never actually
// routes in production here. A request to /api/push/test fell through
// to the static SPA catch-all instead of reaching this file, 405'ing as
// a GET/POST against index.html. api/refresh-all.js and every
// api/cron/*.js file are flat, non-nested, bracket-free names and all
// route correctly, so this mirrors that proven pattern instead of
// relying on dynamic-segment routing this project's config doesn't
// seem to support. Callers now hit /api/push?action=subscribe,
// ?action=unsubscribe, ?action=test.
const { createClient } = require('@supabase/supabase-js');
const { SUPABASE_URL } = require('./_lib/supabase');
const { sendPushToAllSubscribers, sendPushToMember, isAllowedPushEndpoint } = require('./_lib/push');
const { runWeeklyDigest } = require('./_lib/weeklyDigest');
const { runGameDay } = require('./_lib/gameDay');
const { runCalendarSync } = require('./_lib/calendarSync');
const { withRunLog, notifyCommissioners } = require('./_lib/cronRuns');

const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;
// Same publishable/anon key storage.js ships to every visitor's browser
// bundle — safe to hold here too, since it's not a secret. Used only to
// build a throwaway client scoped to the CALLER's own JWT (below), so
// is_commissioner() evaluates against who's actually asking, the same
// way it would from a direct browser call.
const SUPABASE_ANON_KEY = 'sb_publishable_9lGdGZ1EEifhWZlPRQa-WA_QVbPD6O6';

async function handleSubscribe(req, res, supabase) {
  const { endpoint, keys, memberId } = req.body || {};
  if (!endpoint || !keys || !keys.p256dh || !keys.auth) {
    return res.status(400).json({ error: 'Invalid subscription payload' });
  }
  if (!isAllowedPushEndpoint(endpoint)) {
    return res.status(400).json({ error: 'Unrecognized push endpoint' });
  }
  // The browser always sends its current claimed identity (or null if
  // unclaimed) on every subscribe call — see subscribeToPush() — so this
  // upsert correctly reflects the live state each time, including
  // clearing a stale member_id if someone ever un-claims. The FK on
  // push_subscriptions.member_id only ever sees ids the claim RPC has
  // already validated against the members table, so no extra check here.
  const { error } = await supabase
    .from('push_subscriptions')
    .upsert(
      {
        endpoint,
        p256dh: keys.p256dh,
        auth: keys.auth,
        user_agent: req.headers['user-agent'] || null,
        member_id: typeof memberId === 'string' && memberId ? memberId : null,
      },
      { onConflict: 'endpoint' }
    );
  if (error) {
    console.error('push/subscribe: upsert failed:', error.message);
    return res.status(500).json({ error: 'Failed to save subscription' });
  }
  return res.status(200).json({ ok: true });
}

async function handleUnsubscribe(req, res, supabase) {
  const { endpoint } = req.body || {};
  if (!endpoint) {
    return res.status(400).json({ error: 'Missing endpoint' });
  }
  const { error } = await supabase.from('push_subscriptions').delete().eq('endpoint', endpoint);
  if (error) {
    console.error('push/unsubscribe: delete failed:', error.message);
    return res.status(500).json({ error: 'Failed to remove subscription' });
  }
  return res.status(200).json({ ok: true });
}

// Pushes whoever is currently on the clock in the live draft — called by
// DraftTool.jsx right after a pick lands (self-service or commissioner-
// override), reusing the exact sendPushToMember() primitive the sports
// cron already uses for score alerts. Deliberately takes NO memberId (or
// anything else) from the request body: unlike subscribe/unsubscribe,
// where the caller only ever affects its OWN endpoint, an open "push
// this memberId" endpoint would let anyone who knows a member id (public
// — it's in the app's own UI) spam that person's phone on demand. Instead
// this reads draft_sessions itself (service role, same client as every
// other action here) and derives the target from the server's own
// current_pick/snake_order — the caller can trigger a check, never choose
// who gets pushed. The updated_at freshness check on top of that caps
// WHEN a call can do anything to "within 15s of a real state change" —
// but on its own that only bounds the window, not how many calls land
// inside it (Codex-caught, real finding: a repeated or concurrent call
// within that window would otherwise send another duplicate push every
// time). last_notified_pick (phase19_draft_pick_rpcs.sql) closes that:
// the UPDATE below only succeeds for the ONE caller that actually flips
// it from its previous value to the current pick number — the same
// optimistic-concurrency idiom submit_draft_pick uses for current_pick
// itself. Every other call (repeated, racing, or just late) updates 0
// rows and skips sending, so a given turn can ever cause one push.
async function handleNotifyTurn(req, res, supabase) {
  const { data: session, error } = await supabase
    .from('draft_sessions')
    .select('snake_order, current_pick, status, updated_at, last_notified_pick')
    .eq('id', 1)
    .maybeSingle();
  if (error || !session || session.status === 'complete') {
    return res.status(200).json({ ok: true, skipped: 'no_live_draft' });
  }
  const updatedMs = new Date(session.updated_at).getTime();
  if (!Number.isFinite(updatedMs) || Date.now() - updatedMs > 15000) {
    return res.status(200).json({ ok: true, skipped: 'stale' });
  }
  const onClock = session.snake_order && session.snake_order[session.current_pick];
  const memberId = onClock && onClock.memberId;
  if (!memberId) {
    return res.status(200).json({ ok: true, skipped: 'no_one_on_clock' });
  }
  if (session.last_notified_pick === session.current_pick) {
    return res.status(200).json({ ok: true, skipped: 'already_notified' });
  }

  let claim = supabase
    .from('draft_sessions')
    .update({ last_notified_pick: session.current_pick })
    .eq('id', 1)
    .eq('current_pick', session.current_pick);
  claim = session.last_notified_pick === null
    ? claim.is('last_notified_pick', null)
    : claim.eq('last_notified_pick', session.last_notified_pick);
  const { data: claimed, error: claimErr } = await claim.select('id');
  if (claimErr) {
    console.error('push/notify-turn: claim failed:', claimErr.message);
    return res.status(200).json({ ok: true, skipped: 'claim_error' });
  }
  if (!claimed || claimed.length === 0) {
    // Someone else's call (or an earlier one of this same caller's own
    // retries) already claimed this turn's notification first.
    return res.status(200).json({ ok: true, skipped: 'already_claimed' });
  }

  const result = await sendPushToMember(supabase, memberId, {
    title: "You're on the clock!",
    body: "It's your turn to pick in the Fantasy Life draft.",
    url: '/?tab=draft',
  });
  return res.status(200).json(result);
}

// Commissioner-only, browser-facing test push — the Settings UI's "send
// a test notification to this member" button (SeasonSettings.jsx's push
// tab). Distinct from ?action=test (above/below): that one is gated by
// CRON_SECRET, a static server-only secret a browser could never hold;
// this one is gated by asking Supabase itself whether the CALLER's own
// session is a commissioner, the same is_commissioner() check every
// other commissioner-only write in this app goes through — just asked
// from a Vercel function instead of directly from the browser, since
// sending a push has to happen server-side (VAPID_PRIVATE_KEY).
async function handleTestMember(req, res, supabase) {
  if (!(await requireCommissioner(req, res))) return undefined;

  const { memberId } = req.body || {};
  if (!memberId || typeof memberId !== 'string') {
    return res.status(400).json({ error: 'Missing memberId' });
  }

  if ((req.body || {}).kind === 'game-day') return handleTestMemberGameDay(req, res, supabase, memberId);

  const result = await sendPushToMember(supabase, memberId, {
    title: 'Test notification',
    body: `Sent from Settings at ${new Date().toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}`,
    url: '/',
  });
  return res.status(200).json(result);
}

// The Push Test tab's "Game-day test": builds today's game-day pushes for
// everyone without sending them (the same reads the 11am run makes), then
// sends this member their own push for real, so the commissioner sees the
// exact lines on the device. Like the real run, it sends nothing on a day
// none of the member's picks play: no "no games" note, no push about a
// schedule that couldn't be read. The reply's gameDay summary says why
// nothing went out, how many members today's run would reach and which
// leagues couldn't be read, for the Settings row only. Not logged in
// cron_runs.
const GAME_DAY_SKIP_TEXT = {
  no_active_season: 'there is no active season',
  offseason: 'the season is between fantasy years',
  no_subscription: 'nobody has push turned on',
};

async function handleTestMemberGameDay(req, res, supabase, memberId) {
  let preview;
  try {
    preview = await runGameDay(supabase, { dryRun: true });
  } catch (err) {
    console.error('game-day test failed:', err.message);
    return res.status(500).json({ error: 'Game-day test failed', detail: err.message });
  }
  const pushes = preview.pushes || [];
  const failedReads = preview.failedReads || [];
  const mine = pushes.find((p) => p.memberId === memberId) || null;
  const summary = {
    hasGames: !!mine,
    title: mine ? mine.title : null,
    body: mine ? mine.body : null,
    members: pushes.length,
    failedReads,
    skipped: preview.skipped || null,
  };
  if (!mine) {
    let reason = GAME_DAY_SKIP_TEXT[preview.skipped];
    if (!reason) {
      reason = failedReads.length
        ? `none of this member's picks play today in the leagues that could be read (couldn't read ${failedReads.join(', ')})`
        : "none of this member's picks play today";
    }
    return res.status(200).json({ sent: 0, failed: 0, gameDay: Object.assign(summary, { reason }) });
  }
  const result = await sendPushToMember(supabase, memberId, { title: mine.title, body: mine.body, url: mine.url });
  return res.status(200).json(Object.assign({}, result, { gameDay: summary }));
}

// True when the caller's own session belongs to a commissioner. Otherwise
// answers the request itself (401/403) and returns false.
async function requireCommissioner(req, res) {
  const authHeader = req.headers['authorization'] || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) {
    res.status(401).json({ error: 'Unauthorized' });
    return false;
  }

  const callerClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    global: { headers: { Authorization: `Bearer ${token}` } },
  });
  const { data: isCommish, error: commishErr } = await callerClient.rpc('is_commissioner');
  if (commishErr || !isCommish) {
    res.status(403).json({ error: 'Commissioner only' });
    return false;
  }
  return true;
}

async function handleTest(req, res, supabase) {
  // title carries the real content, not the app name — Safari/iOS already
  // shows "from Fantasy Life" as its own platform-level second line on
  // every web push notification, so a literal "Fantasy Life" title here
  // would just duplicate it.
  const { memberId } = req.body || {};
  const payload = {
    title: memberId ? `Test notification for ${memberId}` : 'Test notification',
    body: 'If you can see this, push is working.',
  };
  // Optional memberId lets you verify the targeted-push path (phase12)
  // on demand instead of waiting for a real score change to exercise it
  // — same gating as the broadcast test (CRON_SECRET bearer token below),
  // nothing new to secure here.
  const result = memberId
    ? await sendPushToMember(supabase, memberId, payload)
    : await sendPushToAllSubscribers(supabase, payload);
  return res.status(200).json(result);
}

// Monday-morning digest (api/_lib/weeklyDigest.js) — hit by vercel.json's
// "weekly-digest" schedule (a POST path target, so it arrives with the
// same CRON_SECRET bearer every scheduled path gets) and by hand for
// testing. Optional JSON body: { memberId } to target one member,
// { dryRun: true } to see the would-be pushes without sending.
//
// A run where pushes went out but none was delivered is a 500, so the run
// log (see weeklyDigestRoute) counts it as failed. `message` is set because
// the run log's summary keeps message and skipped, not the digests list.
async function handleWeeklyDigest(req, res, supabase) {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const memberId = typeof body.memberId === 'string' && body.memberId ? body.memberId : null;
  const dryRun = body.dryRun === true;
  try {
    const result = await runWeeklyDigest(supabase, { memberId, dryRun });
    if (result.skipped) {
      console.log(`weekly-digest: skipped (${result.skipped})`);
      result.message = `Skipped: ${result.skipped}`;
      return res.status(200).json(result);
    }
    const members = result.digests.length;
    if (dryRun) {
      result.message = `Dry run: built ${members} digest${members === 1 ? '' : 's'}, sent nothing`;
      return res.status(200).json(result);
    }
    result.message = `Sent ${result.sent} push${result.sent === 1 ? '' : 'es'} to ${members} member${members === 1 ? '' : 's'}, ${result.failed} failed`;
    if (result.sent === 0 && result.failed > 0) {
      console.error(`weekly-digest: no push delivered (${result.failed} failed)`);
      return res.status(500).json(Object.assign(result, {
        error: 'Weekly digest: no push was delivered',
        detail: `${result.failed} send${result.failed === 1 ? '' : 's'} failed for ${members} member${members === 1 ? '' : 's'}`,
      }));
    }
    return res.status(200).json(result);
  } catch (err) {
    console.error('weekly-digest failed:', err.message);
    return res.status(500).json({ error: 'Weekly digest failed', detail: err.message });
  }
}

// The scheduled run is logged in cron_runs as job "weekly-digest", like the
// api/cron/* jobs (Settings → Health, the failure and staleness alerts). A
// manual test (memberId or dryRun) isn't logged, so a one-member or
// dry-run call can't stand in for Monday's real send.
function weeklyDigestRoute(req, res, supabase) {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const isTest = body.dryRun === true || (typeof body.memberId === 'string' && !!body.memberId);
  if (isTest) return handleWeeklyDigest(req, res, supabase);
  return withRunLog('weekly-digest', (rq, rs) => handleWeeklyDigest(rq, rs, supabase))(req, res);
}

// Daily game-day push (api/_lib/gameDay.js): one push per claimed member
// on a day when any of their picks plays. Hit by vercel.json's "game-day"
// schedule and by hand for testing, with the same optional JSON body as the
// digest: { memberId } to target one member, { dryRun: true } to see the
// would-be pushes without sending.
//
// A 500 when every schedule read failed (an outage, not a quiet day) or
// when pushes were attempted and none was delivered, so the run log counts
// it as failed. A league whose read failed is named in `message`.
async function handleGameDay(req, res, supabase) {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const memberId = typeof body.memberId === 'string' && body.memberId ? body.memberId : null;
  const dryRun = body.dryRun === true;
  try {
    const result = await runGameDay(supabase, { memberId, dryRun });
    const failedNote = result.failedReads && result.failedReads.length
      ? `; couldn't read ${result.failedReads.join(', ')}` : '';
    if (result.skipped) {
      console.log(`game-day: skipped (${result.skipped})`);
      result.message = `Skipped: ${result.skipped}${failedNote}`;
      return res.status(200).json(result);
    }
    const members = result.pushes.length;
    if (dryRun) {
      result.message = `Dry run: built ${members} push${members === 1 ? '' : 'es'}, sent nothing${failedNote}`;
      return res.status(200).json(result);
    }
    result.message = `Sent ${result.sent} push${result.sent === 1 ? '' : 'es'} to ${members} member${members === 1 ? '' : 's'}, ${result.failed} failed${failedNote}`;
    if (result.sent === 0 && result.failed > 0) {
      console.error(`game-day: no push delivered (${result.failed} failed)`);
      return res.status(500).json(Object.assign(result, {
        error: 'Game-day push: no push was delivered',
        detail: `${result.failed} send${result.failed === 1 ? '' : 's'} failed for ${members} member${members === 1 ? '' : 's'}`,
      }));
    }
    return res.status(200).json(result);
  } catch (err) {
    console.error('game-day failed:', err.message);
    return res.status(500).json({ error: 'Game-day push failed', detail: err.message });
  }
}

// Logged in cron_runs as job "game-day", like the weekly digest. A test call
// (memberId or dryRun) isn't logged.
function gameDayRoute(req, res, supabase) {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const isTest = body.dryRun === true || (typeof body.memberId === 'string' && !!body.memberId);
  if (isTest) return handleGameDay(req, res, supabase);
  return withRunLog('game-day', (rq, rs) => handleGameDay(rq, rs, supabase))(req, res);
}

// Fills in the Calendar (api/_lib/calendarSync.js). Two callers: vercel.json's
// daily "calendar-sync" schedule (CRON_SECRET, logged in cron_runs), and the
// commissioner's browser right after a draft is finalized (their own session),
// so a new season's calendar doesn't wait for the next daily run.
async function handleCalendarSync(req, res, supabase) {
  try {
    const result = await runCalendarSync(supabase);
    if (result.skipped) {
      console.log(`calendar-sync: skipped (${result.skipped})`);
      return res.status(200).json(Object.assign(result, { message: `Skipped: ${result.skipped}` }));
    }
    result.message = `Added ${result.events_added} events; films: ${result.films_added} added, ${result.films_updated} updated, ${result.films_removed} removed; dates set: ${result.dates_set}`
      + (result.espn_failed.length > 0 ? `; ESPN read failed: ${result.espn_failed.join(', ')}` : '')
      + result.held.map((h) => `; held ${h.title} (${h.from} to ${h.to})`).join('');
    // A held date stays held until someone fixes it, so remind weekly, not daily.
    if (result.held.length > 0 && new Date().getUTCDay() === 1) {
      const h = result.held[0];
      await notifyCommissioners(supabase, { title: 'Calendar date needs a look', body: `${h.title}: source now says ${h.to}, calendar says ${h.from}.`, url: '/?tab=calendar' });
    }
    return res.status(200).json(result);
  } catch (err) {
    console.error('calendar-sync failed:', err.message);
    return res.status(500).json({ error: 'Calendar sync failed', detail: err.message });
  }
}

// Commissioner-only: per member, whether their email is on the member list,
// how they claimed their name (only 'auto' can pick for themselves, see
// phase19) and how many devices get turn alerts. Never returns an email.
async function handleDraftReadiness(req, res, supabase) {
  if (!(await requireCommissioner(req, res))) return undefined;
  const [map, profiles, subs] = await Promise.all([
    supabase.from('email_member_map').select('member_id, email'),
    supabase.from('profiles').select('member_id, claim_method, email').not('member_id', 'is', null),
    supabase.from('push_subscriptions').select('member_id').not('member_id', 'is', null),
  ]);
  const failed = map.error || profiles.error || subs.error;
  if (failed) {
    console.error('draft-readiness failed:', failed.message);
    return res.status(500).json({ error: 'Could not read member accounts' });
  }
  const members = {};
  const entry = (id) => (members[id] = members[id] || { onEmailList: false, claim: null, emailMatches: false, devices: 0 });
  map.data.forEach((r) => { entry(r.member_id).onEmailList = true; });
  const listed = new Set(map.data.map((r) => `${r.member_id}|${String(r.email).toLowerCase()}`));
  profiles.data.forEach((r) => {
    const e = entry(r.member_id);
    e.claim = r.claim_method || 'unchecked'; // claimed before claim_method existed
    e.emailMatches = listed.has(`${r.member_id}|${String(r.email).toLowerCase()}`);
  });
  subs.data.forEach((r) => { entry(r.member_id).devices += 1; });
  return res.status(200).json({ members });
}

async function calendarSyncRoute(req, res, supabase) {
  const cronSecret = process.env.CRON_SECRET;
  if (cronSecret && req.headers['authorization'] === `Bearer ${cronSecret}`) {
    return withRunLog('calendar-sync', (rq, rs) => handleCalendarSync(rq, rs, supabase))(req, res);
  }
  if (!(await requireCommissioner(req, res))) return undefined;
  return handleCalendarSync(req, res, supabase);
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed, use POST' });
  }

  const { action } = req.query;

  // Checked before the shared SUPABASE_SERVICE_KEY check (not after) so
  // an unauthenticated caller to a privileged CRON_SECRET action always sees
  // a plain 401, never a 500 that leaks env config state.
  if (action === 'test' || action === 'weekly-digest' || action === 'game-day') {
    const authHeader = req.headers['authorization'];
    const cronSecret = process.env.CRON_SECRET;
    if (!cronSecret || authHeader !== `Bearer ${cronSecret}`) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
  }

  if (!SUPABASE_SERVICE_KEY) {
    return res.status(500).json({ error: 'Missing SUPABASE_SERVICE_KEY env var' });
  }

  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);

  switch (action) {
    case 'subscribe': return handleSubscribe(req, res, supabase);
    case 'unsubscribe': return handleUnsubscribe(req, res, supabase);
    case 'notify-turn': return handleNotifyTurn(req, res, supabase);
    case 'test-member': return handleTestMember(req, res, supabase);
    case 'test': return handleTest(req, res, supabase);
    case 'weekly-digest': return weeklyDigestRoute(req, res, supabase);
    case 'game-day': return gameDayRoute(req, res, supabase);
    case 'draft-readiness': return handleDraftReadiness(req, res, supabase);
    case 'calendar-sync': return calendarSyncRoute(req, res, supabase);
    default: return res.status(404).json({ error: 'Unknown push action' });
  }
};
