import { useState, useEffect, useRef } from "react";
import { Lock, Trophy } from "lucide-react";
import { CATEGORY_ORDER, CATEGORY_LABELS, SPORT_CATEGORIES } from "../constants/categories";
import { OLYMPIC_BONUS, olympicMedalNote } from "../constants/countries";
import { MEMBER_COLORS } from "../constants/members";
import { theme, cardStyle, inputStyle, buttonStyle, space, type as typeScale } from "../constants/theme";
import { track, EVENTS } from "../utils/analytics";
import { PAYWALL_TOLL_AMOUNT, PAYWALL_TOLL_CURRENCY } from "../constants/paywall";
import { storageGet, storageSet, STORAGE_KEYS, fetchCronHealth } from "../utils/storage";
import { CRON_JOBS, jobStaleness, unmatchedOwner, noneMatchedCategories, spellingUnmatched } from "../utils/cronHealth";
import { sendTestPush } from "../utils/push";
import { isUpcomingFilm } from "../utils/filmDates";
import { filmExclusionKey, isFilmExclusionKey } from "../utils/helpers";
import ScrollFadeEdges from "./ScrollFadeEdges";
import StatusCard from "./StatusCard";

// ─── Which type of category is this? ───
var FILM_CATS = ["Actor", "Actress"];
var MUSIC_CATS = ["Musician"];
var EVENT_CATS = ["Tennis", "Golf", "F1"];
var COUNTRY_CATS = ["Country"];
var STOCK_CATS = ["Stock"];

// The editable-field definitions for Musician's two independent
// sub-arrays — single source of truth for both the detail editor's
// render (where they used to be defined inline, separately, as
// `songFields`/`grammyFields`) and deleteDetailRow's lock reindex below.
// A field-level lock key never embeds which subArray it belongs to
// (unlike a row-level key) — only `<cat>|<owner>|d<idx>|<fieldKey>` —
// so the reindex uses these key NAMES to tell a songs-row field lock
// apart from a grammys-row field lock sharing the same index, rather
// than matching the shared `d<idx>|` prefix alone (which would also
// reindex/delete the OTHER subArray's field lock at that index, even
// though its own array never changed — Codex-caught, real).
var SONG_FIELDS = [
 { key: "title", label: "Song", type: "text" },
 { key: "weeks", label: "Weeks", type: "number" },
 { key: "numOneWeeks", label: "#1 Wks", type: "number" },
];
var GRAMMY_FIELDS = [
 { key: "category", label: "Category", type: "text" },
 { key: "result", label: "Result", type: "select", options: ["win", "nom"] },
 { key: "pts", label: "Pts", type: "number" },
];

function catType(cat) {
 if (SPORT_CATEGORIES.includes(cat)) return "sport";
 if (FILM_CATS.includes(cat)) return "film";
 if (MUSIC_CATS.includes(cat)) return "music";
 if (EVENT_CATS.includes(cat)) return "event";
 if (COUNTRY_CATS.includes(cat)) return "country";
 if (STOCK_CATS.includes(cat)) return "stock";
 return "sport";
}

// ─── Blank row templates when you click "+ Add" ───
function newDetailRow(type) {
 switch (type) {
  case "sport": return { round: "New Round", opponent: "TBD", result: "\u2014", series: "\u2014", pts: 0, note: "" };
  case "film": return { title: "New Film", date: "", bo: 0, rt: 0, score: 0, note: "" };
  case "music-song": return { title: "New Song", weeks: 0, numOneWeeks: 0, note: "" };
  case "music-grammy": return { category: "New Category", result: "nom", entry: "", pts: 0, note: "" };
  case "event": return { event: "New Event", result: "\u2014", opponent: "\u2014", score: "\u2014", pts: 0, note: "" };
  default: return {};
 }
}

// ─── Small lock/unlock button ───
function LockBtn({ locked, onToggle, size }) {
 if (!size) size = 11;
 return (
  <button onClick={function(e) { e.stopPropagation(); onToggle(); }}
   title={locked ? "Locked \u2014 cron won't overwrite this" : "Click to lock this field"}
   style={{
    background: locked ? "rgba(234,179,8,0.2)" : "rgba(100,116,139,0.1)",
    border: locked ? "1px solid rgba(234,179,8,0.5)" : "1px solid rgba(100,116,139,0.25)",
    borderRadius: 4, padding: locked ? "2px 6px" : "2px 8px", cursor: "pointer",
    fontSize: size, lineHeight: 1.3, color: locked ? "#eab308" : "#64748b",
    transition: "all 0.15s", flexShrink: 0, fontWeight: locked ? 400 : 600,
    letterSpacing: locked ? 0 : 0.3,
    display: "inline-flex", alignItems: "center", gap: locked ? 0 : 4,
   }}>
   {locked ? <Lock size={size} /> : <><Lock size={size} /> lock</>}
  </button>
 );
}

