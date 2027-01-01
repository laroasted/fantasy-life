import { useState, useEffect, useCallback, useRef, useMemo, lazy, Suspense, Component } from "react";
import {
  Trophy,
  BarChart3,
  TrendingUp,
  Calendar as CalendarIcon,
  ClipboardList,
  Target,
  AlertTriangle,
} from "lucide-react";
import { isAuthRetryableFetchError } from "@supabase/supabase-js";
import { theme } from "./constants/theme";
import { build2025 } from "./data";
import { withTimeout } from "./utils/helpers";
import { useViewport } from "./utils/useViewport";
import { isDateTbd } from "./utils/seasonDates";
import {
  supabase,
  supabasePublic,
  storageSet,
  STORAGE_KEYS,
  fetchSeasonFromSupabase,
  fetchProjectionsFromSupabase,
  cacheActiveSeason,
  readCachedActiveSeason,
  readPreloadedSeason,
  fetchBiggestScoreMovers,
  saveLocksToSupabase,
  savePaywallsToSupabase,
  unlockPaywallRpc,
  signInWithGoogle,
  signOutCommissioner,
  getCommissionerRole,
  getConfiguredCommissionerEmails,
  claimMemberIdentityRpc,
  autoClaimMemberIdentityRpc,
  fetchClaimedMemberIds,
  SUPABASE_SESSION_STORAGE_KEY,
} from "./utils/storage";
import { diffSeasonEdits, persistSeasonEdits } from "./utils/seasonEdits";
import {
  mergeArchivedYears,
  buildAvailableSeasons,
  resolveViewingSeason,
  archivedYearToFetch,
} from "./utils/archivedSeasons";
import { DRAFT_MEMBERS } from "./constants/members";
import Scoreboard from "./components/Scoreboard";
import AppShell from "./components/AppShell";
import { Skeleton } from "./components/Badges";
import StatusCard from "./components/StatusCard";

// Scoreboard (above) is the default tab and the one every link/share
// lands on, so it stays an eager import — everything below only costs a
// visitor anything the moment they actually click that tab. These six
// cover every non-Scoreboard destination in App.jsx's TABS array plus
// Settings/Privacy, which aren't in TABS but are still reachable.
const loadLiveDraftBar = () => import("./components/LiveDraftBar");
const loadDraftTool = () => import("./components/DraftTool");
const loadSeasonSettings = () => import("./components/SeasonSettings");
const loadCalendar = () => import("./components/Calendar");
const loadDraftRecap = () => import("./components/DraftRecap");
const loadTrends = () => import("./components/Trends");
const LiveDraftBar = lazy(loadLiveDraftBar);
const DraftTool = lazy(loadDraftTool);
const SeasonSettings = lazy(loadSeasonSettings);
const Calendar = lazy(loadCalendar);
const DraftRecap = lazy(loadDraftRecap);
const Trends = lazy(loadTrends);
const PrivacyPolicy = lazy(() => import("./components/PrivacyPolicy"));

// Warm the main tabs' chunks once the browser is idle after first load,
// so tapping one of them later doesn't sit on TabFallback while its code
// downloads. Initial load still only pays for Scoreboard; this just moves
// the rest off the critical path instead of onto the first tap.
function prefetchTabChunks() {
  const run = () => {
    [loadTrends, loadCalendar, loadDraftRecap, loadDraftTool, loadSeasonSettings]
      .forEach((load) => load().catch(() => {}));
  };
  if (typeof window.requestIdleCallback === "function") window.requestIdleCallback(run, { timeout: 4000 });
  else setTimeout(run, 2000);
}
import {
  track,
  EVENTS,
  identifyPerson,
  markCommissionerLogin,
  resetIdentity,
  setDeviceTypeSuperProperty,
  setSeasonSuperProperties,
} from "./utils/analytics";
import {
  isPushSupported,
  getExistingPushSubscription,
  subscribeToPush,
  unsubscribeFromPush,
} from "./utils/push";

const TABS = [
  { id: "scoreboard", label: "Scoreboard", Icon: BarChart3 },
  { id: "trends",     label: "Trends",     Icon: TrendingUp },
  { id: "calendar",   label: "Calendar",   Icon: CalendarIcon },
  { id: "recap",      label: "Recap",      Icon: ClipboardList },
  { id: "draft",      label: "Draft",      Icon: Target },
];
// Settings lives behind the header gear icon, not the tab bar — it's the
// only fully sign-in-gated surface, unlike Draft which works (just doesn't
// save) without a commissioner session. "settings" stays a valid activeTab
// and a valid ?tab= value even though it's no longer in TABS.
const TAB_IDS = TABS.map(function (t) { return t.id; }).concat(["privacy", "settings"]);

// Lets a link like "?tab=draft" land directly on that tab instead of
// always opening to Scoreboard, so a tab is actually shareable.
// Suspense fallback while a lazy-loaded tab's chunk downloads — distinct
// from (and much shorter-lived than) that tab's own internal data-loading
// skeleton, which only shows once the component itself has mounted.
function TabFallback() {
  return (
    <div style={{ maxWidth: 760, margin: "0 auto", display: "flex", flexDirection: "column", gap: 10 }}>
      <Skeleton height={16} width="35%" />
      <Skeleton height={70} radius={12} />
      <Skeleton height={70} radius={12} />
    </div>
  );
}

// Catches a lazy tab chunk failing to load (transient network/CDN blip, or
// a stale client holding a chunk hash a new deploy no longer serves).
// Suspense alone only covers the *pending* state — a rejected dynamic
// import throws, and without a boundary that escapes all the way past
// this component, taking the eagerly-mounted Scoreboard/header down with
// it instead of just the one optional tab. Resets automatically on the
// next tab switch because it lives inside the activeTab-keyed div below,
// which remounts it.
class TabErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { failed: false };
  }
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(error) {
    console.error("Tab failed to load:", error);
  }
  render() {
    if (this.state.failed && this.props.silent) return null;
    if (this.state.failed) {
      return (
        <StatusCard icon={AlertTriangle} iconColor={theme.red} title="This tab couldn't load — probably a network blip."
          action={{ label: "Reload", onClick: () => window.location.reload() }} />
      );
    }
    return this.props.children;
  }
}

function tabFromUrl() {
  var params = new URLSearchParams(window.location.search);
  var fromUrl = params.get("tab");
  return TAB_IDS.includes(fromUrl) ? fromUrl : "scoreboard";
}

// "Sun" for an event landing this week, "Nov 15" for anything further out —
// same <=6-day "this week" window Calendar.jsx uses for its "now" status.
// Time only for today; older scores (a cached or deploy-time copy) get the date.
function updatedLabel(d) {
  const time = d.toLocaleTimeString();
  if (d.toDateString() === new Date().toDateString()) return time;
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric" }) + ", " + time;
}