// Re-ranks one auto-ranked category (Actor, Actress, Musician, Stock) from
// its detail rows, mutating `newCats`/`newDetail` in place and pushing a
// line per base change onto `log`. Shared by applyChanges (after editing
// rows) and deleteDetailRow (removing a film or song changes the metric
// too), so both persist a base that matches the rows they persist.
var AUTO_RANK_CATS = ["Actor", "Actress", "Musician", "Stock", "Country"];
// A pick whose base the commissioner has locked keeps it: it still takes
// its place in the ranking, but its own base isn't rewritten, same as the
// crons treat a base lock.
export function rerankAutoCategory(newCats, newDetail, cat, log, locks) {
 var catArr = newCats[cat];
 var detArr = newDetail[cat];
 if (!catArr || !detArr) return;

 var memberMetrics = catArr.map(function (entry) {
  var d = detArr.find(function (x) { return x.owner === entry.owner; });
  var metric = 0;

  if (FILM_CATS.includes(cat) && d && d.films) {
   metric = d.films.reduce(function (s, f) { return s + (f.score || 0); }, 0);
  } else if (cat === 'Musician' && d && d.songs) {
   // Same as update-billboard.js: every chart week counts, each #1 week twice.
   metric = d.songs.reduce(function (s, sg) { return s + (Number(sg.weeks) || 0) + (Number(sg.numOneWeeks) || 0); }, 0);
  } else if (cat === 'Stock' && d) {
   metric = Number(d.pctChange) || 0;
  } else if (cat === 'Country') {
   // A country with no GDP figure ranks last, as in update-country.js.
   metric = d && d.gdp !== null && d.gdp !== undefined ? Number(d.gdp) : null;
  }

  return { owner: entry.owner, metric: metric, entry: entry, detail: d };
 });

 memberMetrics.sort(function (a, b) {
  if (a.metric === null && b.metric === null) return 0;
  if (a.metric === null) return 1;
  if (b.metric === null) return -1;
  return b.metric - a.metric;
 });

 // Ties split the points they jointly occupy, e.g. a 2-way tie for
 // 1st–2nd of 12 = (12+11)/2 = 11.5 each, the same rule every scoring
 // cron uses (assignBasePointsWithTiebreaker), so a Settings save and
 // the next cron run agree instead of flip-flopping a tied pick's base.
 var totalMembers = memberMetrics.length;
 var tiedBase = [];
 for (var ti = 0; ti < memberMetrics.length; ) {
  var tj = ti;
  while (tj < memberMetrics.length && memberMetrics[tj].metric === memberMetrics[ti].metric) tj++;
  var tieSum = 0;
  for (var tp = ti; tp < tj; tp++) tieSum += (totalMembers - tp);
  var tieAvg = Math.round((tieSum / (tj - ti)) * 100) / 100;
  for (var tq = ti; tq < tj; tq++) tiedBase[tq] = tieAvg;
  ti = tj;
 }
 for (var ri = 0; ri < memberMetrics.length; ri++) {
  var mm = memberMetrics[ri];
  var newBase = tiedBase[ri];
  var oldBase = mm.entry.base;
  // Country has one lock, on the GDP field, and update-country.js treats
  // it as guarding base too, so honor it the same way here.
  if (locks && (locks[cat + "|" + mm.owner + "|base"] || (cat === "Country" && locks["Country|" + mm.owner + "|gdp"]))) continue;
  if (oldBase !== newBase) {
   log.push(cat + ' \u2014 ' + mm.owner + ': base auto-recalculated ' + oldBase + ' \u2192 ' + newBase + ' (metric: ' + (mm.metric === null ? 'none' : Math.round(mm.metric * 100) / 100) + ')');
   mm.entry.base = newBase;
   mm.entry.total = newBase + (mm.entry.bonus || 0);
   if (mm.detail) {
    mm.detail.base = newBase;
    mm.detail.total = newBase + (mm.detail.bonus || 0);
   }
  }
 }
}
// ═══════════════════════════════════════════════════════════
// MAIN SETTINGS COMPONENT
// ═══════════════════════════════════════════════════════════
export default function SeasonSettings({ seasonData, onSave, isCommissioner, commissionerEmail }) {
 // ?settings=health (the link in a cron failure push) opens straight on
 // the Health tab; anything else starts on Scores as before.
 var _a = useState(function () {
  try { return new URLSearchParams(window.location.search).get("settings") === "health" ? "health" : "scores"; }
  catch (e) { return "scores"; }
 }), mode = _a[0], setMode = _a[1];
 var _b = useState(CATEGORY_ORDER[0]), editCat = _b[0], setEditCat = _b[1];
 var _c = useState({}), edits = _c[0], setEdits = _c[1];
 var _d = useState({}), swaps = _d[0], setSwaps = _d[1];
 var _e = useState({}), bonusNotes = _e[0], setBonusNotes = _e[1];
 var _f = useState({}), detailEdits = _f[0], setDetailEdits = _f[1];
 var _g = useState(false), saved = _g[0], setSaved = _g[1];
 var _h = useState([]), changelog = _h[0], setChangelog = _h[1];
 var _i = useState(window.innerWidth < 640), isMobile = _i[0], setIsMobile = _i[1];
 var _j = useState(null), expandedMember = _j[0], setExpandedMember = _j[1];
 var _k = useState(null), confirmDelete = _k[0], setConfirmDelete = _k[1];
 var _l = useState({}), paywallEdits = _l[0], setPaywallEdits = _l[1];
 var _m = useState(false), savedPaywall = _m[0], setSavedPaywall = _m[1];
 // Per-member test-push status, keyed by member id — "sending", a
 // result string to show, or absent. Local/ephemeral only, same as the
 // rest of this component's non-persisted UI state; nothing here is
 // saved with the season.
 var _n = useState({}), testPushStatus = _n[0], setTestPushStatus = _n[1];
 // Push tab: what the last game-day test found, per member (see handleSendTestPush).
 var _gdt = useState({}), gameDayTest = _gdt[0], setGameDayTest = _gdt[1];
 // Set whenever an onSave() call below rejects — App.jsx's
 // handleSettingsSave throws when the Supabase write itself failed
 // (network blip, RLS hiccup), as opposed to the commissioner-access
 // check, which can't fire from here since this whole component is
 // already gated on isCommissioner. Previously nothing here awaited or
 // caught onSave at all, so a failed write was invisible — the UI
 // already showed the change as saved, and it would silently revert on
 // the next reload with no error anyone ever saw. Shared across every
 // save action (locks, detail rows, buffered edits, paywalls) rather
 // than one per mode, since the failure mode and the fix are identical
 // regardless of which one triggered it.
 var _o = useState(""), saveError = _o[0], setSaveError = _o[1];
 // Settings → Health: null until first loaded; { missing } / { error } /
 // { byJob } from fetchCronHealth(). Re-fetched each time the tab opens.
 var _p = useState(null), health = _p[0], setHealth = _p[1];
 var _q = useState(false), healthLoading = _q[0], setHealthLoading = _q[1];
 var pillsRef = useRef(null);
 // Guards the persist effect below against writing a PREVIOUS season's
 // still-in-memory changelog under a NEW season's storage key. Holds the
 // year whose cache load has actually settled; the persist effect only
 // runs once this matches the year currently being edited.
 var loadedChangelogYearRef = useRef(null);

 useEffect(function () {
  if (mode !== "health" || !isCommissioner) return undefined;
  var cancelled = false;
  setHealthLoading(true);
  fetchCronHealth(CRON_JOBS.map(function (j) { return j.job; })).then(function (result) {
   if (cancelled) return;
   setHealth(result);
   setHealthLoading(false);
  });
  return function () { cancelled = true; };
 }, [mode, isCommissioner]);

 useEffect(function () {
  var onResize = function () { setIsMobile(window.innerWidth < 640); };
  window.addEventListener("resize", onResize);
  return function () { window.removeEventListener("resize", onResize); };
 }, []);

 // Change log used to be useState([]) only — gone on refresh, which is a
 // real risk for the one tool whose job is manually correcting scores.
 // Persist it per season so "what did I just change" survives a reload.
 var seasonYearForLog = seasonData && seasonData.year;
 useEffect(function () {
  if (!seasonYearForLog) return;
  var cancelled = false;
  // Reset immediately so a season switch (e.g. the active season changing
  // out from under a still-mounted Settings tab after a finalize
  // elsewhere) never leaves the PREVIOUS year's entries on screen — or,
  // worse, has the persist effect below write them under the NEW year's
  // key — while this year's own cache load is still in flight.
  loadedChangelogYearRef.current = null;
  setChangelog([]);
  storageGet(STORAGE_KEYS.SETTINGS_CHANGELOG_PREFIX + "-" + seasonYearForLog).then(function (r) {
   if (cancelled) return;
   try {
    var cached = (r && r.value) ? JSON.parse(r.value) : null;
    if (Array.isArray(cached) && cached.length > 0) setChangelog(cached);
   } catch (e) { console.error("SeasonSettings: failed to parse cached changelog:", e); }
   loadedChangelogYearRef.current = seasonYearForLog;
  }).catch(function (e) {
   console.error("SeasonSettings: failed to load cached changelog:", e);
   if (!cancelled) loadedChangelogYearRef.current = seasonYearForLog;
  });
  return function () { cancelled = true; };
 }, [seasonYearForLog]);

 useEffect(function () {
  if (!seasonYearForLog) return;
  // Don't persist until this year's own cache load has settled — otherwise
  // this can fire, on the same render pass a season switch lands, with the
  // previous year's changelog still sitting in state and write it under
  // the new year's key.
  if (loadedChangelogYearRef.current !== seasonYearForLog) return;
  storageSet(STORAGE_KEYS.SETTINGS_CHANGELOG_PREFIX + "-" + seasonYearForLog, JSON.stringify(changelog)).catch(function () {});
 }, [changelog, seasonYearForLog]);

 if (!seasonData) {
  return <StatusCard icon={Trophy} title="No active season to edit." />;
 }

 var cats = seasonData.categories || {};
 var detail = seasonData.detailedData || {};
 var members = seasonData.members || [];
 var locks = seasonData.locks || {};

 // ─── Score editing (base/bonus) ───
 function getEditVal(cat, owner, field) {
  var key = cat + "|" + owner + "|" + field;
  if (edits[key] !== undefined) return edits[key];
  var entry = (cats[cat] || []).find(function (x) { return x.owner === owner; });
  return entry ? entry[field] : 0;
 }
 function setEditVal(cat, owner, field, val) {
  setEdits(function (prev) {
   var n = Object.assign({}, prev);
   n[cat + "|" + owner + "|" + field] = val;
   return n;
  });
  setSaved(false);
 }

 // ─── Pick swaps ───
 function getSwapVal(cat, owner) {
  var key = cat + "|" + owner;
  if (swaps[key] !== undefined) return swaps[key];
  var entry = (cats[cat] || []).find(function (x) { return x.owner === owner; });
  return entry ? entry.pick : "";
 }
 function setSwapVal(cat, owner, val) {
  setSwaps(function (prev) {
   var n = Object.assign({}, prev);
   n[cat + "|" + owner] = val;
   return n;
  });
  setSaved(false);
 }

 // ─── Bonus notes ───
 function getBonusNote(cat, owner) {
  var key = cat + "|" + owner;
  if (bonusNotes[key] !== undefined) return bonusNotes[key];
  var entry = (detail[cat] || []).find(function (x) { return x.owner === owner; });
  return entry && entry.bonusNote ? entry.bonusNote : "";
 }
 function setBonusNoteVal(cat, owner, val) {
  setBonusNotes(function (prev) {
   var n = Object.assign({}, prev);
   n[cat + "|" + owner] = val;
   return n;
  });
  setSaved(false);
 }

 // ─── Detail field editing ───
 function getDetailEdit(cat, owner, idx, field, subArray) {
  var key = cat + "|" + owner + "|" + (subArray || "main") + "|" + idx + "|" + field;
  if (detailEdits[key] !== undefined) return detailEdits[key];
  var ct = catType(cat);
  var d = (detail[cat] || []).find(function (x) { return x.owner === owner; });
  if (!d) return "";
  var arr;
  if (subArray === "grammys") arr = d.grammys || [];
  else if (subArray === "songs") arr = d.songs || [];
  else if (ct === "sport") arr = d.rounds || [];
  else if (ct === "film") arr = d.films || [];
  else if (ct === "event") arr = d.majors || [];
  else return "";
  return arr[idx] ? arr[idx][field] : "";
 }
 function setDetailEditVal(cat, owner, idx, field, val, subArray) {
  var key = cat + "|" + owner + "|" + (subArray || "main") + "|" + idx + "|" + field;
  setDetailEdits(function (prev) {
   var n = Object.assign({}, prev);
   n[key] = val;
   return n;
  });
  setSaved(false);
 }

 // ─── Lock toggle ───
 function isLocked(key) { return !!locks[key]; }
 // Every onSave() call in this file now passes a (prevSeason) => newSeason
 // updater, not an already-computed object — App.jsx's handleSettingsSave
 // applies it inside setActiveSeason's own functional form, so it always
 // runs against the real current state. This function (and
 // addDetailRow/deleteDetailRow/applyPaywallChanges/applyChanges below)
 // used to clone the `seasonData` PROP directly — fine in isolation, but
 // that prop is only as fresh as the last completed render. Two of these
 // firing back-to-back (a fast double-click, or two separate instant-
 // save actions anywhere in Settings landing in the same tick, before a
 // re-render delivers the first one's result back down as a new prop)
 // used to both clone from the SAME stale season, so the second save
 // silently discarded whichever change wasn't the last one applied —
 // not necessarily the one the commissioner actually intended to keep.
 //
 // The updater function runs synchronously as part of the onSave() call
 // (setActiveSeason's updater argument is invoked immediately, not
 // deferred — only the resulting re-render is) — so a value computed
 // inside it (like `nowLocked` here) is already set by the time onSave()
 // returns its pending promise, safe to read right after without
 // waiting on that promise. Reused the same way in deleteDetailRow below.
 function toggleLock(key) {
  var nowLocked;
  var promise = onSave(function (prevSeason) {
   var newSeason = JSON.parse(JSON.stringify(prevSeason));
   if (!newSeason.locks) newSeason.locks = {};
   nowLocked = !newSeason.locks[key];
   if (newSeason.locks[key]) {
    delete newSeason.locks[key];
   } else {
    newSeason.locks[key] = { at: new Date().toISOString(), by: "commissioner" };
   }
   return newSeason;
  });
  track(EVENTS.LOCK_TOGGLED, { category: editCat, field_key: key, is_locked: nowLocked });
  promise.then(function () { setSaveError(""); }).catch(function (err) {
   setSaveError(err && err.message ? err.message : "Failed to save — try again.");
  });
 }

 // ─── Paywall settings (per member) ───
 var paywalls = seasonData.paywalls || {};
 function getPaywallVal(memberId, field) {
  var key = memberId + "|" + field;
  if (paywallEdits[key] !== undefined) return paywallEdits[key];
  var entry = paywalls[memberId];
  if (field === "enabled") return !!(entry && entry.enabled);
  return (entry && entry.message) || "";
 }
 function setPaywallVal(memberId, field, val) {
  setPaywallEdits(function (prev) {
   var n = Object.assign({}, prev);
   n[memberId + "|" + field] = val;
   return n;
  });
  setSavedPaywall(false);
 }
 function applyPaywallChanges() {
  var log = [];
  var promise = onSave(function (prevSeason) {
   var newSeason = JSON.parse(JSON.stringify(prevSeason));
   if (!newSeason.paywalls) newSeason.paywalls = {};
   var touchedMembers = {};
   Object.keys(paywallEdits).forEach(function (key) {
    var sep = key.lastIndexOf("|");
    touchedMembers[key.slice(0, sep)] = true;
   });
   Object.keys(touchedMembers).forEach(function (memberId) {
    var member = members.find(function (m) { return m.id === memberId; });
    var memberName = member ? member.name : memberId;
    var existing = newSeason.paywalls[memberId] || { enabled: false, message: "" };
    var newEnabled = getPaywallVal(memberId, "enabled");
    var newMessage = getPaywallVal(memberId, "message");
    if (!!existing.enabled !== !!newEnabled) {
     log.push("Paywall — " + memberName + ": " + (newEnabled ? "turned ON" : "turned OFF"));
    }
    if ((existing.message || "") !== newMessage) {
     log.push("Paywall — " + memberName + ': message "' + (existing.message || "") + '" → "' + newMessage + '"');
    }
    newSeason.paywalls[memberId] = {
     enabled: !!newEnabled,
     message: newMessage,
     updatedAt: new Date().toISOString(),
    };
   });
   // Returning `prevSeason` itself when nothing actually changed lets
   // App.jsx's handleSettingsSave detect the no-op by reference and skip
   // the cache write + Supabase round-trips entirely — same reasoning as
   // applyChanges()'s identical check above.
   return log.length === 0 ? prevSeason : newSeason;
  });
  // `log` is populated synchronously inside the updater above — see
  // toggleLock's comment on why that's safe to read right here, before
  // the returned promise resolves.
  if (log.length === 0) { setSavedPaywall(true); return; }
  track(EVENTS.SETTINGS_CHANGES_SAVED, { mode: "paywall", changes_count: log.length });
  setChangelog(function (prev) { return log.concat(prev); });
  setSavedPaywall(true);
  setPaywallEdits({});
  promise.then(function () { setSaveError(""); }).catch(function (err) {
   setSaveError(err && err.message ? err.message : "Failed to save — try again.");
  });
 }

 // ─── Push tab: send one test push to a single member ───
 // kind "game-day" sends that member today's game-day push for real (the
 // same lines the 11am run would send) and keeps a summary of today's run.
 async function handleSendTestPush(memberId, kind) {
  var key = kind ? memberId + ":" + kind : memberId;
  setTestPushStatus(function (prev) { return Object.assign({}, prev, { [key]: "sending" }); });
  var result = await sendTestPush(memberId, kind);
  if (kind === "game-day") {
   setGameDayTest(function (prev) { return Object.assign({}, prev, { [memberId]: result.ok ? result.gameDay : null }); });
  }
  var label;
  if (!result.ok) {
   label = result.reason === "not_signed_in" ? "Not signed in" : "Failed: " + result.reason;
  } else if (result.sent > 0) {
   label = "Sent (" + result.sent + " device" + (result.sent === 1 ? "" : "s") + ")";
  } else if (result.failed > 0) {
   // Codex-caught, real: sent:0 doesn't mean "no subscription" by
   // itself — a subscribed device whose actual delivery failed (bad
   // VAPID config, push service error, etc.) ALSO lands here, and
   // conflating the two would send the commissioner chasing "tell them
   // to enable push" when the real problem is push delivery itself.
   label = "Delivery failed (" + result.failed + " device" + (result.failed === 1 ? "" : "s") + " subscribed, but push didn't go through)";
  } else if (result.reason === "not_configured") {
   // Codex-caught, real (round 2): sent:0/failed:0 ALSO happens when
   // the server's own push setup is broken (missing VAPID keys) or the
   // subscription lookup itself failed — sendPush() (api/_lib/push.js)
   // now tells these apart from a genuine "no subscription" via this
   // reason field, so surface them as their own distinct message
   // instead of folding them into "no active subscription" too.
   label = "Push isn't configured on the server (missing VAPID keys)";
  } else if (result.reason === "lookup_failed") {
   label = "Couldn't check subscriptions — try again";
  } else {
   label = "No active subscription for this member";
  }
  setTestPushStatus(function (prev) { return Object.assign({}, prev, { [key]: label }); });
 }

 // One line on what today's game-day run would do, under the member's row.
 function gameDaySummary(gd) {
  if (!gd) return "";
  var parts = [];
  if (gd.skipped && gd.skipped !== "no_games_today") {
   parts.push("Today's run sends nothing: " + gd.body.replace(/^No game-day push for you today: /, "").replace(/\.$/, ""));
  } else {
   parts.push("Today's run reaches " + gd.members + " member" + (gd.members === 1 ? "" : "s"));
  }
  if (gd.failedReads && gd.failedReads.length) parts.push("couldn't read " + gd.failedReads.join(", "));
  var head = parts.join("; ") + ".";
  return gd.hasGames ? head + " Pushed: \u201c" + gd.title + "\u201d " + gd.body : head + " This member gets no game-day push today, so a short note went out instead.";
 }

 // ─── Add a detail row ───
 function addDetailRow(cat, owner, subArray) {
  var ct = catType(cat);
  // Guard stays against the (effectively static — members/categories
  // don't change concurrently with Settings edits) outer `seasonData`;
  // only the actual mutation below needs to run against the freshest
  // state, so it's the only part inside the updater. See toggleLock's
  // comment above for why cloning `seasonData` directly used to lose a
  // concurrent save.
  var dCheck = (seasonData.detailedData[cat] || []).find(function (x) { return x.owner === owner; });
  if (!dCheck) return;
  var promise = onSave(function (prevSeason) {
   var newSeason = JSON.parse(JSON.stringify(prevSeason));
   var d = (newSeason.detailedData[cat] || []).find(function (x) { return x.owner === owner; });
   if (!d) return newSeason;
   if (ct === "sport") { d.rounds = d.rounds || []; d.rounds.push(newDetailRow("sport")); }
   else if (ct === "film") { d.films = d.films || []; d.films.push(newDetailRow("film")); }
   else if (ct === "music" && subArray === "songs") { d.songs = d.songs || []; d.songs.push(newDetailRow("music-song")); }
   else if (ct === "music" && subArray === "grammys") { d.grammys = d.grammys || []; d.grammys.push(newDetailRow("music-grammy")); }
   else if (ct === "event") { d.majors = d.majors || []; d.majors.push(newDetailRow("event")); }
   return newSeason;
  });
  setChangelog(function (prev) { return [cat + " — " + owner + ": added new " + (subArray || ct) + " row"].concat(prev); });
  track(EVENTS.DETAIL_ROW_ADDED, { category: cat, row_type: subArray || ct });
  promise.then(function () { setSaveError(""); }).catch(function (err) {
   setSaveError(err && err.message ? err.message : "Failed to save — try again.");
  });
 }

 // ─── Delete a detail row ───
 function deleteDetailRow(cat, owner, idx, subArray) {
  var ct = catType(cat);
  var label = null;
  var promise = onSave(function (prevSeason) {
   var newSeason = JSON.parse(JSON.stringify(prevSeason));
   var d = (newSeason.detailedData[cat] || []).find(function (x) { return x.owner === owner; });
   if (!d) return newSeason;
   var arr;
   if (subArray === "grammys") arr = d.grammys;
   else if (subArray === "songs") arr = d.songs;
   else if (ct === "sport") arr = d.rounds;
   else if (ct === "film") arr = d.films;
   else if (ct === "event") arr = d.majors;
   if (!arr || !arr[idx]) return newSeason;

   var removed = arr[idx];
   label = removed.title || removed.round || removed.event || removed.category || "row";
   arr.splice(idx, 1);
   if (AUTO_RANK_CATS.includes(cat)) rerankAutoCategory(newSeason.categories, newSeason.detailedData, cat, [], newSeason.locks);

   // Every lock on a row AFTER idx needs its own embedded index shifted
   // down by one to keep tracking the row it actually belongs to, now
   // that splice() moved it \u2014 a lock on row 2 must become a lock on row
   // 1 once row 1 is deleted and row 2 slides into its place. The
   // previous version only ever deleted the removed row's OWN lock(s),
   // leaving every later row's lock still keyed to its OLD index from
   // then on \u2014 silently protecting (or leaving unprotected) the WRONG
   // row, not a cosmetic bug: these keys are exactly what gates which
   // fields the scoring crons are allowed to overwrite. Row-level keys
   // embed `subArray` when present (see the rKey construction in
   // renderArrayEditor below) so they're matched and rewritten scoped to
   // it directly. Field-level keys never embed subArray in their own
   // format at all \u2014 only `cat|owner|d<idx>|<fieldKey>` \u2014 so for
   // Musician specifically (the one category with two independent
   // sub-arrays sharing this key shape) the field NAME is used to tell
   // which subArray a given field lock actually belongs to (SONG_FIELDS/
   // GRAMMY_FIELDS above \u2014 same definitions the Musician editor renders
   // from); a key matching the prefix but belonging to the OTHER
   // subArray is left alone entirely. Matching on the shared prefix
   // alone used to also reindex/delete the sibling subArray's field
   // lock at the same index, even though that array never changed
   // (Codex-caught, real).
   if (newSeason.locks) {
    var rowPrefix = (subArray ? (cat + "|" + owner + "|" + subArray) : (cat + "|" + owner)) + "|row";
    var fieldPrefix = cat + "|" + owner + "|d";
    var fieldKeysForThisSubArray = subArray === "songs" ? SONG_FIELDS.map(function (f) { return f.key; })
     : subArray === "grammys" ? GRAMMY_FIELDS.map(function (f) { return f.key; })
     : null; // no subArray split for this category \u2014 any field key matching the prefix is this row's
    var updatedLocks = {};
    Object.keys(newSeason.locks).forEach(function (k) {
     if (k.indexOf(rowPrefix) === 0 && /^\d+$/.test(k.slice(rowPrefix.length))) {
      var n = parseInt(k.slice(rowPrefix.length), 10);
      if (n === idx) return; // the deleted row's own lock
      updatedLocks[n > idx ? (rowPrefix + (n - 1)) : k] = newSeason.locks[k];
      return;
     }
     if (k.indexOf(fieldPrefix) === 0) {
      var afterPrefix = k.slice(fieldPrefix.length);
      var pipeIdx = afterPrefix.indexOf("|");
      if (pipeIdx > 0 && /^\d+$/.test(afterPrefix.slice(0, pipeIdx))) {
       var fn = parseInt(afterPrefix.slice(0, pipeIdx), 10);
       var fieldRest = afterPrefix.slice(pipeIdx); // leading "|" + fieldKey
       var fieldKeyName = fieldRest.slice(1);
       var belongsToThisSubArray = !fieldKeysForThisSubArray || fieldKeysForThisSubArray.indexOf(fieldKeyName) !== -1;
       if (belongsToThisSubArray) {
        if (fn === idx) return; // the deleted row's own field lock
        updatedLocks[fn > idx ? (fieldPrefix + (fn - 1) + fieldRest) : k] = newSeason.locks[k];
        return;
       }
       // Shares the prefix but belongs to the sibling subArray (e.g.
       // deleting a songs row while this key is a grammys field lock,
       // or vice versa) \u2014 that array didn't change, leave it untouched.
      }
     }
     updatedLocks[k] = newSeason.locks[k]; // unrelated lock \u2014 untouched
    });
    newSeason.locks = updatedLocks;
   }

   // A deleted film would otherwise come straight back: update-entertainment.js
   // rebuilds each pick's films from TMDB's credits. This entry tells it to
   // skip that title for this pick from now on (Locks tab → Restore undoes it).
   if (ct === "film" && removed.title && String(removed.title).trim()) {
    if (!newSeason.locks) newSeason.locks = {};
    newSeason.locks[filmExclusionKey(cat, owner, removed.title)] = { at: new Date().toISOString(), by: "commissioner", title: removed.title };
   }

   return newSeason;
  });
  // `label` is populated synchronously inside the updater above (stays
  // null if the row wasn't actually found, matching the original guard)
  // \u2014 see toggleLock's comment on why that's safe to read right here.
  if (label !== null) {
   setChangelog(function (prev) { return [cat + " \u2014 " + owner + ': deleted "' + label + '"'].concat(prev); });
   track(EVENTS.DETAIL_ROW_DELETED, { category: cat, row_type: subArray || ct });
  }
  promise.then(function () { setSaveError(""); }).catch(function (err) {
   setSaveError(err && err.message ? err.message : "Failed to save \u2014 try again.");
  });
  setConfirmDelete(null);
 }

 // ─── Save all pending edits ───
 function applyChanges() {
  var log = [];
  var promise = onSave(function (prevSeason) {
  var newSeason = JSON.parse(JSON.stringify(prevSeason));
  var newCats = newSeason.categories;
  var newDetail = newSeason.detailedData;

  // 1) Score edits (base/bonus)
  Object.keys(edits).forEach(function (key) {
   var parts = key.split("|");
   var cat = parts[0], owner = parts[1], field = parts[2];
   var newVal = parseFloat(edits[key]) || 0;
   var entry = (newCats[cat] || []).find(function (x) { return x.owner === owner; });
   if (entry) {
    var oldVal = entry[field];
    if (oldVal !== newVal) {
     log.push(cat + " \u2014 " + owner + ": " + field + " " + oldVal + " \u2192 " + newVal);
     entry[field] = newVal;
     entry.total = entry.base + (entry.bonus || 0);
    }
   }
   var detArr = newDetail[cat];
   if (detArr) {
    var dd = detArr.find(function (x) { return x.owner === owner; });
    if (dd) { dd[field] = newVal; dd.total = dd.base + (dd.bonus || 0); }
   }
  });

  // 2) Bonus notes
  Object.keys(bonusNotes).forEach(function (key) {
   var parts = key.split("|");
   var cat = parts[0], owner = parts[1];
   var newNote = bonusNotes[key];
   var detArr = newDetail[cat];
   if (detArr) {
    var dd = detArr.find(function (x) { return x.owner === owner; });
    if (dd) {
     var oldNote = dd.bonusNote || "";
     if (oldNote !== newNote) {
      log.push(cat + " \u2014 " + owner + ': bonusNote "' + oldNote + '" \u2192 "' + newNote + '"');
      dd.bonusNote = newNote;
     }
    }
   }
  });

  // 3) Detail field edits
  var rerankCats = {};
  var olympicsTouched = [];
  Object.keys(detailEdits).forEach(function (key) {
   var parts = key.split("|");
   var cat = parts[0], owner = parts[1], subArray = parts[2], idxStr = parts[3], field = parts[4];
   var idx = parseInt(idxStr);
   var newVal = detailEdits[key];
   var d = (newDetail[cat] || []).find(function (x) { return x.owner === owner; });
   if (!d) return;
   var ct = catType(cat);
   // Country (GDP %, Olympic medals/rank) and Stock (open/close price) are
   // single fields per pick, not rows in a list. These edits used to fall
   // through the array lookup below and be silently dropped, even locally.
   if (ct === "country" || ct === "stock") {
    var numVal = parseFloat(newVal);
    if (isNaN(numVal)) numVal = 0;
    if (ct === "country" && field === "gdp") {
     if (Number(d.gdp) !== numVal) {
      log.push(cat + " \u2014 " + owner + ": GDP % " + d.gdp + " \u2192 " + numVal);
      d.gdp = numVal;
      rerankCats[cat] = true;
     }
    } else if (ct === "country" && ["gold", "silver", "bronze", "rank"].indexOf(field) !== -1) {
     d.olympics = d.olympics || { rank: null, gold: 0, silver: 0, bronze: 0, total: 0, pts: 0, note: "" };
     var oVal = field === "rank" ? (String(newVal).trim() === "" ? null : (parseInt(newVal, 10) || null)) : (parseInt(newVal, 10) || 0);
     if (d.olympics[field] !== oVal) {
      log.push(cat + " \u2014 " + owner + ": Olympics " + field + " " + d.olympics[field] + " \u2192 " + oVal);
      d.olympics[field] = oVal;
      olympicsTouched.push(d);
     }
    } else if (ct === "stock" && (field === "openPrice" || field === "closePrice")) {
     if (Number(d[field]) !== numVal) {
      log.push(cat + " \u2014 " + owner + ": " + (field === "openPrice" ? "open" : "close") + " $" + d[field] + " \u2192 $" + numVal);
      d[field] = numVal;
      // Same formula as update-stocks.js.
      d.pctChange = Number(d.openPrice) > 0 ? ((Number(d.closePrice) - Number(d.openPrice)) / Number(d.openPrice)) * 100 : 0;
      rerankCats[cat] = true;
     }
    }
    return;
   }
   var arr;
   if (subArray === "grammys") arr = d.grammys;
   else if (subArray === "songs") arr = d.songs;
   else if (ct === "sport") arr = d.rounds;
   else if (ct === "film") arr = d.films;
   else if (ct === "event") arr = d.majors;
   if (arr && arr[idx]) {
    var oldVal = arr[idx][field];
    var parsed = (typeof oldVal === "number") ? (parseFloat(newVal) || 0) : newVal;
    if (oldVal !== parsed) {
     var label = arr[idx].title || arr[idx].round || arr[idx].event || arr[idx].category || "row " + idx;
     log.push(cat + " \u2014 " + owner + " \u2014 " + label + ": " + field + ' "' + oldVal + '" \u2192 "' + parsed + '"');
     arr[idx][field] = parsed;
    }
   }
  });

  // 3b) Olympic medal edits: total, points, note and bonus follow the same
  // rules as update-country.js (shared OLYMPIC_BONUS / olympicMedalNote).
  olympicsTouched.forEach(function (d) {
   var o = d.olympics;
   o.total = (Number(o.gold) || 0) + (Number(o.silver) || 0) + (Number(o.bronze) || 0);
   o.pts = OLYMPIC_BONUS[o.rank] || 0;
   o.note = olympicMedalNote(o.rank, o.total);
   var entry = (newCats.Country || []).find(function (x) { return x.owner === d.owner; });
   if (entry && entry.bonus !== o.pts) {
    log.push("Country \u2014 " + d.owner + ": bonus " + entry.bonus + " \u2192 " + o.pts + " (Olympics)");
    entry.bonus = o.pts;
    entry.total = (entry.base || 0) + o.pts;
   }
   d.bonus = o.pts;
   d.total = (d.base || 0) + o.pts;
   d.bonusNote = o.pts > 0 ? o.note : "";
  });

  // 4) Recalculate film scores after edits
  CATEGORY_ORDER.forEach(function (cat) {
   if (!FILM_CATS.includes(cat)) return;
   var detArr = newDetail[cat];
   if (!detArr) return;
   detArr.forEach(function (d) {
    if (d.films) {
     d.films.forEach(function (f) { f.score = (f.bo || 0) * ((f.rt || 0) / 100); });
     d.totalScore = d.films.reduce(function (s, f) { return s + f.score; }, 0);
    }
   });
  });

  // 4b) Auto-recalculate base rankings for Actor, Actress, Musician, Stock
  // Only for a category whose detail rows were edited in THIS save. This
  // used to re-rank all four on every save, which was harmless while
  // Settings edits never left the browser, but saves now persist
  // (src/utils/seasonEdits.js), and re-ranking an untouched category
  // would rewrite its real base scores as a side effect of, say, an NFL
  // bonus edit.
  // Country and Stock re-rank only when GDP or a price actually changed
  // (rerankCats, set above), not on an Olympics-only edit.
  var editedCats = Object.assign({}, rerankCats);
  Object.keys(detailEdits).forEach(function (key) {
   var c = key.split("|")[0];
   if (c !== "Country" && c !== "Stock") editedCats[c] = true;
  });
  var autoRankCats = AUTO_RANK_CATS.filter(function (c) { return editedCats[c]; });
  autoRankCats.forEach(function (cat) { rerankAutoCategory(newCats, newDetail, cat, log, newSeason.locks); });

  // 5) Pick swaps
  Object.keys(swaps).forEach(function (key) {
   var parts = key.split("|");
   var cat = parts[0], owner = parts[1];
   var newPick = swaps[key];
   var entry = (newCats[cat] || []).find(function (x) { return x.owner === owner; });
   if (entry && entry.pick !== newPick && newPick.trim()) {
    log.push(cat + " \u2014 " + owner + ': pick "' + entry.pick + '" \u2192 "' + newPick + '"');
    entry.pick = newPick;
    var detArr = newDetail[cat];
    if (detArr) {
     var dd = detArr.find(function (x) { return x.owner === owner; });
     if (dd) dd.pick = newPick;
    }
   }
  });

  // Returning `prevSeason` itself (not a content-identical clone) when
  // nothing actually changed lets App.jsx's handleSettingsSave detect
  // the no-op by reference and skip the cache write + Supabase
  // round-trips entirely — same short-circuit the pre-refactor code had
  // by checking log.length before ever calling onSave at all; now that
  // the mutation has to run inside the updater to see fresh state, the
  // check has to happen here instead, at the only point both the result
  // and `log.length` are known.
  return log.length === 0 ? prevSeason : newSeason;
  });
  // `log` is populated synchronously inside the updater above — see
  // toggleLock's comment on why that's safe to read right here, before
  // the returned promise resolves.
  if (log.length === 0) { setSaved(true); return; }
  track(EVENTS.SETTINGS_CHANGES_SAVED, { mode: mode, changes_count: log.length });
  setChangelog(function (prev) { return log.concat(prev); });
  setSaved(true);
  setEdits({});
  setSwaps({});
  setBonusNotes({});
  setDetailEdits({});
  promise.then(function () { setSaveError(""); }).catch(function (err) {
   setSaveError(err && err.message ? err.message : "Failed to save — try again.");
  });
 }

 // ═══ COMMISSIONER GATE ═══
 // Real season content above the gate, not just a bare sign-in prompt —
 // this screen used to be nothing but "Commissioner Access Required" for
 // every signed-out visitor: a dead-end screen with nothing on it for a
 // crawler, a link preview, or a curious league member (first flagged by
 // an AdSense review, which named login pages as no-content screens).
 // Deliberately limited to the season's
 // own identity fields (year/name/member count) rather than attempting a
 // read-only summary of locks/paywalls here — `locks` below is keyed by a
 // non-trivial per-field/per-row scheme (see isLocked() and the splice
 // logic further down this file), and getting a "what's locked" summary
 // subtly wrong in a tool this league actually relies on for scoring
 // corrections is worse than not showing it.
 if (!isCommissioner) {
  return (
   <StatusCard icon={Lock} iconSize={44} headingLevel={3} maxWidth={500} title="Commissioner Access Required"
    footer={<>
     <div style={{ ...inputStyle, marginBottom: space.sm, opacity: 0.7 }}>
      {commissionerEmail ? commissionerEmail : "No commissioner session detected"}
     </div>
     <button disabled style={{ ...buttonStyle(theme.srf), width: "100%", opacity: 0.6, cursor: "default" }}>Awaiting Commissioner Sign-In</button>
    </>}>
    {seasonData && seasonData.year && (
     <p style={{ margin: "0 0 10px", color: theme.txt }}>
      {(seasonData.name || "Fantasy Life") + " — " + seasonData.year}
      {typeof seasonData.memberCount === "number" && seasonData.memberCount > 0
       ? ", " + seasonData.memberCount + " members"
       : ""}
      .
     </p>
    )}
    Sign in with Google from the header (visible on Draft or here) using your commissioner account to unlock scoring controls, locks, and corrections.
   </StatusCard>
  );
 }

 var catEntries = (cats[editCat] || []).sort(function (a, b) { return a.owner.localeCompare(b.owner); });
 var ct = catType(editCat);

 // ─── Which fields to show when editing detail rows ───
 function getDetailFields() {
  switch (ct) {
   case "sport": return [
    { key: "round", label: "Round", type: "text" },
    { key: "opponent", label: "Opp", type: "text" },
    { key: "result", label: "Result", type: "select", options: ["Won", "Lost", "\u2014"] },
    { key: "series", label: "Score", type: "text" },
    { key: "pts", label: "Pts", type: "number" },
    { key: "note", label: "Note", type: "text" },
   ];
   case "film": return [
    { key: "title", label: "Title", type: "text" },
    { key: "date", label: "Date", type: "text" },
    { key: "bo", label: "BO ($M)", type: "number" },
    { key: "rt", label: "RT %", type: "number" },
    { key: "note", label: "Note", type: "text" },
   ];
   case "event": return [
    { key: "event", label: "Event", type: "text" },
    { key: "result", label: "Result", type: "text" },
    { key: "opponent", label: "Opponent", type: "text" },
    { key: "score", label: "Score", type: "text" },
    { key: "pts", label: "Pts", type: "number" },
    { key: "note", label: "Note", type: "text" },
   ];
   default: return [];
  }
 }

 // ─── Renders the detail editor for one member (sport/film/event) ───
 function renderArrayEditor(entry, arr, fields, addLabel, subArray) {
  var owner = entry.owner;
  return (
   <div style={{ padding: `${space.sm}px 0` }}>
    {arr.length === 0 && <div style={{ padding: space.sm, color: theme.dim, fontSize: typeScale.sm }}>No entries yet.</div>}
    {arr.map(function (row, idx) {
     var rKey = subArray
      ? editCat + "|" + owner + "|" + subArray + "|row" + idx
      : editCat + "|" + owner + "|row" + idx;
     var rowLocked = isLocked(rKey);
     var deleteKey = subArray
      ? editCat + "|" + owner + "|" + subArray + "|" + idx
      : editCat + "|" + owner + "|" + idx;
     return (
      <div key={idx} style={{
       padding: `${space.sm}px ${space.sm}px`, marginBottom: space.xs, borderRadius: 8,
       background: rowLocked ? "rgba(234,179,8,0.06)" : "rgba(51,65,85,0.2)",
       border: "1px solid " + (rowLocked ? "rgba(234,179,8,0.3)" : theme.bdr),
      }}>
       <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: space.sm }}>
        <span style={{ fontSize: typeScale.sm, fontWeight: 700, color: theme.txt }}>
         {row.round || row.title || row.event || row.category || "Row " + (idx + 1)}
         {catType(editCat) === "film" && isUpcomingFilm(row) && (
          <span style={{ marginLeft: space.sm, fontSize: 10, fontWeight: 600, color: "#60a5fa" }}>Upcoming</span>
         )}
        </span>
        <div style={{ display: "flex", gap: space.xs, alignItems: "center" }}>
         <LockBtn locked={rowLocked} onToggle={function () { toggleLock(rKey); }} size={10} />
         <button onClick={function () { setConfirmDelete(deleteKey); }}
          style={{ background: "rgba(239,68,68,0.1)", border: "1px solid rgba(239,68,68,0.3)",
           borderRadius: 4, padding: `${space.xs}px ${space.sm}px`, fontSize: 10, color: "#ef4444", cursor: "pointer" }}>
          {"\u2715"} Delete
         </button>
        </div>
       </div>
       {confirmDelete === deleteKey && (
        <div style={{ padding: `${space.sm}px ${space.sm}px`, marginBottom: space.sm, borderRadius: 6,
         background: "rgba(239,68,68,0.1)", border: "1px solid rgba(239,68,68,0.3)",
         display: "flex", gap: space.sm, alignItems: "center", fontSize: typeScale.sm }}>
         <span style={{ color: "#fca5a5" }}>
          {catType(editCat) === "film" ? "Delete this film? The scoring update won't add it back (undo under Locks)." : "Delete this row?"}
         </span>
         <button onClick={function () { deleteDetailRow(editCat, owner, idx, subArray); }}
          style={{ background: "#ef4444", border: "none", borderRadius: 4,
           padding: `${space.xs}px ${space.sm}px`, fontSize: 10, color: "#fff", cursor: "pointer", fontWeight: 700 }}>
          Yes, delete
         </button>
         <button onClick={function () { setConfirmDelete(null); }}
          style={{ background: theme.srf, border: "1px solid " + theme.bdr, borderRadius: 4,
           padding: `${space.xs}px ${space.sm}px`, fontSize: 10, color: theme.txt, cursor: "pointer" }}>
          Cancel
         </button>
        </div>
       )}
       <div style={{
        display: "grid",
        gridTemplateColumns: isMobile ? "1fr 1fr" : "repeat(" + Math.min(fields.length, 4) + ", 1fr)",
        gap: space.sm,
       }}>
        {fields.map(function (f) {
         var fKey = editCat + "|" + owner + "|d" + idx + "|" + f.key;
         var fLocked = isLocked(fKey);
         var val = getDetailEdit(editCat, owner, idx, f.key, subArray);
         return (
          <div key={f.key}>
           <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: space.xs }}>
            <label style={{ fontSize: 9, color: theme.dim }}>{f.label}</label>
            <LockBtn locked={fLocked} onToggle={function () { toggleLock(fKey); }} size={9} />
           </div>
           {f.type === "select" ? (
            <select value={val}
             onChange={function (e) { setDetailEditVal(editCat, owner, idx, f.key, e.target.value, subArray); }}
             style={{ ...inputStyle, padding: `${space.xs}px ${space.sm}px`, fontSize: typeScale.sm }}>
             {f.options.map(function (o) { return <option key={o} value={o}>{o}</option>; })}
            </select>
           ) : (
            <input type={f.type === "number" ? "number" : "text"}
             value={val}
             onChange={function (e) { setDetailEditVal(editCat, owner, idx, f.key, e.target.value, subArray); }}
             style={{ ...inputStyle, padding: `${space.xs}px ${space.sm}px`, fontSize: typeScale.sm }} />
           )}
          </div>
         );
        })}
       </div>
      </div>
     );
    })}
    <button onClick={function () { addDetailRow(editCat, entry.owner, subArray); }}
     style={{ ...buttonStyle(theme.srf), width: "100%", marginTop: space.sm, padding: space.sm, fontSize: typeScale.sm,
      border: "1px dashed " + theme.bdr }}>
     + Add {addLabel}
    </button>
   </div>
  );
 }

 // ─── Renders detail editor for one member (dispatches by category type) ───
 function renderDetailEditor(entry) {
  var owner = entry.owner;
  var d = (detail[editCat] || []).find(function (x) { return x.owner === owner; });
  if (!d) return <div style={{ padding: space.sm, color: theme.dim, fontSize: typeScale.sm }}>No detail data available.</div>;

  if (ct === "sport") return renderArrayEditor(entry, d.rounds || [], getDetailFields(), "Round");
  if (ct === "film") return renderArrayEditor(entry, d.films || [], getDetailFields(), "Film");
  if (ct === "event") return renderArrayEditor(entry, d.majors || [], getDetailFields(), "Event");

  if (ct === "music") {
   var songFields = SONG_FIELDS;
   var grammyFields = GRAMMY_FIELDS;
   return (
    <div style={{ padding: `${space.sm}px 0` }}>
     <div style={{ fontSize: typeScale.sm, fontWeight: 700, color: theme.dim, marginBottom: space.xs }}>Billboard Songs</div>
     {renderArrayEditor(entry, d.songs || [], songFields, "Song", "songs")}
     <div style={{ fontSize: typeScale.sm, fontWeight: 700, color: theme.dim, marginBottom: space.xs, marginTop: space.md }}>Grammy Events</div>
     {renderArrayEditor(entry, d.grammys || [], grammyFields, "Grammy Event", "grammys")}
    </div>
   );
  }

  if (ct === "country") {
   var gdpKey = editCat + "|" + owner + "|gdp";
   return (
    <div style={{ padding: `${space.sm}px 0` }}>
     <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: space.sm, marginBottom: space.sm }}>
      <div>
       <div style={{ display: "flex", justifyContent: "space-between", marginBottom: space.xs }}>
        <label style={{ fontSize: 9, color: theme.dim }}>GDP %</label>
        <LockBtn locked={isLocked(gdpKey)} onToggle={function () { toggleLock(gdpKey); }} size={9} />
       </div>
       <input type="number" step="0.1"
        value={getDetailEdit(editCat, owner, 0, "gdp") || d.gdp || 0}
        onChange={function (e) { setDetailEditVal(editCat, owner, 0, "gdp", e.target.value); }}
        style={{ ...inputStyle, padding: `${space.xs}px ${space.sm}px`, fontSize: typeScale.sm }} />
      </div>
     </div>
     {d.olympics && (
      <div style={{ padding: space.sm, borderRadius: 6, background: "rgba(51,65,85,0.2)", border: "1px solid " + theme.bdr }}>
       <div style={{ fontSize: typeScale.xs, fontWeight: 700, color: theme.dim, marginBottom: space.xs }}>Olympic Medals</div>
       <div style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: space.xs }}>
        {["gold", "silver", "bronze", "rank"].map(function (f) {
         var oKey = editCat + "|" + owner + "|olympics." + f;
         return (
          <div key={f}>
           <div style={{ display: "flex", justifyContent: "space-between", marginBottom: space.xs }}>
            <label style={{ fontSize: 8, color: theme.dim }}>{f}</label>
            <LockBtn locked={isLocked(oKey)} onToggle={function () { toggleLock(oKey); }} size={8} />
           </div>
           <input type="number"
            value={getDetailEdit(editCat, owner, 0, f) || (d.olympics ? d.olympics[f] : 0) || 0}
            onChange={function (e) { setDetailEditVal(editCat, owner, 0, f, e.target.value); }}
            style={{ ...inputStyle, padding: `${space.xs}px`, fontSize: typeScale.xs }} />
          </div>
         );
        })}
       </div>
      </div>
     )}
    </div>
   );
  }

  if (ct === "stock") {
   return (
    <div style={{ padding: `${space.sm}px 0` }}>
     <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: space.sm }}>
      {["openPrice", "closePrice", "pctChange"].map(function (f) {
       var sKey = editCat + "|" + owner + "|" + f;
       if (f === "pctChange") {
        // Derived from open/close (same formula as update-stocks.js), so
        // it's shown, not edited; it updates as you type a price.
        var openV = parseFloat(getDetailEdit(editCat, owner, 0, "openPrice") || d.openPrice) || 0;
        var closeV = parseFloat(getDetailEdit(editCat, owner, 0, "closePrice") || d.closePrice) || 0;
        var pctV = openV > 0 ? ((closeV - openV) / openV) * 100 : 0;
        return (
         <div key={f}>
          <div style={{ marginBottom: space.xs }}>
           <label style={{ fontSize: 9, color: theme.dim }}>% Change</label>
          </div>
          <div style={{ ...inputStyle, padding: `${space.xs}px ${space.sm}px`, fontSize: typeScale.sm, opacity: 0.75 }}>
           {(pctV >= 0 ? "+" : "") + pctV.toFixed(2) + "%"}
          </div>
         </div>
        );
       }
       return (
        <div key={f}>
         <div style={{ display: "flex", justifyContent: "space-between", marginBottom: space.xs }}>
          <label style={{ fontSize: 9, color: theme.dim }}>
           {f === "openPrice" ? "Open $" : f === "closePrice" ? "Close $" : "% Change"}
          </label>
          <LockBtn locked={isLocked(sKey)} onToggle={function () { toggleLock(sKey); }} size={9} />
         </div>
         <input type="number" step="0.01"
          value={getDetailEdit(editCat, owner, 0, f) || d[f] || 0}
          onChange={function (e) { setDetailEditVal(editCat, owner, 0, f, e.target.value); }}
          style={{ ...inputStyle, padding: `${space.xs}px ${space.sm}px`, fontSize: typeScale.sm }} />
        </div>
       );
      })}
     </div>
    </div>
   );
  }

  return null;
 }

 // ─── Health tab ───
 function fmtRunTime(iso) {
  if (!iso) return "—";
  var d = new Date(iso);
  var mins = Math.round((Date.now() - d.getTime()) / 60000);
  var ago = mins < 60 ? mins + "m ago" : mins < 48 * 60 ? Math.round(mins / 60) + "h ago" : Math.round(mins / 1440) + "d ago";
  return d.toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) + " (" + ago + ")";
 }

 function renderHealth() {
  var intro = (
   <p style={{ color: theme.dim, fontSize: typeScale.sm, margin: `0 0 ${space.md}px` }}>
    Every scheduled data job and Refresh-button run, from the cron run log. "Stale" means a
    scheduled run should have succeeded since the last good one and didn't.
   </p>
  );
  if (!health || (healthLoading && !health.byJob)) {
   return (
    <div style={cardStyle}>
     <h3 style={{ margin: `0 0 ${space.xs}px`, fontSize: 16 }}>{"🩺"} Health</h3>
     {intro}
     <p style={{ color: theme.dim, fontSize: 13 }}>Loading…</p>
    </div>
   );
  }
  if (health.missing || health.error) {
   return (
    <div style={cardStyle}>
     <h3 style={{ margin: `0 0 ${space.xs}px`, fontSize: 16 }}>{"🩺"} Health</h3>
     <p style={{ color: theme.dim, fontSize: 13, margin: 0 }}>
      {health.missing
       ? "No run log yet. Run supabase/phase28_cron_runs.sql in the Supabase SQL editor; runs will show up here from the next cron run."
       : "Couldn't read the run log (" + health.error + "). If phase28_cron_runs.sql hasn't been run yet, run it in the Supabase SQL editor."}
     </p>
    </div>
   );
  }
  var now = new Date();
  var unmatched = [];
  var rows = CRON_JOBS.map(function (j) {
   var entry = health.byJob[j.job] || {};
   var last = entry.last, lastOk = entry.lastOk;
   var staleness = jobStaleness(j.schedule, lastOk && lastOk.started_at, now);
   spellingUnmatched(lastOk).forEach(function (u) {
    unmatched.push({ job: j.job, item: u });
   });
   var noneMatched = noneMatchedCategories(last);
   var badge, badgeColor;
   if (!last) { badge = "No runs yet"; badgeColor = theme.dim; }
   else if (!last.ok) { badge = staleness === "stale" ? "Failed · stale" : "Failed"; badgeColor = theme.red; }
   else if (staleness === "stale") { badge = "Stale"; badgeColor = theme.yel; }
   else if (noneMatched.length > 0) { badge = "Nothing matched"; badgeColor = theme.yel; }
   else { badge = "OK"; badgeColor = theme.grn; }
   return (
    <div key={j.job} style={{ padding: `${space.sm}px ${space.md}px`, borderRadius: 8, background: "rgba(51,65,85,0.2)",
     border: "1px solid " + theme.bdr, fontSize: 12 }}>
     <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: space.sm }}>
      <span style={{ fontWeight: 700, fontSize: typeScale.base, color: theme.txt }}>{j.label}</span>
      <span style={{ fontWeight: 700, fontSize: 11, color: badgeColor, flexShrink: 0 }}>{badge}</span>
     </div>
     <div style={{ color: theme.dim, marginTop: 2 }}>{j.job} · {j.cadence}</div>
     <div style={{ color: theme.dim, marginTop: 2 }}>
      Last run: {last ? fmtRunTime(last.started_at) + (last.trigger === "manual_refresh" ? " · Refresh" : "") : "—"}
     </div>
     <div style={{ color: theme.dim, marginTop: 2 }}>Last success: {lastOk ? fmtRunTime(lastOk.started_at) : "—"}</div>
     {last && !last.ok && last.error && (
      <div style={{ color: "#fca5a5", marginTop: 2, wordBreak: "break-word" }}>{last.error}</div>
     )}
     {noneMatched.length > 0 && (
      <div style={{ color: theme.yel, marginTop: 2, wordBreak: "break-word" }}>
       No {noneMatched.join(", ")} pick matched on the last run. When every pick fails at once the data
       source is usually down or changed, not misspelled; those picks weren't rescored from it.
      </div>
     )}
    </div>
   );
  });
  return (
   <div style={{ display: "flex", flexDirection: "column", gap: space.md }}>
    <div style={cardStyle}>
     <h3 style={{ margin: `0 0 ${space.xs}px`, fontSize: 16 }}>{"🩺"} Health</h3>
     {intro}
     <div style={{ display: "flex", flexDirection: "column", gap: space.sm }}>{rows}</div>
    </div>
    <div style={cardStyle}>
     <h3 style={{ margin: `0 0 ${space.xs}px`, fontSize: 16 }}>Unmatched picks</h3>
     <p style={{ color: theme.dim, fontSize: typeScale.sm, margin: `0 0 ${space.md}px` }}>
      Picks the latest successful run couldn't find in its data source, so they aren't being
      scored. Usually a spelling or name mismatch; fix the pick in Swap Picks. Musician doesn't
      report this (an artist with no chart weeks may just not have charted), and a category where
      no pick matched at all is shown on its job above instead.
     </p>
     {unmatched.length === 0 ? (
      <p style={{ color: theme.dim, fontSize: 13, margin: 0 }}>None.</p>
     ) : (
      <div style={{ display: "flex", flexDirection: "column", gap: space.xs }}>
       {unmatched.map(function (u, i) {
        var owner = unmatchedOwner(u.item, members, cats);
        return (
         <div key={i} style={{ padding: `${space.sm}px ${space.md}px`, borderRadius: 8, background: "rgba(51,65,85,0.2)",
          border: "1px solid " + theme.bdr, fontSize: 12, color: theme.txt, wordBreak: "break-word" }}>
          <b>{u.item.pick}</b> · {u.item.category}{owner ? " · " + owner : ""}
          <span style={{ color: theme.dim }}> · {u.job}</span>
         </div>
        );
       })}
      </div>
     )}
    </div>
   </div>
  );
 }

 // ═══════════════════════════════════════════════════════════
 // MAIN RENDER
 // ═══════════════════════════════════════════════════════════
 return (
  <div style={{ maxWidth: 800, margin: "0 auto" }}>
   {/* ─── Mode tabs ─── */}
   <div style={{ display: "flex", gap: isMobile ? space.xs : space.sm, marginBottom: space.md }}>
    {[
     { id: "scores", label: isMobile ? "Scores" : "Scores & Bonus", pending: Object.keys(edits).length + Object.keys(bonusNotes).length },
     { id: "details", label: isMobile ? "Details" : "Detail Lines", pending: Object.keys(detailEdits).length },
     { id: "swaps", label: isMobile ? "Swaps" : "Swap Picks", pending: Object.keys(swaps).length },
     { id: "locks", label: isMobile ? "Locks" : "Locks (" + Object.keys(locks).length + ")", pending: 0 },
     { id: "paywall", label: isMobile ? "Paywall" : "💰 Paywall", pending: Object.keys(paywallEdits).length },
     { id: "push", label: isMobile ? "Push" : "🔔 Push Test", pending: 0 },
     { id: "health", label: isMobile ? "Health" : "🩺 Health", pending: 0 },
     { id: "log", label: isMobile ? "Log" : "Log" + (changelog.length ? " (" + changelog.length + ")" : ""), pending: 0 },
    ].map(function (tab) {
     return (
      <button key={tab.id} onClick={function () { track(EVENTS.SETTINGS_MODE_CHANGED, { mode: tab.id }); setMode(tab.id); }}
       title={tab.pending > 0 ? tab.pending + " unsaved change" + (tab.pending === 1 ? "" : "s") : undefined}
       style={{ ...buttonStyle(mode === tab.id ? theme.acc : theme.srf), flex: 1, position: "relative",
        border: mode === tab.id ? "none" : "1px solid " + theme.bdr,
        fontSize: isMobile ? 11 : 12, padding: isMobile ? `${space.sm}px ${space.xs}px` : `${space.sm}px ${space.md}px` }}>
       {tab.label}
       {tab.pending > 0 && (
        <span style={{ position: "absolute", top: -4, right: -4, width: 9, height: 9, borderRadius: "50%",
         background: mode === tab.id ? "#fff" : theme.acc, border: "1.5px solid " + theme.card }} />
       )}
      </button>
     );
    })}
   </div>
   {(Object.keys(edits).length + Object.keys(bonusNotes).length + Object.keys(detailEdits).length + Object.keys(swaps).length + Object.keys(paywallEdits).length) > 0 && (
    // -10px marginTop is a deliberate pull-up to sit this warning tight
    // under the mode tabs rather than a decorative gap — not on the
    // spacing scale on purpose.
    <div style={{ fontSize: typeScale.sm, color: theme.dim, marginTop: -10, marginBottom: space.md, textAlign: "center" }}>
     You have unsaved changes — leaving Settings without hitting Save loses them.
    </div>
   )}
   {/* Shared across every save action in this file (locks, detail rows,
       buffered score/detail/swap edits, paywalls) — see saveError's own
       declaration above for why a failed Supabase write used to be
       completely invisible here. */}
   {saveError && (
    <div style={{ fontSize: 12, color: "#fca5a5", background: "rgba(239,68,68,0.1)",
     border: "1px solid rgba(239,68,68,0.3)", borderRadius: 8, padding: `${space.sm}px ${space.sm}px`,
     marginBottom: space.md, textAlign: "center" }}>
     {saveError}
    </div>
   )}

   {/* ─── Category pills ─── */}
   {mode !== "log" && mode !== "paywall" && mode !== "push" && mode !== "health" && (
    <ScrollFadeEdges scrollRef={pillsRef} fadeColor={theme.bg}>
    <div ref={pillsRef} style={{
     display: "flex", flexWrap: isMobile ? "nowrap" : "wrap",
     gap: space.xs, marginBottom: space.md, justifyContent: isMobile ? "flex-start" : "center",
     overflowX: isMobile ? "auto" : "visible",
     WebkitOverflowScrolling: "touch", paddingBottom: isMobile ? space.xs : 0,
     msOverflowStyle: "none", scrollbarWidth: "none",
    }}>
     {CATEGORY_ORDER.map(function (k) {
      var lockCount = Object.keys(locks).filter(function (l) { return l.startsWith(k + "|"); }).length;
      var isSel = editCat === k;
      return (
       <button key={k} onClick={function () {
          track(EVENTS.CATEGORY_FILTER_CHANGED, { surface: "settings", category: k, previous_category: editCat });
          setEditCat(k); setExpandedMember(null);
         }}
        style={{ padding: `${space.xs}px ${space.sm}px`, borderRadius: 20, flexShrink: 0,
         border: "1px solid " + (isSel ? theme.acc : theme.bdr),
         background: isSel ? theme.acc : theme.card,
         color: isSel ? "#1A1200" : theme.txt, fontSize: 11, fontWeight: 600, cursor: "pointer", whiteSpace: "nowrap",
         position: "relative" }}>
        {CATEGORY_LABELS[k]}
        {lockCount > 0 && mode === "locks" && (
         <span style={{ position: "absolute", top: -4, right: -4, background: theme.yel,
          color: "#1A1200", borderRadius: 10, padding: "0 4px", fontSize: 8, fontWeight: 800 }}>
          {lockCount}
         </span>
        )}
       </button>
      );
     })}
    </div>
    </ScrollFadeEdges>
   )}

   {/* ═══ SCORES & BONUS MODE ═══ */}
   {mode === "scores" && (
    <div style={cardStyle}>
     <h3 style={{ margin: `0 0 ${space.xs}px`, fontSize: 16 }}>{CATEGORY_LABELS[editCat]} {"\u2014"} Scores & Bonus Notes</h3>
     <p style={{ color: theme.dim, fontSize: typeScale.sm, margin: `0 0 ${space.md}px` }}>
      Edit base/bonus points and add a note explaining the bonus. Notes show in the scoreboard breakdown.
     </p>
     <div style={{ display: "flex", flexDirection: "column", gap: space.sm }}>
      {catEntries.map(function (entry) {
       var mid = (members.find(function (x) { return x.name === entry.owner; }) || {}).id;
       var baseVal = getEditVal(editCat, entry.owner, "base");
       var bonusVal = getEditVal(editCat, entry.owner, "bonus");
       var total = (parseFloat(baseVal) || 0) + (parseFloat(bonusVal) || 0);
       var bKey = editCat + "|" + entry.owner + "|base";
       var bnKey = editCat + "|" + entry.owner + "|bonus";
       return (
        <div key={entry.owner} style={{
         padding: isMobile ? "10px 12px" : "10px 14px", borderRadius: 8,
         background: "rgba(51,65,85,0.2)", border: "1px solid " + theme.bdr,
        }}>
         <div style={{
          display: "grid",
          gridTemplateColumns: isMobile ? "1fr" : "100px 1fr 1fr 60px",
          gap: isMobile ? 6 : 8, alignItems: isMobile ? "stretch" : "center",
         }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
           <div>
            <div style={{ fontWeight: 700, fontSize: typeScale.base, color: MEMBER_COLORS[mid] || theme.txt }}>{entry.owner}</div>
            <div style={{ fontSize: 10, color: theme.dim, overflow: "hidden",
             textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: isMobile ? 180 : 90 }}>{entry.pick}</div>
           </div>
           {isMobile && (
            <div style={{ textAlign: "right" }}>
             <div style={{ fontSize: 9, color: theme.dim }}>Total</div>
             <div style={{ fontSize: 18, fontWeight: 800, color: "#f8fafc" }}>{total}</div>
            </div>
           )}
          </div>
          <div style={{ display: isMobile ? "flex" : "contents", gap: space.sm }}>
           <div style={{ flex: 1 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: space.xs }}>
             <label style={{ fontSize: 10, color: theme.dim }}>Base</label>
             <LockBtn locked={isLocked(bKey)} onToggle={function () { toggleLock(bKey); }} size={9} />
            </div>
            <input type="number" value={baseVal}
             onChange={function (e) { setEditVal(editCat, entry.owner, "base", e.target.value); }}
             style={{ ...inputStyle, padding: `${space.sm}px ${space.sm}px`, fontSize: typeScale.base }} />
           </div>
           <div style={{ flex: 1 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: space.xs }}>
             <label style={{ fontSize: 10, color: theme.dim }}>Bonus</label>
             <LockBtn locked={isLocked(bnKey)} onToggle={function () { toggleLock(bnKey); }} size={9} />
            </div>
            <input type="number" value={bonusVal}
             onChange={function (e) { setEditVal(editCat, entry.owner, "bonus", e.target.value); }}
             style={{ ...inputStyle, padding: `${space.sm}px ${space.sm}px`, fontSize: typeScale.base }} />
           </div>
          </div>
          {!isMobile && (
           <div style={{ textAlign: "center" }}>
            <div style={{ fontSize: 9, color: theme.dim }}>Total</div>
            <div style={{ fontSize: 18, fontWeight: 800, color: "#f8fafc" }}>{total}</div>
           </div>
          )}
         </div>
         <div style={{ marginTop: space.sm }}>
          <label style={{ fontSize: 10, color: theme.dim, marginBottom: space.xs, display: "block" }}>
           Bonus Note <span style={{ color: "#64748b" }}>{"\u2014"} visible to all players in scoreboard</span>
          </label>
          <input value={getBonusNote(editCat, entry.owner)}
           onChange={function (e) { setBonusNoteVal(editCat, entry.owner, e.target.value); }}
           placeholder="e.g. +10 Won Super Bowl, +2 Wild Card bye"
           style={{ ...inputStyle, padding: `${space.xs}px ${space.sm}px`, fontSize: typeScale.sm }} />
         </div>
        </div>
       );
      })}
     </div>
     <div style={{ marginTop: space.md, display: "flex", gap: space.sm }}>
      <button onClick={applyChanges} style={{ ...buttonStyle(theme.grn), flex: 2, padding: space.md, fontSize: 15 }}>
       Save Changes
      </button>
      <button onClick={function () { track(EVENTS.SETTINGS_CHANGES_RESET, { mode: "scores" }); setEdits({}); setBonusNotes({}); setSaved(false); }}
       style={{ ...buttonStyle(theme.srf), flex: 1, border: "1px solid " + theme.bdr }}>Reset</button>
     </div>
     {saved && (
      <div style={{ marginTop: space.sm, padding: space.sm, borderRadius: 8,
       background: "rgba(34,197,94,0.1)", border: "1px solid rgba(34,197,94,0.3)",
       textAlign: "center", fontSize: 12, color: theme.grn }}>
       Changes saved and synced to scoreboard.
      </div>
     )}
    </div>
   )}

   {/* ═══ DETAIL LINES MODE ═══ */}
   {mode === "details" && (
    <div style={cardStyle}>
     <h3 style={{ margin: `0 0 ${space.xs}px`, fontSize: 16 }}>{CATEGORY_LABELS[editCat]} {"\u2014"} Detail Lines</h3>
     <p style={{ color: theme.dim, fontSize: typeScale.sm, margin: `0 0 ${space.md}px` }}>
      Add, edit, or delete individual rows (films, playoff rounds, songs, etc.). Click a member to expand.
      {(FILM_CATS.includes(editCat) || MUSIC_CATS.includes(editCat) || STOCK_CATS.includes(editCat)) && (
       <span style={{ color: "#3b82f6" }}> Base rankings auto-recalculate when you save.</span>
      )}
     </p>
     <div style={{ display: "flex", flexDirection: "column", gap: space.sm }}>
      {catEntries.map(function (entry) {
       var mid = (members.find(function (x) { return x.name === entry.owner; }) || {}).id;
       var isExp = expandedMember === entry.owner;
       return (
        <div key={entry.owner} style={{
         borderRadius: 8, border: "1px solid " + (isExp ? theme.acc : theme.bdr),
         background: isExp ? "rgba(59,130,246,0.05)" : "rgba(51,65,85,0.2)",
         overflow: "hidden",
        }}>
         <div className="interactive" onClick={function () { setExpandedMember(isExp ? null : entry.owner); }}
          style={{ display: "flex", justifyContent: "space-between", alignItems: "center",
           padding: `${space.sm}px ${space.md}px`, cursor: "pointer" }}>
          <div>
           <span style={{ fontWeight: 700, fontSize: typeScale.base, color: MEMBER_COLORS[mid] || theme.txt }}>
            {entry.owner}
           </span>
           <span style={{ fontSize: 11, color: theme.dim, marginLeft: space.sm }}>{entry.pick}</span>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: space.sm }}>
           <span style={{ fontSize: 11, color: theme.dim }}>
            {(function () {
             var d = (detail[editCat] || []).find(function (x) { return x.owner === entry.owner; });
             if (!d) return "\u2014";
             if (ct === "sport") return (d.rounds || []).length + " rounds";
             if (ct === "film") return (d.films || []).length + " films";
             if (ct === "music") return (d.songs || []).length + " songs, " + (d.grammys || []).length + " grammys";
             if (ct === "event") return (d.majors || []).length + " events";
             return "\u2014";
            })()}
           </span>
           <span style={{ fontSize: 14, color: theme.dim }}>{isExp ? "\u25B2" : "\u25BC"}</span>
          </div>
         </div>
         {isExp && (
          <div style={{ padding: `0 ${space.md}px ${space.md}px`, borderTop: "1px solid " + theme.bdr }}>
           {renderDetailEditor(entry)}
          </div>
         )}
        </div>
       );
      })}
     </div>
     <div style={{ marginTop: space.md, display: "flex", gap: space.sm }}>
      <button onClick={applyChanges} style={{ ...buttonStyle(theme.grn), flex: 2, padding: space.md, fontSize: 15 }}>
       Save All Detail Edits
      </button>
      <button onClick={function () { track(EVENTS.SETTINGS_CHANGES_RESET, { mode: "details" }); setDetailEdits({}); setSaved(false); }}
       style={{ ...buttonStyle(theme.srf), flex: 1, border: "1px solid " + theme.bdr }}>Reset</button>
     </div>
     {saved && (
      <div style={{ marginTop: space.sm, padding: space.sm, borderRadius: 8,
       background: "rgba(34,197,94,0.1)", border: "1px solid rgba(34,197,94,0.3)",
       textAlign: "center", fontSize: 12, color: theme.grn }}>
       Detail edits saved.{(FILM_CATS.includes(editCat) || MUSIC_CATS.includes(editCat) || STOCK_CATS.includes(editCat)) ? " Base rankings recalculated." : ""}
      </div>
     )}
    </div>
   )}

   {/* ═══ PICK SWAPS MODE ═══ */}
   {mode === "swaps" && (
    <div style={cardStyle}>
     <h3 style={{ margin: `0 0 ${space.xs}px`, fontSize: 16 }}>{CATEGORY_LABELS[editCat]} {"\u2014"} Swap Picks</h3>
     <p style={{ color: theme.dim, fontSize: typeScale.sm, margin: `0 0 ${space.md}px` }}>
      Change a member's selection mid-season.
     </p>
     <div style={{ display: "flex", flexDirection: "column", gap: space.sm }}>
      {catEntries.map(function (entry) {
       var mid = (members.find(function (x) { return x.name === entry.owner; }) || {}).id;
       var swapVal = getSwapVal(editCat, entry.owner);
       var changed = swaps[editCat + "|" + entry.owner] !== undefined
        && swaps[editCat + "|" + entry.owner] !== entry.pick;
       return (
        <div key={entry.owner} style={{
         display: "grid",
         gridTemplateColumns: isMobile ? "1fr" : "100px 1fr",
         gap: isMobile ? 4 : 12, alignItems: isMobile ? "stretch" : "center",
         padding: `${space.sm}px ${space.md}px`, borderRadius: 8,
         background: changed ? "rgba(59,130,246,0.08)" : "rgba(51,65,85,0.2)",
         border: "1px solid " + (changed ? theme.acc : theme.bdr),
        }}>
         <div style={{ fontWeight: 700, fontSize: typeScale.base, color: MEMBER_COLORS[mid] || theme.txt }}>
          {entry.owner}
         </div>
         <div style={{ display: "flex", gap: space.sm, alignItems: "center", flexWrap: isMobile ? "wrap" : "nowrap" }}>
          <input value={swapVal}
           onChange={function (e) { setSwapVal(editCat, entry.owner, e.target.value); }}
           style={{ ...inputStyle, padding: `${space.sm}px ${space.sm}px`, fontSize: typeScale.base, flex: 1 }}
           placeholder="Enter new pick..." />
          {changed && <span style={{ fontSize: 10, color: theme.acc, whiteSpace: "nowrap" }}>{"\u2190"} was: {entry.pick}</span>}
         </div>
        </div>
       );
      })}
     </div>
     <div style={{ marginTop: space.md, display: "flex", gap: space.sm }}>
      <button onClick={applyChanges} style={{ ...buttonStyle(theme.grn), flex: 2, padding: space.md, fontSize: 15 }}>
       Save Swaps
      </button>
      <button onClick={function () { track(EVENTS.SETTINGS_CHANGES_RESET, { mode: "swaps" }); setSwaps({}); setSaved(false); }}
       style={{ ...buttonStyle(theme.srf), flex: 1, border: "1px solid " + theme.bdr }}>Reset</button>
     </div>
     {saved && (
      <div style={{ marginTop: space.sm, padding: space.sm, borderRadius: 8,
       background: "rgba(34,197,94,0.1)", border: "1px solid rgba(34,197,94,0.3)",
       textAlign: "center", fontSize: 12, color: theme.grn }}>
       Pick swaps saved.
      </div>
     )}
    </div>
   )}

   {/* ═══ LOCKS OVERVIEW MODE ═══ */}
   {mode === "locks" && (
    <div style={cardStyle}>
     <h3 style={{ margin: `0 0 ${space.xs}px`, fontSize: 16, display: "flex", alignItems: "center", gap: 6 }}>
      <Lock size={15} /> Lock Manager {"\u2014"} {CATEGORY_LABELS[editCat]}
     </h3>
     <p style={{ color: theme.dim, fontSize: typeScale.sm, margin: `0 0 ${space.md}px` }}>
      Locked fields won't be overwritten by cron jobs. Other players see a lock icon with a hover tooltip.
      New seasons always start with zero locks.
     </p>
     {(function () {
      var catLocks = Object.entries(locks).filter(function (pair) { return pair[0].startsWith(editCat + "|"); });
      if (catLocks.length === 0) {
       return <p style={{ color: theme.dim, fontSize: 12, textAlign: "center", padding: space.lg }}>
        No locks in {CATEGORY_LABELS[editCat]}. Use the Scores or Details tabs to lock fields.
       </p>;
      }
      return (
       <div style={{ display: "flex", flexDirection: "column", gap: space.xs }}>
        {catLocks.map(function (pair) {
         var key = pair[0];
         var info = pair[1];
         var parts = key.split("|");
         var owner = parts[1];
         var isExclusion = isFilmExclusionKey(key);
         var field = isExclusion
          ? "deleted film (not re-imported): " + ((info && info.title) || parts.slice(3).join("|"))
          : parts.slice(2).join(" \u2192 ");
         var mid = (members.find(function (x) { return x.name === owner; }) || {}).id;
         return (
          <div key={key} style={{
           display: "flex", justifyContent: "space-between", alignItems: "center",
           padding: `${space.sm}px ${space.md}px`, borderRadius: 8,
           background: "rgba(234,179,8,0.06)", border: "1px solid rgba(234,179,8,0.2)",
          }}>
           <div>
            <span style={{ fontWeight: 700, fontSize: 12, color: MEMBER_COLORS[mid] || theme.txt }}>
             {owner}
            </span>
            <span style={{ fontSize: 11, color: theme.dim, marginLeft: space.sm }}>{field}</span>
            {info.at && (
             <span style={{ fontSize: 9, color: "#64748b", marginLeft: space.sm }}>
              {new Date(info.at).toLocaleDateString()}
             </span>
            )}
           </div>
           <button onClick={function () { toggleLock(key); }}
            style={{ background: "rgba(239,68,68,0.1)", border: "1px solid rgba(239,68,68,0.3)",
             borderRadius: 4, padding: `${space.xs}px ${space.sm}px`, fontSize: 10, color: "#ef4444",
             cursor: "pointer", fontWeight: 600 }}>
            {isExclusion ? "Restore" : "Unlock"}
           </button>
          </div>
         );
        })}
       </div>
      );
     })()}
     <div style={{ marginTop: space.md, padding: space.sm, borderRadius: 8,
      background: "rgba(234,179,8,0.06)", border: "1px solid rgba(234,179,8,0.2)" }}>
      <div style={{ fontSize: typeScale.sm, color: "#eab308" }}>
       <b>How locks work:</b> Your cron job checks the locks column in Supabase before overwriting any data.
       If a field is locked, the cron skips it and logs what it skipped.
      </div>
     </div>
    </div>
   )}

   {/* ═══ PAYWALL MODE ═══ */}
   {mode === "paywall" && (
    <div style={cardStyle}>
     <h3 style={{ margin: `0 0 ${space.xs}px`, fontSize: 16 }}>{"💰"} Paywall</h3>
     <p style={{ color: theme.dim, fontSize: typeScale.sm, margin: `0 0 ${space.md}px` }}>
      Turn a member's scoreboard row into a toll booth. When on, their total and
      category breakdown are blurred out until they pay ${PAYWALL_TOLL_AMOUNT} {PAYWALL_TOLL_CURRENCY} via
      PayPal (or you flip this back off). Off = no change from normal.
     </p>
     <div style={{ display: "flex", flexDirection: "column", gap: space.sm }}>
      {members.map(function (m) {
       var enabled = getPaywallVal(m.id, "enabled");
       var message = getPaywallVal(m.id, "message");
       var liveEntry = paywalls[m.id];
       var isLive = !!(liveEntry && liveEntry.enabled);
       return (
        <div key={m.id} style={{
         padding: `${space.sm}px ${space.md}px`, borderRadius: 8,
         background: enabled ? "rgba(234,179,8,0.08)" : "rgba(51,65,85,0.2)",
         border: "1px solid " + (enabled ? "rgba(234,179,8,0.35)" : theme.bdr),
        }}>
         <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: space.sm }}>
          <div style={{ display: "flex", alignItems: "center", gap: space.sm }}>
           <span style={{ fontWeight: 700, fontSize: typeScale.base, color: MEMBER_COLORS[m.id] || theme.txt }}>
            {m.name}
           </span>
           {isLive && <span style={{ fontSize: 9, color: "#eab308", display: "inline-flex", alignItems: "center", gap: space.xs }}><Lock size={9} /> currently live</span>}
          </div>
          <label style={{ display: "flex", alignItems: "center", gap: space.sm, cursor: "pointer", fontSize: 11, color: theme.dim }}>
           <input type="checkbox" checked={enabled}
            onChange={function (e) { setPaywallVal(m.id, "enabled", e.target.checked); }} />
           {enabled ? "On" : "Off"}
          </label>
         </div>
         <input value={message}
          onChange={function (e) { setPaywallVal(m.id, "message", e.target.value); }}
          placeholder="e.g. Paywalled until you pick our next location"
          style={{ ...inputStyle, padding: `${space.sm}px ${space.sm}px`, fontSize: typeScale.sm, marginTop: space.sm }} />
        </div>
       );
      })}
     </div>
     <div style={{ marginTop: space.md, display: "flex", gap: space.sm }}>
      <button onClick={applyPaywallChanges} style={{ ...buttonStyle(theme.grn), flex: 2, padding: space.md, fontSize: 15 }}>
       Save Changes
      </button>
      <button onClick={function () { track(EVENTS.SETTINGS_CHANGES_RESET, { mode: "paywall" }); setPaywallEdits({}); setSavedPaywall(false); }}
       style={{ ...buttonStyle(theme.srf), flex: 1, border: "1px solid " + theme.bdr }}>Reset</button>
     </div>
     {savedPaywall && (
      <div style={{ marginTop: space.sm, padding: space.sm, borderRadius: 8,
       background: "rgba(34,197,94,0.1)", border: "1px solid rgba(34,197,94,0.3)",
       textAlign: "center", fontSize: 12, color: theme.grn }}>
       Paywall settings saved and synced to scoreboard.
      </div>
     )}
    </div>
   )}

   {/* ═══ PUSH TEST ═══ */}
   {mode === "push" && (
    <div style={cardStyle}>
     <h3 style={{ margin: `0 0 ${space.xs}px`, fontSize: 16 }}>{"🔔"} Push Test</h3>
     <p style={{ color: theme.dim, fontSize: typeScale.sm, margin: `0 0 ${space.md}px` }}>
      Send a one-off test notification straight to a member's own device(s) — useful for
      confirming push actually reaches someone before relying on it during a live draft or a
      real score update. "No active subscription" means that member hasn't enabled push (or
      enabled it on a different device than the one you're checking). "Game-day test" sends
      that member today's 11am game-day push now, with their real lines, and shows what
      today's run would do for everyone.
     </p>
     <div style={{ display: "flex", flexDirection: "column", gap: space.sm }}>
      {members.map(function (m) {
       var status = testPushStatus[m.id];
       var gdStatus = testPushStatus[m.id + ":game-day"];
       var gd = gameDayTest[m.id];
       return (
        <div key={m.id} style={{
         padding: `${space.sm}px ${space.md}px`, borderRadius: 8, background: "rgba(51,65,85,0.2)",
         border: "1px solid " + theme.bdr,
        }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: space.sm }}>
         <div style={{ display: "flex", alignItems: "center", gap: space.sm, minWidth: 0 }}>
          <span style={{ fontWeight: 700, fontSize: typeScale.base, color: MEMBER_COLORS[m.id] || theme.txt }}>
           {m.name}
          </span>
          {status && status !== "sending" && (
           <span style={{ fontSize: 10, color: theme.dim, overflow: "hidden", textOverflow: "ellipsis" }}>
            {status}
           </span>
          )}
         </div>
         <button onClick={function () { handleSendTestPush(m.id); }} disabled={status === "sending"}
          style={{ ...buttonStyle(theme.srf), border: "1px solid " + theme.bdr, fontSize: 11,
           padding: `${space.sm}px ${space.sm}px`, flexShrink: 0, opacity: status === "sending" ? 0.6 : 1,
           cursor: status === "sending" ? "default" : "pointer" }}>
          {status === "sending" ? "Sending…" : "Send test push"}
         </button>
         <button onClick={function () { handleSendTestPush(m.id, "game-day"); }} disabled={gdStatus === "sending"}
          style={{ ...buttonStyle(theme.srf), border: "1px solid " + theme.bdr, fontSize: 11,
           padding: `${space.sm}px ${space.sm}px`, flexShrink: 0, opacity: gdStatus === "sending" ? 0.6 : 1,
           cursor: gdStatus === "sending" ? "default" : "pointer" }}>
          {gdStatus === "sending" ? "Checking…" : "Game-day test"}
         </button>
        </div>
        {gdStatus && gdStatus !== "sending" && (
         <div style={{ marginTop: space.xs, fontSize: 11, color: theme.dim, lineHeight: 1.4 }}>
          {"Game-day test: " + gdStatus + (gd ? ". " + gameDaySummary(gd) : "")}
         </div>
        )}
        </div>
       );
      })}
     </div>
    </div>
   )}

   {/* ═══ HEALTH (cron run log, supabase/phase28_cron_runs.sql) ═══ */}
   {mode === "health" && renderHealth()}

   {/* ═══ CHANGE LOG ═══ */}
   {mode === "log" && (
    <div style={cardStyle}>
     <h3 style={{ margin: `0 0 ${space.md}px`, fontSize: 16 }}>Change Log</h3>
     {changelog.length === 0 ? (
      <p style={{ color: theme.dim, fontSize: 13 }}>No changes recorded this session.</p>
     ) : (
      <div style={{ display: "flex", flexDirection: "column", gap: space.xs }}>
       {changelog.map(function (entry, i) {
        return (
         <div key={i} style={{ padding: `${space.sm}px ${space.md}px`, borderRadius: 8,
          background: "rgba(51,65,85,0.3)", border: "1px solid " + theme.bdr,
          fontSize: 12, color: theme.txt, wordBreak: "break-word" }}>
          <span style={{ color: theme.dim, marginRight: space.sm }}>#{changelog.length - i}</span>
          {entry}
         </div>
        );
       })}
      </div>
     )}
    </div>
   )}
  </div>
 );
}