function fmtEventWhen(dateStr) {
  var parts = dateStr.split("-").map(Number);
  var date = new Date(parts[0], parts[1] - 1, parts[2]);
  var now = new Date();
  now.setHours(0, 0, 0, 0);
  var diffDays = Math.round((date - now) / 86400000);
  return diffDays <= 6
    ? date.toLocaleDateString("en-US", { weekday: "short" })
    : date.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

// ── Optimistic auth hydration ──
//
// supabase-js's own getSession() is lock-gated (see GoTrueClient
// _acquireLock, and storage.js's SUPABASE_SESSION_STORAGE_KEY comment) —
// reported live as a 10+ second wait after a refresh before the account
// menu shows anyone as signed in at all, even though the session is
// sitting right there in localStorage the whole time. Nothing about
// *reading* that key needs the lock: the lock exists to serialize writes
// and refreshes, not to protect a plain read of what's already stored.
//
// So on mount, before any of that async machinery even starts, read the
// persisted session directly and — if it looks unexpired — use it to paint
// the signed-in UI immediately. This is optimistic, not authoritative: the
// real loadAuth()/onAuthStateChange flow below still runs exactly as
// before and overwrites these values (session, role, memberId) with the
// confirmed ones once it resolves, correcting anything this guessed wrong.
// Worst case on a stale/invalid stored token is a few seconds of showing
// the wrong person before that correction lands — a strict improvement
// over several seconds of showing no one.
//
// commissionerRole/memberId aren't in that localStorage blob at all (they
// come from our own `profiles` lookup, which — being an authenticated
// query — is itself lock-gated and can't be shortcut the same way), so
// those are optimistically restored from a small cache this file writes
// itself, in writeCachedIdentity() below, every time the real flow
// resolves them. Both reads are skipped (and the identity cache stays
// unused) whenever there's no plausible session — a genuinely signed-out
// visitor gets an instant, confident "not signed in" render instead of
// waiting it out just to be told what localStorage already shows.
const CACHED_IDENTITY_KEY = "fl-cached-identity";

function readOptimisticSession() {
  try {
    var raw = window.localStorage.getItem(SUPABASE_SESSION_STORAGE_KEY);
    if (!raw) return null;
    var parsed = JSON.parse(raw);
    if (!parsed || !parsed.access_token || !parsed.user) return null;
    if (parsed.expires_at && parsed.expires_at * 1000 < Date.now()) return null;
    return parsed;
  } catch (e) {
    return null;
  }
}

// Same storage read as readOptimisticSession(), minus the expiry check —
// used only to decide whether the CACHED role/memberId (below) is worth
// painting optimistically, never to stand in for the session object
// itself. Reported live: on a cold mobile open hours later, the access
// token is *always* expired by then (~1hr lifetime), so
// readOptimisticSession() reads null and this file's own identity cache
// — "larosa", sitting right there in CACHED_IDENTITY_KEY the whole
// time — went unused, painting the "choose who you are" fallback picker
// instead for however long getCommissionerRole() took to actually
// confirm it (worst case 20-30s across loadAuth's own retry, longer on
// a still-reconnecting network) before correcting back to the right
// name. Device identity doesn't expire the way an access token does —
// an expired token just means the real check below has to refresh it,
// which it already does, and already corrects this cache if it turns
// out wrong — so there's no reason to withhold the cached name while
// that happens.
function hasStoredSession() {
  try {
    var raw = window.localStorage.getItem(SUPABASE_SESSION_STORAGE_KEY);
    if (!raw) return false;
    var parsed = JSON.parse(raw);
    return !!(parsed && parsed.access_token && parsed.user);
  } catch (e) {
    return false;
  }
}

function readCachedIdentity() {
  try {
    var raw = window.localStorage.getItem(CACHED_IDENTITY_KEY);
    if (!raw) return { role: null, memberId: null };
    var parsed = JSON.parse(raw);
    return { role: (parsed && parsed.role) || null, memberId: (parsed && parsed.memberId) || null };
  } catch (e) {
    return { role: null, memberId: null };
  }
}

function writeCachedIdentity(role, memberId) {
  try {
    if (!role && !memberId) { window.localStorage.removeItem(CACHED_IDENTITY_KEY); return; }
    window.localStorage.setItem(CACHED_IDENTITY_KEY, JSON.stringify({ role: role, memberId: memberId }));
  } catch (e) {}
}

function clearCachedIdentity() {
  try { window.localStorage.removeItem(CACHED_IDENTITY_KEY); } catch (e) {}
}

export default function App() {
  const [activeTab, setActiveTab] = useState(tabFromUrl);
  // Instant paint from whatever this device last saw, same reasoning as
  // "Optimistic auth hydration" below: the real loadSeason() fetch in the
  // mount effect further down still always runs and overwrites every one
  // of these the moment it resolves (dataSource flips "local" →
  // "supabase", lastUpdated to "just now") — this is purely a perceived-
  // speed head start on a repeat visit, never a substitute for the real
  // fetch. A first-ever visit on this device has nothing to seed from
  // and falls straight through to the loading spinner exactly as before.
  const [activeSeason, setActiveSeason] = useState(() => {
    const cached = readCachedActiveSeason();
    if (cached) return cached.season;
    // No per-device cache (true of every first-ever visit, including any
    // crawler's) — fall back to the build-time snapshot (see
    // scripts/build-preload-snapshot.js) instead of the bare loading
    // spinner, so first paint still has real content.
    const preloaded = readPreloadedSeason();
    return preloaded ? preloaded.season : null;
  });
  // Mirrors activeSeason, but updated manually and synchronously by
  // handleSettingsSave itself (below) the instant it computes a new
  // season — never by relying on React to have actually committed a
  // render yet. handleSettingsSave reads THIS, not `activeSeason`
  // directly, as the base for the next save. This is what makes two
  // settings saves fired back-to-back actually safe: an earlier version
  // read setActiveSeason's own functional-updater argument for this
  // instead, assuming React invokes it synchronously — true only via
  // React's "eager state" bailout, which specifically does NOT apply
  // when another update on the same state is already queued, i.e.
  // exactly the back-to-back-saves case this exists to handle (caught
  // independently by this repo's own Claude Code review bot and Codex
  // — both named the same mechanism). The effect below keeps this in
  // sync for every OTHER way activeSeason can change (loadSeason, a
  // realtime refresh) — not needed for the settings-save race itself,
  // just so this ref never goes stale relative to reality in general.
  const activeSeasonRef = useRef(activeSeason);
  useEffect(() => { activeSeasonRef.current = activeSeason; }, [activeSeason]);
  // Archived seasons load on demand: on mount only the list of archived
  // YEARS is fetched (one tiny query). A full archived season (season row,
  // members, picks, seven detail tables) is fetched only when Scoreboard or
  // Trends actually shows that year, then cached here for the rest of the
  // page load: { [year]: { status: "loading" | "ready" | "error", season } }.
  // See src/utils/archivedSeasons.js.
  const [archivedYears, setArchivedYears] = useState([]);
  const [archivedSeasonCache, setArchivedSeasonCache] = useState({});
  // Guards against firing the same year's fetch twice before the
  // "loading" cache entry lands (StrictMode's double effect run in dev).
  const archivedInFlightRef = useRef(new Set());
  // Separate from `loaded` on purpose: `loaded` now flips as soon as the
  // active season alone is in hand (it no longer waits on archived
  // seasons — see the mount effect below), including instantly from
  // cache before any fetch has even started. The year-validation effect
  // further down still needs a signal that specifically means "archived
  // years have actually resolved," or it misjudges a legitimate
  // archived-year deep link as invalid before archivedYears has had a
  // chance to arrive and resets it to the active season.
  const [archivedLoaded, setArchivedLoaded] = useState(false);
  const [loaded, setLoaded] = useState(() => !!(readCachedActiveSeason() || readPreloadedSeason()));
  // Whether the very first loadSeason() call for this page load (the one
  // in the mount effect below) has resolved yet — true from mount,
  // flipped false once, success or failure, and never touched again by a
  // later manual refresh or realtime-triggered reload (those already have
  // their own `refreshing` spinner on the Refresh button). This is the
  // one genuine window where "more data is coming" is actually true: a
  // cache-seeded first render already has something to show, but the
  // real fetch behind it hasn't landed yet. See the status line render
  // below and its own comment for how this gets used.
  const [initialSyncPending, setInitialSyncPending] = useState(true);
  // Time-gated on purpose: most visits resolve this within a fraction of
  // a second, faster than a human reacts to anything — escalating the
  // status line's styling immediately would just be noise for the common
  // case. Only past this threshold does "still syncing" actually mean
  // something worth a louder signal.
  const [syncDelayPassed, setSyncDelayPassed] = useState(false);
  // Mirrors syncDelayPassed for the mount effect below to read — that
  // effect's own callback closes over this render's values once, at
  // mount, so the state variable itself would always read as its
  // initial `false` there regardless of how much real time has actually
  // passed by the time the fetch resolves. A ref sidesteps that; the
  // state above is still what drives the actual re-render.
  const syncDelayPassedRef = useRef(false);
  useEffect(() => {
    const id = setTimeout(() => {
      syncDelayPassedRef.current = true;
      setSyncDelayPassed(true);
    }, 1300);
    return () => clearTimeout(id);
  }, []);
  const [refreshing, setRefreshing] = useState(false);
  const [lastUpdated, setLastUpdated] = useState(() => {
    const cached = readCachedActiveSeason();
    if (cached) return cached.cachedAt ? new Date(cached.cachedAt) : null;
    const preloaded = readPreloadedSeason();
    return preloaded && preloaded.generatedAt ? new Date(preloaded.generatedAt) : null;
  });
  const [dataSource, setDataSource] = useState(() => {
    if (readCachedActiveSeason()) return "local";
    if (readPreloadedSeason()) return "prebuilt";
    return "loading";
  });
  // Shared with Scoreboard.jsx via useViewport() so the header widens in
  // lockstep with Scoreboard's sidebar instead of the two hand-copying the
  // same breakpoint numbers (see useViewport.js).
  const { isMobile } = useViewport();
  // See the "Optimistic auth hydration" comment above: these three start
  // from whatever's already in localStorage instead of null/false, so the
  // account menu has something to show on the very first render rather
  // than waiting out loadAuth()'s lock-gated session check. authReady
  // itself can start true unconditionally — "no session in localStorage"
  // is just as confident and instant an answer as "session found".
  // authConfirmed tracks the separate, still-async question of whether the
  // REAL check (below) has corrected/confirmed these yet; anything that
  // must not act on a guess (Mixpanel identity, login bookkeeping) gates
  // on that instead.
  const [authReady, setAuthReady] = useState(true);
  const [authConfirmed, setAuthConfirmed] = useState(false);
  const [commissionerSession, setCommissionerSession] = useState(readOptimisticSession);
  const [commissionerRole, setCommissionerRole] = useState(
    () => (hasStoredSession() ? readCachedIdentity().role : null)
  );
  const [authError, setAuthError] = useState("");
  const [authLoading, setAuthLoading] = useState(false);
  const [memberId, setMemberId] = useState(
    () => (hasStoredSession() ? readCachedIdentity().memberId : null)
  );
  const [showAccountMenu, setShowAccountMenu] = useState(false);
  const [claimedMemberIds, setClaimedMemberIds] = useState([]);
  const [claimingId, setClaimingId] = useState(null);
  const [claimError, setClaimError] = useState("");
  const [biggestRiser, setBiggestRiser] = useState(null);
  const [biggestFaller, setBiggestFaller] = useState(null);
  const [nextEvent, setNextEvent] = useState(null);
  const [pushSupported, setPushSupported] = useState(false);
  const [pushEnabled, setPushEnabled] = useState(false);
  const [pushToggling, setPushToggling] = useState(false);

  useEffect(() => {
    if (!isPushSupported()) return;
    setPushSupported(true);
    getExistingPushSubscription().then((sub) => setPushEnabled(!!sub));
  }, []);

  const handlePushToggle = useCallback(async () => {
    // No optimistic flip here, unlike Settings' save actions — this one
    // genuinely can't be: the browser's own permission prompt is part of
    // the await (the user might sit on it for seconds, or dismiss it),
    // and the outcome isn't knowable until subscribeToPush/unsubscribeFromPush
    // actually resolves. pushToggling exists so the bell can show that,
    // rather than sitting inert through a real wait.
    setPushToggling(true);
    try {
      if (pushEnabled) {
        await unsubscribeFromPush();
        setPushEnabled(false);
        track(EVENTS.PUSH_NOTIFICATIONS_TOGGLED, { is_enabled: false });
      } else {
        const result = await subscribeToPush(memberId);
        setPushEnabled(result.ok);
        track(EVENTS.PUSH_NOTIFICATIONS_TOGGLED, {
          is_enabled: result.ok,
          ...(!result.ok && { reason: result.reason }),
        });
      }
    } finally {
      setPushToggling(false);
    }
  }, [pushEnabled, memberId]);

  const configuredCommissioners = getConfiguredCommissionerEmails();
  const isCommissioner = commissionerRole === "commissioner" || commissionerRole === "admin";
  const accountDisplayName = memberId
    ? (DRAFT_MEMBERS.find((m) => m.id === memberId)?.name || memberId)
    : null;
  const unclaimedMembers = useMemo(
    () => DRAFT_MEMBERS.filter((m) => !claimedMemberIds.includes(m.id)),
    [claimedMemberIds]
  );

  useEffect(() => { setDeviceTypeSuperProperty(isMobile); }, [isMobile]);
  useEffect(() => { prefetchTabChunks(); }, []);

  // Lazily fetch who's already claimed, only when the picker is actually
  // open and there's still a name to pick — no need to hold this in state
  // for visitors who never open the menu.
  useEffect(() => {
    if (!showAccountMenu || memberId || !commissionerSession) return;
    fetchClaimedMemberIds().then(setClaimedMemberIds).catch(() => setClaimedMemberIds([]));
  }, [showAccountMenu, memberId, commissionerSession]);

  const handleClaimMember = useCallback(async (id) => {
    setClaimingId(id);
    setClaimError("");
    const ok = await claimMemberIdentityRpc(id);
    if (ok) {
      setMemberId(id);
      writeCachedIdentity(commissionerRole, id);
      track(EVENTS.MEMBER_CLAIMED, { member_id: id, method: "manual" });
      setShowAccountMenu(false);
      // If push was already enabled from before this device had a claimed
      // identity, re-subscribe so the stored subscription picks up the
      // member_id — otherwise it stays null until they happen to retoggle
      // the bell, and this device quietly misses targeted pushes.
      // subscribeToPush() already fails silently on its own; nothing here
      // needs to react to the result.
      if (pushEnabled) subscribeToPush(id);
    } else {
      setClaimError("That name may already be claimed — try again or ask the commissioner.");
    }
    setClaimingId(null);
  }, [pushEnabled, commissionerRole]);

  // Keep the URL in sync with the active tab so a tab is a link someone can
  // actually send to the group chat, not just an in-session click target.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (activeTab === "scoreboard") params.delete("tab");
    else params.set("tab", activeTab);
    const search = params.toString();
    const newUrl = window.location.pathname + (search ? "?" + search : "") + window.location.hash;
    window.history.replaceState(null, "", newUrl);
  }, [activeTab]);

  useEffect(() => {
    let isMounted = true;

    // Resolves supabase.auth.getSession(), tolerating its two non-corrupt
    // failure modes — an outright timeout, and a retryable fetch error
    // thrown mid-refresh (isAuthRetryableFetchError, exported by the SDK
    // itself and what its own internal refresh logic uses to decide the
    // exact same question) — with one retry each, same reasoning either
    // way: a single slow/flaky attempt right as a phone wakes from being
    // backgrounded overnight must not be the only chance this gets, or
    // the account menu reads as signed-out until the person closes and
    // reopens the app. Shared by loadAuth() below AND the
    // onAuthStateChange listener's own INITIAL_SESSION firing further
    // down, which hits this exact same race independently through the
    // SDK's own _emitInitialSession (confirmed against its source —
    // flagged in PR review) and used to trust its ambiguous null outright.
    // Returns `{ resolved: true, session }` once a session value is
    // actually confirmed (including a confirmed "no session"), or
    // `{ resolved: false }` when both attempts were inconclusive — the
    // caller should leave whatever it already has untouched rather than
    // guess. Throws only on a genuinely non-retryable error (the server
    // actually rejecting the stored token), for the caller's own
    // sign-out handling.
    async function resolveSession() {
      let sessionResult = await withTimeout(supabase.auth.getSession(), 10000, null);
      if (!sessionResult) {
        console.warn("resolveSession: getSession timed out — retrying once");
        sessionResult = await withTimeout(supabase.auth.getSession(), 10000, null);
      }
      if (!sessionResult) {
        console.warn("resolveSession: getSession timed out twice — leaving stored session untouched");
        return { resolved: false };
      }
      if (sessionResult.error && isAuthRetryableFetchError(sessionResult.error)) {
        console.warn("resolveSession: getSession hit a retryable fetch error — retrying once", sessionResult.error);
        sessionResult = await withTimeout(supabase.auth.getSession(), 10000, null);
        if (!sessionResult) {
          console.warn("resolveSession: getSession timed out on retry — leaving stored session untouched");
          return { resolved: false };
        }
        if (sessionResult.error && isAuthRetryableFetchError(sessionResult.error)) {
          console.warn("resolveSession: getSession still hitting a retryable fetch error — leaving stored session untouched", sessionResult.error);
          return { resolved: false };
        }
      }
      if (sessionResult.error) throw new Error(sessionResult.error.message || "getSession failed");
      return { resolved: true, session: sessionResult.data?.session || null };
    }

    async function loadAuth() {
      // Role and member_id are deliberately NOT fetched here — that used
      // to happen in both this function AND the onAuthStateChange
      // listener's first firing, which fixed a real double-query
      // performance bug but introduced a worse one: when this function's
      // own fetch timed out, NOTHING ever retried role/memberId for that
      // load, leaving someone correctly shown as signed in (commissionerSession
      // set below) but with memberId stuck null — "logged in but the
      // highlight never shows" until a manual sign-out/in forced a fresh
      // attempt. Now there is exactly one place that ever fetches
      // role/memberId — the listener below, on every firing including its
      // reliable first one — so that fetch is never a single unretried
      // attempt with no fallback.
      let session;
      try {
        const result = await resolveSession();
        if (!result.resolved) {
          // Inconclusive, not corrupted — leave stored session/role state
          // untouched, but still mark the initial check as done. This
          // used to skip setAuthReady here, relying entirely on the
          // onAuthStateChange listener below to set it once it fired —
          // reliable in every Chromium test this session ran, but NOT in
          // real-world Safari: confirmed live, a signed-in person's entire
          // account menu (sign-in button included) rendered as nothing at
          // all, because authReady never became true. withTimeout is a
          // plain setTimeout race, not dependent on anything Safari-specific
          // (unlike gotrue-js's own Web Locks usage elsewhere), so this is a
          // safe, guaranteed-to-fire path regardless of what the listener
          // does or how long it takes.
          if (isMounted) setAuthReady(true);
          return;
        }
        session = result.session;
      } catch (e) {
        console.error("loadAuth failed, clearing local session:", e);
        try { await supabase.auth.signOut({ scope: "local" }); } catch (e2) {}
        clearCachedIdentity();
        if (isMounted) {
          setCommissionerSession(null);
          setCommissionerRole(null);
          setMemberId(null);
          setAuthReady(true);
          setAuthConfirmed(true);
        }
        return;
      }

      if (!isMounted) return;
      setCommissionerSession(session);
      // Always set, not just for the anonymous case — authReady means "we
      // finished checking for a session," not "role/memberId also
      // resolved." The listener below still independently resolves those
      // whenever it fires, filling them in moments later if it's slower
      // than this — but the UI (the whole account menu, sign-in button
      // included) must never hang waiting on that just to render at all.
      setAuthReady(true);
    }

    loadAuth();

    // loadAuth() and the listener below only ever get mount-time
    // attempts — at most two rapid-fire tries each, via resolveSession()'s
    // own retry. If a phone's network takes longer than that to
    // re-establish after waking from being backgrounded for a while (a
    // real possibility: cellular reconnect, DNS, and TLS handshake all
    // take actual time on a cold wake), both exhaust as "inconclusive"
    // and nothing else was ever scheduled to try again —
    // commissionerSession just stays at whatever the optimistic
    // hydration above gave at mount, which is already null once the
    // access token's expired (true after more than ~1hr). That's the
    // exact "signed in on mobile, but shows signed-out until I close and
    // reopen the app" report: closing/reopening is just a fresh mount
    // with a fresh pair of attempts, by which point the network has
    // caught up — nothing about the stored session was ever actually
    // wrong. Re-running loadAuth() whenever the tab regains visibility or
    // the browser reports it's back online gives it that same fresh
    // chance without requiring a manual restart.
    //
    // Deliberately unconditional, not gated on whether a session is
    // already set — a tab that stays alive through the whole background
    // stretch (no remount at all, notably outside iOS Safari's more
    // aggressive backgrounded-tab eviction) can still be holding a
    // session object from before it went stale, and a retry gated on
    // "currently null" would never run for it (flagged in PR review).
    // Unconditional is still cheap: getSession() never touches the
    // network at all when the session it already has isn't actually
    // expired (see __loadSession() in the SDK), so this is a no-op far
    // more often than it's a real refresh attempt.
    function recheckSession() {
      loadAuth();
    }
    function handleVisibilityChange() {
      if (document.visibilityState === "visible") recheckSession();
    }
    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("online", recheckSession);

    // Fires once immediately on subscription, reliably, with whatever
    // session already exists — this is now the ONLY place that fetches
    // role/member_id, on every firing including this first one. (It used
    // to be skipped here to avoid double-querying profiles alongside
    // loadAuth's own now-removed role fetch — see that function's comment
    // for the gap that shortcut left.)
    //
    // The SDK holds its session lock until this callback returns, and every
    // query on the signed-in client needs that lock. So the callback must
    // not wait for one: when it did, the two waited on each other until the
    // timeouts below gave up, 20 seconds later, and anything else needing
    // the account (a draft pick) hung too. Queue the work instead. One at a
    // time, so events still apply in order.
    let authEvents = Promise.resolve();
    const { data: listener } = supabase.auth.onAuthStateChange((event, eventSession) => {
      authEvents = authEvents
        .then(() => handleAuthEvent(event, eventSession))
        .catch((e) => console.error("Auth event failed:", e));
    });

    async function handleAuthEvent(_event, session) {
      if (!isMounted) return;

      if (!session && _event === "INITIAL_SESSION") {
        // This specific firing — the SDK's own first-firing session check
        // — goes through the exact same getSession()-style refresh-on-
        // expiry path as loadAuth() above, independently: on a retryable
        // network error partway through that refresh, the SDK's internal
        // _emitInitialSession throws and calls back here with session set
        // to null even though nothing about the stored session is
        // actually wrong (confirmed against the SDK's own source —
        // flagged in PR review). Unlike a real SIGNED_OUT/USER_DELETED
        // event, INITIAL_SESSION's null is ambiguous, so re-resolve it
        // with the same retry-tolerant helper loadAuth() uses instead of
        // trusting it outright — only a genuinely confirmed absence (or a
        // non-retryable rejection, handled by the catch below) should
        // clear anything.
        let confirmed;
        try {
          confirmed = await resolveSession();
        } catch (e) {
          confirmed = { resolved: true, session: null };
        }
        if (!isMounted) return;
        if (!confirmed.resolved) {
          // Still inconclusive — leave everything exactly as it is rather
          // than guess; the SDK's next auth event (or a later manual
          // retry) will settle this.
          return;
        }
        session = confirmed.session;
      }

      setCommissionerSession(session || null);

      if (!session) {
        clearCachedIdentity();
        setCommissionerRole(null);
        setMemberId(null);
        setAuthReady(true);
        setAuthConfirmed(true);
        return;
      }

      // Timing out and genuinely failing are NOT the same thing, and only
      // one of them means the stored session is actually bad — see
      // loadAuth's own comment on this distinction.
      let result;
      try {
        result = await withTimeout(getCommissionerRole(session), 10000, null);
      } catch (e) {
        console.error("Auth state change role lookup failed, clearing local session:", e);
        try { await supabase.auth.signOut({ scope: "local" }); } catch (e2) {}
        clearCachedIdentity();
        if (isMounted) {
          setCommissionerRole(null);
          setMemberId(null);
          setAuthReady(true);
          setAuthConfirmed(true);
        }
        return;
      }

      if (!result || result.errored) {
        // One retry before giving up — with nothing else in this app that
        // would ever come back and finish this lookup (the next thing to
        // fire this listener again could be the SDK's own token-refresh
        // timer, up to an hour away), leaving it unretried meant a single
        // slow lock acquisition could permanently leave authConfirmed
        // false for the whole session: no Mixpanel identity, and for an
        // actual commissioner, no counted login. Flagged in PR review.
        //
        // `result.errored` (a fast query/network failure, as opposed to
        // the whole call timing out) gets the same retry — see
        // getCommissionerRole's own comment on why a transient error must
        // never be treated as a confirmed "no member claimed" answer.
        console.warn("Auth state change: getCommissionerRole failed or timed out — retrying once");
        try {
          result = await withTimeout(getCommissionerRole(session), 10000, null);
        } catch (e) {
          result = null;
        }
        if (!isMounted) return;
        if (!result || result.errored) {
          // Still no confirmed answer for member_id — leave memberId/the
          // cached identity exactly as they are rather than falling
          // through to the auto-claim path below, which would otherwise
          // treat this unresolved failure as "not claimed yet" and could
          // overwrite a perfectly good cached member_id with null.
          //
          // The commissioner role is a separate story: when `result`
          // exists at all (an `errored` result, as opposed to an outright
          // `!result` double-timeout with no data whatsoever),
          // getCommissionerRole() already derived its `role` from the
          // email allowlist check alone, independent of the profiles
          // query that actually failed — so it's just as reliable as a
          // clean lookup and safe to apply, instead of leaving a
          // first-time/uncached commissioner stuck locked out of
          // commissioner-only controls until some later auth event
          // happens to succeed (next token refresh could be up to an
          // hour away). Flagged in PR review.
          console.warn("Auth state change: getCommissionerRole failed twice — leaving memberId as-is");
          if (result) setCommissionerRole(result.role);
          setAuthReady(true);
          return;
        }
      }

      const { role, memberId: claimedMemberId } = result;
      if (!isMounted) return;
      setCommissionerRole(role);

      if (claimedMemberId) {
        setMemberId(claimedMemberId);
        // Confirmed, real identity — cache it so the NEXT load (a refresh,
        // most likely) can paint this immediately instead of starting from
        // "Set your name" again while this same lookup re-runs. See the
        // "Optimistic auth hydration" comment above App().
        writeCachedIdentity(role, claimedMemberId);
        setAuthReady(true);
        setAuthConfirmed(true);
        // Fire-and-forget: this early-return path used to skip
        // auto_claim_member_identity() entirely once member_id was
        // already set, which silently broke phase18's own "backfills
        // claim_method the next time this member signs in" promise for
        // EVERY already-claimed profile — the one case that promise was
        // actually meant to cover. The RPC is idempotent and already
        // swallows its own errors (autoClaimMemberIdentityRpc(), above),
        // and nothing here needs its result — claimedMemberId is already
        // known — so it's called without awaiting it.
        autoClaimMemberIdentityRpc();
        return;
      }

      // No identity claimed yet — try the automatic email-mapped claim
      // (supabase/phase13_email_member_map.sql) before falling back to the
      // manual picker in the account menu. Safe to attempt every time
      // memberId comes back null: it's a no-op if there's no mapping.
      const autoClaimedId = await autoClaimMemberIdentityRpc();
      if (!isMounted) return;
      if (autoClaimedId) {
        setMemberId(autoClaimedId);
        track(EVENTS.MEMBER_CLAIMED, { member_id: autoClaimedId, method: "auto" });
        writeCachedIdentity(role, autoClaimedId);
      } else {
        setMemberId(null);
        writeCachedIdentity(role, null);
      }
      setAuthReady(true);
      setAuthConfirmed(true);
    }
 
    return () => {
      isMounted = false;
      listener?.subscription?.unsubscribe();
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("online", recheckSession);
    };
  }, []);

  // Identify to Mixpanel as soon as there's a session — including the
  // optimistic, not-yet-confirmed one from localStorage hydration above.
  // identifyPerson() is explicitly safe to call repeatedly (a no-op once
  // it's already using the given id — see analytics.js), so there's no
  // correctness reason to make it wait for authConfirmed: doing so was
  // itself a bug (flagged in PR review) — a role-lookup timeout left
  // authConfirmed false with nothing left to retry it, which silently
  // dropped that entire session's activity to the anonymous $device_id
  // instead of the signed-in profile, exactly the race this file's
  // "Known limitation" note already describes, just stretched from a
  // split-second to potentially the whole session.
  useEffect(() => {
    if (!commissionerSession) return;
    identifyPerson({
      userId: commissionerSession?.user?.id,
      email: commissionerSession?.user?.email,
      memberId,
    });
  }, [commissionerSession, memberId]);

  // Commissioner Signed In/Out tracking — kept on its own effect, gated on
  // authConfirmed (not just authReady/a session existing), because unlike
  // identifyPerson() above this bookkeeping is NOT idempotent:
  // markCommissionerLogin() increments commissioner_login_count once per
  // call, so counting it off the optimistic/unconfirmed role guess risks
  // a real over-count if that guess turns out wrong moments later.
  const prevSignedInRef = useRef(false);
  const prevHadSessionRef = useRef(false);
  useEffect(() => {
    if (!authConfirmed) return;
    const signedIn = commissionerRole === "commissioner" || commissionerRole === "admin";
    const hasSession = !!commissionerSession;

    if (signedIn && !prevSignedInRef.current) {
      markCommissionerLogin(commissionerRole);
      track(EVENTS.COMMISSIONER_SIGNED_IN, { role: commissionerRole });
    } else if (!signedIn && prevSignedInRef.current) {
      track(EVENTS.COMMISSIONER_SIGNED_OUT);
    }
    prevSignedInRef.current = signedIn;

    // Any sign-out (commissioner or plain member) breaks the identity
    // link so a later visitor on a shared device doesn't inherit it —
    // the account menu's visible "Sign out" exists specifically for this.
    if (!hasSession && prevHadSessionRef.current) {
      resetIdentity();
    }
    prevHadSessionRef.current = hasSession;
  }, [authConfirmed, commissionerRole, commissionerSession]);

  const lastSourceRef = useRef(null);
  const loadSeason = useCallback(async (showRefreshing = false, trigger) => {
    var resolvedTrigger = trigger || (showRefreshing ? "manual_refresh" : "initial");
    if (showRefreshing) setRefreshing(true);
    // 10s timeout: a signed-in Supabase client can internally hang while
    // resolving the session before firing this request (SDK quirk) — fall
    // back exactly like an outright failure rather than spinning forever.
    let active = await withTimeout(fetchSeasonFromSupabase(), 10000, null);
    let source = "supabase";
    // Whenever this resolved, not necessarily "now" — see below.
    let resolvedAt = new Date();
    if (!active) {
      console.warn("Supabase fetch failed, trying localStorage...");
      const cached = readCachedActiveSeason();
      if (cached) {
        active = cached.season;
        source = "local";
        // The data is from whenever that earlier fetch actually
        // succeeded, not from this failed retry — showing "now" here
        // would claim freshness it doesn't have (see the dataSource
        // "local" status dot further down).
        resolvedAt = cached.cachedAt ? new Date(cached.cachedAt) : new Date();
      } else {
        // No per-device cache either (first-ever visit) — the build-time
        // snapshot is still better than the fully-synthetic build2025()
        // stub below: real names, real scores, just as of the last deploy.
        const preloaded = readPreloadedSeason();
        if (preloaded) {
          active = preloaded.season;
          source = "prebuilt";
          resolvedAt = preloaded.generatedAt ? new Date(preloaded.generatedAt) : new Date();
        }
      }
      track(EVENTS.DATA_FALLBACK_USED, {
        surface: "season",
        fallback_level: source === "local" || source === "prebuilt" ? source : "hardcoded",
        reason: "supabase_fetch_failed",
      });
    }
    if (!active) { console.warn("No stored data, using hardcoded build2025()..."); active = build2025(); source = "hardcoded"; }
    if (source === "supabase") cacheActiveSeason(active);

    // Set the real numbers immediately — projections are a nice-to-have
    // overlay (below), never worth delaying the actual scoreboard for.
    // Carry over whatever projections the PREVIOUS activeSeason already
    // had for this same year instead of resetting to {} here —
    // loadSeason() runs on every realtime-triggered reload too (several
    // times during a single manual Refresh; see #61/#62), and a fresh
    // fetchSeasonFromSupabase() result never includes projections at all
    // (a separate fetch, below). Without this, Scoreboard.jsx's
    // "Projected Final" toggle — gated on projections being non-empty —
    // would disappear and reappear on every single reload cycle,
    // bouncing the whole standings layout under it. The fetch below
    // still always runs and replaces this with the real current
    // projections once it resolves; this only avoids the pointless
    // blank in between.
    setActiveSeason((prev) => {
      active.projections = (prev && prev.year === active.year && prev.projections) || {};
      return active;
    });
    setDataSource(source);
    setLastUpdated(resolvedAt);
    setSeasonSuperProperties({ year: active?.year, dataSource: source });
    track(EVENTS.SEASON_LOADED, { data_source: source, year: active?.year, is_refresh: showRefreshing, trigger: resolvedTrigger });
    lastSourceRef.current = source;
    if (showRefreshing) setRefreshing(false);

    // Only attempted against a real Supabase season, with its own
    // timeout, and patched in separately once it resolves instead of
    // making the real scoreboard above wait on it — degrades to {} on
    // any failure already (see docs/projections-feature-plan.md). Guard
    // against patching in a stale response onto a season the page has
    // since moved past (another loadSeason() call, or a year switch).
    if (source === "supabase") {
      const year = active.year;
      withTimeout(fetchProjectionsFromSupabase(active.year, active.members), 8000, {}).then((projections) => {
        setActiveSeason((prev) => (prev && prev.year === year ? { ...prev, projections } : prev));
      });
    }
    return active;
  }, []);
 
  useEffect(() => {
    // Active season and archived seasons don't depend on each other at
    // all — archived seasons are only ever used when explicitly viewing
    // one from the season picker, never for the default Scoreboard tab —
    // so there's no reason the second was ever sequenced after the
    // first instead of running alongside it.
    const seasonPromise = loadSeason();
    // Years only. Full archived seasons are fetched on demand by the
    // effect next to the season picker, not here.
    const archivedPromise = (async () => {
      let years = [];
      try {
        // Same hang risk as loadSeason() above — same 10s safety net.
        const archivedResult = await withTimeout(
          supabasePublic.from('seasons').select('year').eq('status', 'archived').order('year', { ascending: false }),
          10000,
          { data: null }
        );
        years = mergeArchivedYears((archivedResult.data || []).map((s) => s.year));
      } catch (e) { console.error("Failed to load archived season years:", e); }
      // Merge rather than replace, in case a draft was finalized (and the
      // old active year added locally) before this query returned.
      setArchivedYears((prev) => mergeArchivedYears(prev, years));
      setArchivedLoaded(true);
      return years;
    })();

    // The active season is the only thing the default view needs —
    // archived seasons (and projections, handled inside loadSeason
    // itself) are both background enrichment that used to block this
    // same flip for no reason tied to what's actually on screen first.
    seasonPromise.then(() => {
      setLoaded(true);
      setInitialSyncPending(false);
      // Only worth a "just now" confirmation flash if the escalated chip
      // was actually visible AND this resolved with a genuinely fresh
      // Supabase result — lastSourceRef.current is set synchronously
      // inside loadSeason() right before it returns, so it already
      // reflects whichever of "supabase"/"local"/"hardcoded" this call
      // actually landed on. Without that second check, a request that
      // times out after the chip was already showing would still flash
      // "Updated just now" over data lastUpdated has correctly stamped
      // with its real (older) cache time — claiming freshness that
      // isn't there, the exact mistake this whole feature exists to
      // avoid.
      if (syncDelayPassedRef.current && lastSourceRef.current === "supabase") {
        setJustSynced(true);
        setTimeout(() => setJustSynced(false), 2500);
      }
    });

    (async () => {
      const archivedYearList = await archivedPromise;
      await seasonPromise;
      track(EVENTS.APP_LOADED, {
        data_source: lastSourceRef.current,
        is_mobile: window.innerWidth < 640,
        archived_season_count: archivedYearList.length,
      });
    })();
  }, [loadSeason]);
 
  // The lightweight loadSeason(true) refetch below only re-reads whatever
  // is already in Supabase — it doesn't recompute anything. Hitting
  // /api/refresh-all first runs every data-updating cron job on demand
  // (and snapshot-scores after them), so Refresh actually pulls fresh
  // numbers instead of just re-displaying the same ones. Best-effort: if
  // that call fails outright (network hiccup, a cold function timing out),
  // still fall through to the plain refetch rather than leaving the button
  // stuck or the page showing nothing new.
  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    const startedAt = Date.now();
    let jobsSucceeded = 0, jobsFailed = 0, jobsSkipped = 0, success = false, isSkipped = false;
    try {
      const res = await fetch("/api/refresh-all", { method: "POST" });
      const body = await res.json().catch(() => null);
      const allJobs = (body && body.jobs) || [];
      // Jobs still inside their per-job cooldown (api/_lib/refreshCooldowns.js)
      // come back with skipped: true; they neither succeeded nor failed.
      const jobs = allJobs.filter((j) => !j.skipped);
      jobsSkipped = allJobs.length - jobs.length;
      jobsSucceeded = jobs.filter((j) => j.ok).length;
      jobsFailed = jobs.length - jobsSucceeded;
      success = !!(body && body.success);
      isSkipped = !!(body && body.skipped);
    } catch (e) {
      console.warn("Full refresh (crons) failed, falling back to a plain data refetch:", e);
    }
    track(EVENTS.DATA_REFRESH_TRIGGERED, {
      success, jobs_succeeded: jobsSucceeded, jobs_failed: jobsFailed, jobs_skipped: jobsSkipped,
      duration_ms: Date.now() - startedAt, is_skipped: isSkipped,
    });
    await loadSeason(true);
  }, [loadSeason]);
 
  const handleFinalize = useCallback(async (newSeason) => {
    // The season being finalized out of is already fully in memory, so it
    // goes straight into the archived cache: no refetch if someone picks it.
    const newArchivedYears = activeSeason ? mergeArchivedYears(archivedYears, [activeSeason.year]) : archivedYears;
    setArchivedYears((prev) => (activeSeason ? mergeArchivedYears(prev, [activeSeason.year]) : prev));
    if (activeSeason) {
      setArchivedSeasonCache((prev) => ({ ...prev, [activeSeason.year]: { status: "ready", season: activeSeason } }));
    }
    setActiveSeason(newSeason);
    // Without this, selectedYear keeps pointing at the season that just
    // got archived — isViewingActive would read false and the commissioner
    // would land back on the season they just finalized out of, not the
    // new one.
    setSelectedYear(newSeason.year);
    cacheActiveSeason(newSeason);
    // Nothing reads this key back; it now holds the archived year list
    // instead of every archived season in full.
    try { await storageSet(STORAGE_KEYS.ARCHIVED_SEASONS, JSON.stringify(newArchivedYears)); } catch (e) {}
    setActiveTab("scoreboard");
  }, [activeSeason, archivedYears]);
 
  // `updater` is a function (prev) => updatedSeason, not an
  // already-computed object — SeasonSettings.jsx's own toggleLock/
  // addDetailRow/deleteDetailRow/applyChanges/applyPaywallChanges all
  // build their patch this way now instead of cloning the `seasonData`
  // prop they were handed. That prop can be stale the instant two of
  // those fire close together (a fast double-click, or two separate
  // instant-save actions landing in the same tick) — each used to clone
  // from the SAME pre-save season, so the second call's onSave silently
  // discarded whichever change wasn't the last one applied, not
  // whichever the commissioner actually intended to keep.
  //
  // `updater(prevSeason)` is called directly, as a plain synchronous
  // function call against activeSeasonRef.current — not inside
  // setActiveSeason's functional-updater argument, which an earlier
  // version of this fix relied on and which does NOT reliably run
  // synchronously (that's React's "eager state" bailout, which React
  // skips once another update on this state is already queued —
  // precisely the back-to-back-saves case this function exists to
  // handle). A plain function call has no such ambiguity: by the time
  // this line returns, `updater` has definitely already run.
  const handleSettingsSave = useCallback(async (updater) => {
    if (!isCommissioner) {
      throw new Error("Commissioner access required to save season settings.");
    }
    const prevSeason = activeSeasonRef.current;
    const updatedSeason = updater(prevSeason);
    // An updater signals "nothing actually changed" by returning the
    // exact `prevSeason` reference it was handed rather than a new
    // object — applyChanges()/applyPaywallChanges() do this when there
    // were no pending edits to save. Skip the ref update, the cache
    // write, and the two Supabase round-trips entirely in that case,
    // the same no-op short-circuit the pre-refactor code had before it
    // ever touched onSave at all.
    if (updatedSeason === prevSeason) return;
    activeSeasonRef.current = updatedSeason;
    setActiveSeason(updatedSeason);
    cacheActiveSeason(updatedSeason);
    // Both save calls return a boolean rather than throwing (see their
    // own comments in storage.js) — previously neither was checked, so a
    // failed Supabase write (network blip, RLS hiccup, migration not yet
    // applied) was invisible to the commissioner: the UI already showed
    // the change as saved, and it would silently revert on the next
    // reload/realtime refresh with no error ever surfaced. Local state
    // and the cache are deliberately left as the optimistic new value
    // either way — reverting them here would just be a second, different
    // kind of surprise (the commissioner's own edit vanishing mid-session)
    // — but the thrown error below is what lets a caller that awaits this
    // (every onSave call site in SeasonSettings.jsx now does) show that
    // the write didn't actually persist.
    let locksOk = true, paywallsOk = true;
    if (updatedSeason.locks && updatedSeason.year) {
      locksOk = await saveLocksToSupabase(updatedSeason.year, updatedSeason.locks);
    }
    if (updatedSeason.paywalls && updatedSeason.year) {
      paywallsOk = await savePaywallsToSupabase(updatedSeason.year, updatedSeason.paywalls);
    }
    // Scores, bonus notes, pick swaps and detail rows. These used to stop
    // at the local state + cache above and silently revert on the next
    // live load. See src/utils/seasonEdits.js for how each is written.
    let editFailures = [];
    if (updatedSeason.year) {
      try {
        const result = await persistSeasonEdits(supabase, updatedSeason, diffSeasonEdits(prevSeason, updatedSeason));
        editFailures = result.failures;
      } catch (err) {
        editFailures = [err && err.message ? err.message : "unknown error"];
      }
    }
    if (editFailures.length > 0) {
      // Don't leave the unsaved edit on screen. Settings has already
      // cleared its pending inputs, and the next save diffs against the
      // season now in state, so re-saving the same value would diff to
      // nothing and silently write nothing. Put back the pre-edit season
      // (state, ref AND cache, since the cache was just overwritten with
      // the unsaved edit above), then pull the truth from the database:
      // anything that did save comes back, anything that didn't is gone,
      // and redoing the edit diffs correctly again.
      activeSeasonRef.current = prevSeason;
      setActiveSeason(prevSeason);
      cacheActiveSeason(prevSeason);
      loadSeason(false, "settings_resync").catch(() => {});
      throw new Error(
        "Not saved to the database (" + editFailures.join("; ") +
        "). The page is reloading the current data. Redo the edit once it does."
      );
    }
    if (!locksOk || !paywallsOk) {
      throw new Error(
        "Saved locally, but the write to Supabase failed (" +
        [!locksOk && "locks", !paywallsOk && "paywalls"].filter(Boolean).join(", ") +
        ") — this change may revert on the next reload. Check your connection and try again."
      );
    }
  }, [isCommissioner, loadSeason]);

  // No commissioner gate here on purpose: any visitor who pays their own
  // toll can lift their own paywall. The actual write goes through a
  // security-definer RPC (see supabase/phase3_paywalls.sql) that can only
  // flip that one member's `enabled` flag — nothing else is writable by
  // an anonymous visitor.
  //
  // The RPC is awaited and checked before the UI (or localStorage) ever
  // claims success: the PayPal charge already happened by the time this
  // runs, but if the backend write fails (migration not applied yet, a
  // transient network/RLS error), a reload must NOT silently re-lock
  // someone who already paid without them being told. Returns true only
  // once the unlock is actually persisted.
  const handlePaywallUnlock = useCallback(async (memberId) => {
    if (!memberId || !activeSeason?.year) return false;
    const ok = await unlockPaywallRpc(activeSeason.year, memberId);
    if (!ok) return false;
    setActiveSeason((prev) => {
      if (!prev) return prev;
      const updated = JSON.parse(JSON.stringify(prev));
      if (!updated.paywalls) updated.paywalls = {};
      updated.paywalls[memberId] = Object.assign({}, updated.paywalls[memberId], { enabled: false });
      cacheActiveSeason(updated);
      return updated;
    });
    return true;
  }, [activeSeason]);
 
  const handleGoogleSignIn = useCallback(async () => {
    setAuthLoading(true);
    setAuthError("");
    track(EVENTS.COMMISSIONER_LOGIN_SUBMITTED);
    const result = await signInWithGoogle();
    if (!result.ok) {
      setAuthError(result.error);
      track(EVENTS.COMMISSIONER_LOGIN_FAILED, { error_message: result.error });
      setAuthLoading(false);
    }
    // On success, signInWithOAuth triggers a full-page redirect to Google's
    // consent screen, so there's nothing further to do here — authLoading
    // intentionally stays true until the page navigates away.
  }, []);

  const handleCommissionerSignOut = useCallback(async () => {
    setAuthLoading(true);
    setAuthError("");
    const result = await signOutCommissioner();
    if (!result.ok) setAuthError(result.error || "Unable to sign out.");
    setAuthLoading(false);
  }, []);

  // ── Season/year picker ──
  // Scoreboard, Trends, Calendar, and Recap can all show any season on
  // record, not just whichever one is currently active — Settings stays
  // tied to the active season always (editing history is a separate,
  // riskier feature nobody asked for yet).
  const [selectedYear, setSelectedYear] = useState(null);

  // Defaults to the active season on first load; a shared "?year=2025"
  // link overrides that default so a specific season view is linkable.
  useEffect(() => {
    if (selectedYear !== null || !activeSeason) return;
    const params = new URLSearchParams(window.location.search);
    const fromUrl = parseInt(params.get("year"), 10);
    setSelectedYear(!isNaN(fromUrl) ? fromUrl : activeSeason.year);
  }, [activeSeason, selectedYear]);

  useEffect(() => {
    if (selectedYear === null || !activeSeason) return;
    const params = new URLSearchParams(window.location.search);
    if (selectedYear === activeSeason.year) params.delete("year");
    else params.set("year", String(selectedYear));
    const search = params.toString();
    const newUrl = window.location.pathname + (search ? "?" + search : "") + window.location.hash;
    window.history.replaceState(null, "", newUrl);
  }, [selectedYear, activeSeason]);

  // A new season went live since this page (or its saved copy of the
  // scores) loaded: move along with it, unless an older season was picked.
  // Anyone who was watching the draft goes to the new scoreboard.
  const activeYearNow = activeSeason ? activeSeason.year : null;
  const prevActiveYearRef = useRef(activeYearNow);
  const sawLiveSeasonRef = useRef(false);
  useEffect(() => {
    const prev = prevActiveYearRef.current;
    const wasLive = sawLiveSeasonRef.current;
    prevActiveYearRef.current = activeYearNow;
    if (dataSource === "supabase") sawLiveSeasonRef.current = true;
    if (prev === null || activeYearNow === null || prev >= activeYearNow) return;
    setArchivedYears((years) => mergeArchivedYears(years, [prev]));
    setSelectedYear((year) => (year === prev ? activeYearNow : year));
    if (wasLive) setActiveTab((tab) => (tab === "draft" ? "scoreboard" : tab));
  }, [activeYearNow, dataSource]);

  const availableSeasons = useMemo(
    () => buildAvailableSeasons(activeSeason ? activeSeason.year : null, archivedYears),
    [activeSeason, archivedYears]
  );

  // Correct a selected year that isn't a real season — a stale/typo'd
  // "?year=" link, most likely — back to the active season. This can't run
  // in the same effect that reads the URL, or gate on availableSeasons
  // merely being non-empty: it gets an entry for the active season the
  // instant activeSeason loads, while archivedYears is fetched in a
  // separate step of the mount effect. Gating on archivedLoaded — which
  // only flips true once that fetch has actually settled — is what
  // actually waits long enough for a legitimate archived-year deep link
  // not to be misjudged as invalid and reset before archivedYears has
  // had a chance to arrive. (`loaded` doesn't mean that anymore: it flips
  // as soon as the active season alone is in hand, including instantly
  // from cache, specifically so this screen doesn't wait on archived
  // seasons to render — see the mount effect.)
  useEffect(() => {
    if (!archivedLoaded || selectedYear === null || !activeSeason) return;
    if (!availableSeasons.some((s) => s.year === selectedYear)) setSelectedYear(activeSeason.year);
  }, [archivedLoaded, availableSeasons, selectedYear, activeSeason]);

  const isViewingActive = !activeSeason || selectedYear === null || selectedYear === activeSeason.year;

  // The full season object for whatever year is selected — used by
  // Scoreboard and Trends, which both need more than just the year number
  // (Calendar and Recap only take the year). An archived year that isn't
  // loaded yet is "loading", never the active season standing in for it,
  // so a ?year= deep link doesn't flash the wrong season's scores.
  const viewingSeason = useMemo(
    () => resolveViewingSeason({ activeSeason, selectedYear, cache: archivedSeasonCache }),
    [activeSeason, selectedYear, archivedSeasonCache]
  );
  const viewingSeasonData = viewingSeason.status === "ready" ? viewingSeason.season : null;
  const needsFullSeason = activeTab === "scoreboard" || activeTab === "trends";

  // Fetch a selected archived season the first time a view needs it. Each
  // year is fetched at most once per page load unless it failed and the
  // viewer hits Retry (which clears its cache entry).
  useEffect(() => {
    const year = archivedYearToFetch({
      activeSeason, selectedYear, archivedLoaded, archivedYears,
      cache: archivedSeasonCache, needsFullSeason,
    });
    if (year === null || archivedInFlightRef.current.has(year)) return;
    archivedInFlightRef.current.add(year);
    setArchivedSeasonCache((prev) => (prev[year] ? prev : { ...prev, [year]: { status: "loading" } }));
    withTimeout(fetchSeasonFromSupabase(year), 10000, null)
      .catch((e) => { console.error("Failed to load archived season " + year + ":", e); return null; })
      .then((season) => {
        archivedInFlightRef.current.delete(year);
        const ok = !!(season && season.year === year);
        setArchivedSeasonCache((prev) => ({ ...prev, [year]: ok ? { status: "ready", season } : { status: "error" } }));
      });
  }, [activeSeason, selectedYear, archivedLoaded, archivedYears, archivedSeasonCache, needsFullSeason]);

  const retryArchivedSeason = useCallback((year) => {
    setArchivedSeasonCache((prev) => {
      const next = { ...prev };
      delete next[year];
      return next;
    });
  }, []);

  // Derived once and reused below (the orientation strip's clear-effect,
  // and the Realtime subscription further down) instead of each computing
  // its own ternary — same value, same reasoning either place.
  const activeYear = activeSeason ? activeSeason.year : null;

  // "This Week" orientation strip data — the biggest score_history mover
  // over the last ~7 days, and the next calendar_events entry. Both are
  // best-effort glances, not core data: any fetch problem just leaves that
  // half of the strip empty rather than showing an error.
  //
  // Clearing and fetching are deliberately two separate effects. Clearing
  // used to happen at the top of the fetch effect itself, keyed on the
  // whole `activeSeason` object — but `loadSeason()` hands back a new
  // object on every call, including the quiet reloads Realtime triggers
  // (see below), so every auto-update blanked this strip for the ~1-2s the
  // refetch took, then popped it back in: a visible flash and layout
  // shift, on a loop, for anyone with the tab open. Keying the clear on
  // just the year means it still resets on a genuine season change (new
  // draft finalized) — the scenario the clear exists for — but a same-
  // season realtime refresh now just replaces the numbers in place once
  // the new fetch resolves, with the strip staying put in between.
  useEffect(() => {
    setBiggestRiser(null);
    setBiggestFaller(null);
    setNextEvent(null);
  }, [activeYear]);

  useEffect(() => {
    if (!activeSeason || !activeSeason.year) return;
    let cancelled = false;
    const yr = activeSeason.year;
    const memberNameById = {};
    (activeSeason.members || []).forEach((m) => { memberNameById[m.id] = m.name; });

    (async () => {
      try {
        // One round-trip via the biggest_score_movers RPC (see
        // supabase/phase21_orientation_strip_rpc.sql) instead of the
        // three sequential queries (find latest date, find baseline
        // date, fetch both dates' rows) this used to take — each
        // depended on the last, so that was three full round-trips of
        // real latency before a best-effort banner could even appear.
        const movers = await fetchBiggestScoreMovers(yr);
        if (cancelled || movers.length === 0) return;

        let riser = null, faller = null;
        movers.forEach((m) => {
          const delta = Number(m.delta) || 0;
          if (delta > 0 && (!riser || delta > riser.delta)) riser = { memberId: m.member_id, delta: delta };
          if (delta < 0 && (!faller || delta < faller.delta)) faller = { memberId: m.member_id, delta: delta };
        });
        if (cancelled) return;
        // Explicitly null out a side with no mover this cycle (not just
        // "leave whatever was there") — this is a genuine, successful
        // result, not an error or an inconclusive fetch, so a stale mover
        // from a previous week must not linger once it's no longer true.
        setBiggestRiser(riser ? { name: memberNameById[riser.memberId] || riser.memberId, delta: riser.delta } : null);
        setBiggestFaller(faller ? { name: memberNameById[faller.memberId] || faller.memberId, delta: faller.delta } : null);
      } catch (e) {
        console.warn("Orientation strip: score_history fetch failed, omitting riser/faller:", e);
      }
    })();

    (async () => {
      try {
        const todayStr = new Date().toISOString().slice(0, 10);
        // supabasePublic, not supabase — a plain public read with no
        // reason to wait on the session-aware client's internal auth
        // lock (see that client's own comment in storage.js).
        const { data, error } = await supabasePublic
          .from("calendar_events")
          .select("*") // not named columns: is_date_tbd/auto_date need phase30
          .eq("season_year", yr)
          .gte("event_date", todayStr)
          .order("event_date")
          .order("sort_order")
          .limit(100);
        if (cancelled || error) return; // fetch failed — leave whatever was already shown
        const next = (data || []).find((e) => !isDateTbd(e));
        if (!next) { setNextEvent(null); return; } // succeeded: genuinely nothing upcoming (e.g. past the season's last event)
        setNextEvent({ title: next.title, date: next.event_date });
      } catch (e) {
        console.warn("Orientation strip: calendar_events fetch failed, omitting next event:", e);
      }
    })();

    return () => { cancelled = true; };
  }, [activeSeason]);

  // ── Live scores via Supabase Realtime ──
  // The crons in vercel.json (update-sports, update-stocks, etc.) run on
  // their own daily schedule whether or not anyone has the app open — see
  // supabase/phase8_realtime.sql. Without this subscription, a league
  // member only ever sees a cron's result after clicking Refresh (which
  // also re-fetches) or reloading the page. This augments that button,
  // it doesn't replace it: Refresh still hits /api/refresh-all to run the
  // crons on demand, which realtime can't do — this just picks up
  // whatever a cron already wrote, for whoever's looking at the live
  // season, without them lifting a finger.
  const [realtimeLive, setRealtimeLive] = useState(false);
  const [justSynced, setJustSynced] = useState(false);
  // True from the moment a cron's database change schedules a reload
  // until that reload resolves — the realtime counterpart to
  // initialSyncPending above. Unlike that one, this isn't time-gated
  // behind an extra delay: scheduleReload's own 1200ms debounce already
  // absorbs a burst of individual row changes into one reload, so a
  // second gate here would just delay the warning past the point where
  // the scoreboard/activity feed numbers have already silently changed
  // underneath it — the exact "why did that just flicker with no
  // warning" gap this is meant to close.
  const [realtimeSyncPending, setRealtimeSyncPending] = useState(false);
  useEffect(() => {
    if (!isViewingActive || !activeYear) {
      setRealtimeLive(false);
      return;
    }
    let cancelled = false;
    let debounceTimer = null;
    // A cron that keeps writing past the 1200ms debounce window queues a
    // second reload while the first is still awaiting its network
    // round-trip — two overlapping cycles, not one. realtimeSyncPending
    // must stay true for as long as EITHER a debounce is still armed
    // (hasn't fired yet) OR a fetch is actually in flight; a plain
    // true/false flag that one cycle's resolution clears unconditionally
    // would drop it while the other cycle is still working. Both checks
    // below run synchronously, before any `await`, so there's no tick
    // where a just-fired timer has armed nothing yet but also hasn't
    // incremented inFlightReloads yet.
    let inFlightReloads = 0;
    function updateRealtimeSyncPending() {
      setRealtimeSyncPending(!!debounceTimer || inFlightReloads > 0);
    }

    // A single cron run touches many `picks` rows (plus several
    // `score_events` inserts) in one burst — debounce so that burst
    // becomes one quiet reload, not a dozen. realtimeSyncPending goes
    // true the moment the first change in a burst arrives, well before
    // the numbers actually change, so the status chip can warn "updating"
    // ahead of the flicker instead of only confirming it after the fact.
    function scheduleReload(trigger) {
      var reloadTrigger = typeof trigger === "string" ? trigger : "realtime";
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(async () => {
        debounceTimer = null;
        if (cancelled) return;
        inFlightReloads++;
        updateRealtimeSyncPending();
        try {
          await loadSeason(false, reloadTrigger);
        } finally {
          inFlightReloads--;
        }
        if (cancelled) return;
        updateRealtimeSyncPending();
        // Same reasoning as the mount effect's equivalent check: only a
        // genuinely fresh Supabase result earns the "just now"
        // confirmation — a reload that silently fell back to cached or
        // hardcoded data shouldn't claim freshness it doesn't have.
        if (lastSourceRef.current === "supabase") {
          setJustSynced(true);
          setTimeout(() => { if (!cancelled) setJustSynced(false); }, 2500);
        }
      }, 1200);
      updateRealtimeSyncPending();
    }

    // Realtime does not replay changes that happened while the socket was
    // down, so a phone that slept through a cron run would otherwise keep
    // showing the old scores. Catch up with one full reload when:
    //  - the channel comes back to SUBSCRIBED after having dropped, or
    //  - the page becomes visible again after being hidden a while (the
    //    socket may have been frozen without ever reporting a drop), or
    //  - the page is restored from the back/forward cache.
    // Short hides skip the reload: the socket was almost certainly still up,
    // and a drop during them is caught by the reconnect check anyway.
    const RESUME_RELOAD_AFTER_MS = 2 * 60 * 1000;
    let hasDropped = false;
    let hiddenAt = document.visibilityState === "hidden" ? Date.now() : null;
    function handleResumeVisibility() {
      if (document.visibilityState === "hidden") {
        if (hiddenAt === null) hiddenAt = Date.now();
        return;
      }
      const hiddenFor = hiddenAt === null ? 0 : Date.now() - hiddenAt;
      hiddenAt = null;
      if (hiddenFor >= RESUME_RELOAD_AFTER_MS) scheduleReload("resume");
    }
    function handlePageShow(event) {
      if (event.persisted) scheduleReload("resume");
    }
    document.addEventListener("visibilitychange", handleResumeVisibility);
    window.addEventListener("pageshow", handlePageShow);

    const channel = supabase
      .channel("season-" + activeYear + "-live")
      .on("postgres_changes",
        { event: "UPDATE", schema: "public", table: "picks", filter: "season_year=eq." + activeYear },
        () => scheduleReload("realtime"))
      .on("postgres_changes",
        { event: "INSERT", schema: "public", table: "score_events", filter: "season_year=eq." + activeYear },
        () => scheduleReload("realtime"))
      // The live draft is deleted right after a new season goes active.
      .on("postgres_changes",
        { event: "DELETE", schema: "public", table: "draft_sessions" },
        () => scheduleReload("realtime"))
      .subscribe((status) => {
        if (cancelled) return;
        setRealtimeLive(status === "SUBSCRIBED");
        if (status === "SUBSCRIBED") {
          if (hasDropped) {
            hasDropped = false;
            scheduleReload("reconnect");
          }
        } else if (status === "CLOSED" || status === "TIMED_OUT" || status === "CHANNEL_ERROR") {
          hasDropped = true;
        }
      });

    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", handleResumeVisibility);
      window.removeEventListener("pageshow", handlePageShow);
      if (debounceTimer) clearTimeout(debounceTimer);
      setRealtimeLive(false);
      setRealtimeSyncPending(false);
      supabase.removeChannel(channel);
    };
  }, [activeYear, isViewingActive, loadSeason]);

  if (!loaded) {
    return (
      <div style={{ background: theme.bg, minHeight: "100vh", display: "flex", flexDirection: "column",
        alignItems: "center", justifyContent: "center", color: theme.dim, fontFamily: "system-ui", gap: 12 }}>
        <Trophy size={32} color={theme.acc} />
        <div style={{ fontSize: 16, fontWeight: 600 }}>Loading scores...</div>
        <div style={{ width: 120, height: 3, borderRadius: 2, background: theme.card, overflow: "hidden" }}>
          <div style={{ width: "40%", height: "100%", borderRadius: 2, background: theme.acc,
            animation: "pulse 1.5s ease-in-out infinite" }} />
        </div>
        <style>{`@keyframes pulse { 0%,100% { opacity: 0.4; transform: translateX(-20px); } 50% { opacity: 1; transform: translateX(80px); } }`}</style>
      </div>
    );
  }
 
  var draftDateStr = viewingSeasonData && viewingSeasonData.draftDate
    ? new Date(viewingSeasonData.draftDate).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" })
    : viewingSeason.status === "ready" ? "date not set" : "…";
  var viewingYear = selectedYear !== null ? selectedYear : (activeSeason && activeSeason.year) || new Date().getFullYear();
  // Placeholder for Scoreboard/Trends while a picked archived season loads
  // (or after it failed). Calendar and Recap only need the year, so they
  // never wait on this.
  var archivedSeasonPlaceholder = viewingSeason.status === "loading" ? (
    <div role="status" aria-live="polite" style={{ maxWidth: 760, margin: "0 auto" }}>
      <p style={{ fontSize: 12, color: theme.dim, margin: "0 0 10px" }}>Loading the {viewingYear} season…</p>
      <TabFallback />
    </div>
  ) : viewingSeason.status === "error" ? (
    <div role="alert" style={{ maxWidth: 760, margin: "0 auto", padding: 16, background: theme.card,
      border: "1px solid " + theme.bdr, borderRadius: 12, fontSize: 13, color: theme.dim }}>
      Couldn't load the {viewingYear} season.{" "}
      <button onClick={() => retryArchivedSeason(viewingYear)}
        style={{ background: "none", border: "none", color: theme.acc, cursor: "pointer",
          fontSize: 13, fontWeight: 700, textDecoration: "underline", padding: 0 }}>
        Try again
      </button>
    </div>
  ) : null;

  return (
    <div style={{ background: theme.bg, minHeight: "100vh", color: theme.txt,
      fontFamily: "Inter, system-ui, sans-serif" }}>
      <AppShell
        tabs={TABS}
        activeTab={activeTab}
        setActiveTab={setActiveTab}
        isMobile={isMobile}
        pushSupported={pushSupported}
        pushEnabled={pushEnabled}
        handlePushToggle={handlePushToggle}
        pushToggling={pushToggling}
        authReady={authReady}
        commissionerSession={commissionerSession}
        showAccountMenu={showAccountMenu}
        setShowAccountMenu={setShowAccountMenu}
        memberId={memberId}
        accountDisplayName={accountDisplayName}
        isCommissioner={isCommissioner}
        claimError={claimError}
        unclaimedMembers={unclaimedMembers}
        claimingId={claimingId}
        handleClaimMember={handleClaimMember}
        handleCommissionerSignOut={handleCommissionerSignOut}
        authLoading={authLoading}
        authError={authError}
        setAuthError={setAuthError}
        handleGoogleSignIn={handleGoogleSignIn}
        handleRefresh={handleRefresh}
        refreshing={refreshing}
      >
      {/* ── Tab Content ── */}
      {activeTab !== "draft" && (
        <TabErrorBoundary silent>
          <Suspense fallback={null}><LiveDraftBar memberId={memberId} onOpen={() => setActiveTab("draft")} /></Suspense>
        </TabErrorBoundary>
      )}
      <div key={activeTab} style={{ animation: "fadeSlideIn 0.2s ease" }}>
        {["scoreboard", "trends", "calendar", "recap"].includes(activeTab) && availableSeasons.length > 1 && (
          <div style={{ maxWidth: 760, margin: isMobile ? "0 auto 14px" : "0 0 14px", display: "flex", alignItems: "center",
            justifyContent: isMobile ? "center" : "flex-start", gap: 8, flexWrap: "wrap" }}>
            <select value={viewingYear}
              onChange={(e) => setSelectedYear(parseInt(e.target.value, 10))}
              style={{ background: theme.card, border: "1px solid " + theme.bdr, borderRadius: 8,
                padding: isMobile ? "6px 10px" : "8px 14px", color: theme.txt,
                fontSize: isMobile ? 12 : 18, fontWeight: 600, cursor: "pointer" }}>
              {availableSeasons.map((s) => (
                <option key={s.year} value={s.year}>{s.year} Season{s.isActive ? " (Current)" : ""}</option>
              ))}
            </select>
            {!isViewingActive && (
              <button onClick={() => setSelectedYear(activeSeason.year)}
                style={{ background: "none", border: "none", color: theme.acc, cursor: "pointer",
                  fontSize: 11, fontWeight: 700, textDecoration: "underline", padding: 0 }}>
                Back to current season
              </button>
            )}
          </div>
        )}
        {activeTab === "scoreboard" && (
          <div>
            <div style={{ textAlign: isMobile ? "center" : "left", maxWidth: 760, margin: isMobile ? "0 auto 20px" : "0 0 20px" }}>
              <p style={{ fontSize: isMobile ? 11 : 12, color: theme.dim, margin: 0, textAlign: isMobile ? "center" : "left" }}>
                {draftDateStr} through {viewingYear + 1} Academy Awards
              </p>
              {/* Two different moments share this same louder chip — same
                  spinner + pill treatment validated in the design mockup
                  for this (https://claude.ai/artifact/EFoSniEDWCpcBBGUz1t7kg):
                  a breathing dot alone read as ambiguous/decorative, the
                  spinner is what actually registered as "something is
                  happening," and the compact inline footprint won over a
                  full banner row once both had the same spinner.
                  (1) A cache-seeded first paint still waiting on the real
                  fetch behind it, once that's taken long enough to
                  actually notice (initialSyncPending && syncDelayPassed).
                  (2) A cron's database change about to replace the
                  numbers currently on screen (realtimeSyncPending) — this
                  one isn't delay-gated; without it, the scoreboard and
                  activity feed would just silently flicker to new values
                  with the status dot sitting there saying "Live" the
                  whole time, and only pulse a confirmation after the
                  numbers had already changed with no warning.
                  (3) refreshing — a manual Refresh click runs EVERY
                  data-updating cron job in sequence (see handleRefresh),
                  each writing its own rows as it finishes, which fires its
                  own independent realtimeSyncPending cycle through the
                  same subscription (2) relies on. Without folding
                  refreshing in here too, those ~10 separate cycles each
                  resolve on their own timeline, so the chip itself would
                  flicker on and off every couple of seconds for the whole
                  refresh instead of staying up as the one continuous
                  operation it actually is from the user's side. */}
              {lastUpdated && isViewingActive && (
                // Fixed-height wrapper so swapping between the louder pill
                // (padding + border) and the plain status line (no padding,
                // smaller font) never changes this row's height — without
                // it, every transition between the two nudged everything
                // below down and back up, a visible page jump each time.
                <div style={{ marginTop: 6, minHeight: 29, display: "flex",
                  alignItems: "center", justifyContent: isMobile ? "center" : "flex-start", gap: 8 }}>
                  {(initialSyncPending && syncDelayPassed) || realtimeSyncPending || refreshing ? (
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 8, padding: "6px 12px",
                      borderRadius: 999, border: "1px solid " + theme.bdr, background: theme.srf,
                      fontSize: 12, fontWeight: 700, color: theme.txt }}>
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none"
                        style={{ flexShrink: 0, animation: "spin 1s linear infinite" }} aria-hidden="true">
                        <circle cx="12" cy="12" r="9" stroke={theme.bdr} strokeWidth="3" />
                        <path d="M21 12a9 9 0 0 0-9-9" stroke={theme.acc} strokeWidth="3" strokeLinecap="round" />
                      </svg>
                      Showing last-known scores from {updatedLabel(lastUpdated)} — updating…
                    </span>
                  ) : (
                    <span style={{ fontSize: 10, color: theme.dim, opacity: 0.6,
                      display: "flex", alignItems: "center", gap: 5 }}>
                      <span style={{ display: "inline-block", width: 6, height: 6, borderRadius: "50%",
                        background: dataSource === "supabase" ? theme.grn
                          : dataSource === "local" || dataSource === "prebuilt" ? theme.yel : theme.red,
                        animation: justSynced ? "livePulse 0.6s ease" : "none" }} />
                      {dataSource === "supabase" ? (realtimeLive ? "Live · auto-updating" : "Live")
                        : dataSource === "local" ? "Cached"
                        : dataSource === "prebuilt" ? "Preview"
                        : "Offline"}
                      {" "}· {justSynced ? "Updated just now" : "Updated " + updatedLabel(lastUpdated)}
                    </span>
                  )}
                  {/* Refresh lives here on desktop now, next to the status it
                      actually affects, instead of up in the rail next to
                      account/settings/notifications — those are app-wide
                      chrome, this is specific to the data on this line.
                      Mobile keeps it in the condensed header (AppShell). */}
                  {!isMobile && (
                    <button onClick={handleRefresh} disabled={refreshing}
                      title={refreshing ? "Refreshing..." : "Refresh"} aria-label={refreshing ? "Refreshing..." : "Refresh"}
                      style={{ background: "none", border: "1px solid " + theme.bdr, borderRadius: 6,
                        width: 22, height: 22, flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "center",
                        color: theme.dim, cursor: refreshing ? "default" : "pointer", opacity: refreshing ? 0.6 : 1 }}>
                      <span style={{ display: "inline-block", fontSize: 12, lineHeight: 1,
                        animation: refreshing ? "spin 1s linear infinite" : "none" }}>↻</span>
                    </button>
                  )}
                </div>
              )}
              <style>{`
                @keyframes livePulse { 0% { transform: scale(1); } 45% { transform: scale(2.2); } 100% { transform: scale(1); } }
                @keyframes spin { to { transform: rotate(360deg); } }
              `}</style>
              {/* Biggest riser/faller moved to sit next to the Current/
                  Projected toggle inside Scoreboard.jsx — performance
                  movement belongs with the performance-view control, not
                  here with the season's date range and sync status.
                  nextEvent stays: it's the same kind of "orientation"
                  context as the two lines above it. */}
              {isViewingActive && nextEvent && (
                <div style={{
                  display: "inline-flex", alignItems: "center", gap: 5,
                  marginTop: 14, padding: isMobile ? "7px 14px" : "8px 18px",
                  background: theme.card, border: `1px solid ${theme.bdr}`, borderRadius: 999,
                  fontSize: isMobile ? 11 : 12,
                }}>
                  <CalendarIcon size={12} color={theme.dim} />
                  <span style={{ color: theme.dim }}>Next:</span>
                  <b style={{ color: theme.txt }}>{nextEvent.title}</b>
                  <span style={{ color: theme.dim }}>{fmtEventWhen(nextEvent.date)}</span>
                </div>
              )}
            </div>
            {archivedSeasonPlaceholder || (
              <Scoreboard seasonData={viewingSeasonData} onUnlockPaywall={isViewingActive ? handlePaywallUnlock : undefined} memberId={memberId}
                biggestRiser={isViewingActive ? biggestRiser : null} biggestFaller={isViewingActive ? biggestFaller : null} />
            )}
          </div>
        )}
        {activeTab === "trends" && (
          <TabErrorBoundary>
            <Suspense fallback={<TabFallback />}>
              {archivedSeasonPlaceholder || <Trends seasonData={viewingSeasonData} />}
            </Suspense>
          </TabErrorBoundary>
        )}
        {activeTab === "calendar" && (
          <TabErrorBoundary>
            <Suspense fallback={<TabFallback />}>
              <Calendar seasonYear={viewingYear} />
            </Suspense>
          </TabErrorBoundary>
        )}
        {activeTab === "recap" && (
          <TabErrorBoundary>
            <Suspense fallback={<TabFallback />}>
              <DraftRecap seasonYear={viewingYear} isCommissioner={isCommissioner} />
            </Suspense>
          </TabErrorBoundary>
        )}
        {activeTab === "draft" && (
          <TabErrorBoundary>
            <Suspense fallback={<TabFallback />}>
              <DraftTool
                onFinalize={handleFinalize}
                isCommissioner={isCommissioner}
                commissionerEmail={commissionerSession?.user?.email || ""}
                memberId={memberId}
                currentSeasonYear={activeSeason?.year}
                currentSeasonMembers={activeSeason?.members}
                signedIn={!!commissionerSession}
                onSignIn={handleGoogleSignIn}
                pushSupported={pushSupported}
                pushEnabled={pushEnabled}
                onEnablePush={handlePushToggle}
                pushBusy={pushToggling}
              />
            </Suspense>
          </TabErrorBoundary>
        )}
        {activeTab === "settings" && (
          <TabErrorBoundary>
            <Suspense fallback={<TabFallback />}>
              <SeasonSettings
                seasonData={activeSeason}
                onSave={handleSettingsSave}
                isCommissioner={isCommissioner}
                commissionerEmail={commissionerSession?.user?.email || ""}
              />
            </Suspense>
          </TabErrorBoundary>
        )}
        {activeTab === "privacy" && (
          <TabErrorBoundary>
            <Suspense fallback={<TabFallback />}>
              <PrivacyPolicy />
            </Suspense>
          </TabErrorBoundary>
        )}
      </div>

      {/* ── Footer ── */}
      <div style={{ textAlign: "center", padding: "16px 8px 24px" }}>
        <button
          onClick={() => setActiveTab("privacy")}
          style={{
            background: "none", border: "none", color: theme.mut,
            fontSize: 11, cursor: "pointer", textDecoration: "underline",
          }}>
          Privacy Policy
        </button>
      </div>
      </AppShell>
    </div>
  );
}
