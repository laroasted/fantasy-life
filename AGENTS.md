# Mixpanel tracking — agent guide

This file documents the analytics conventions in this repo so future agents
(and humans) extend tracking consistently instead of reinventing patterns.
Full rationale and reporting plan: see the "Fantasy Life — Mixpanel Tracking
Strategy" doc (linked from the project's Claude Code session history) for
the long-form version; this file is the in-repo quick reference.

## Stack

- SDK: `mixpanel-browser` (client-side only — this is a Create React App SPA
  with no Node backend; the `api/cron/*.js` Vercel functions are data jobs,
  not user-facing, and are not instrumented).
- All calls go through **`src/utils/analytics.js`** — components never
  import `mixpanel-browser` directly.
- Imports the core build (`loader-module-core`), which has no session recorder.
  Switch back to `mixpanel-browser` if session replay is ever wanted.
- Token: `REACT_APP_MIXPANEL_TOKEN` env var (set in Vercel project settings;
  `.env.example` documents the var name, `.env` is gitignored).
- Init happens once, in `src/index.js`, before the app renders.

## Identity

- The app itself still requires no login to view — anyone with the URL can
  browse every tab. Login is for *identity* (which league member this
  device belongs to), not access. An un-signed-in visitor is tracked by
  Mixpanel's auto-generated `$device_id`, never identified.
- Login uses Supabase Google OAuth for everyone — both the commissioner
  role and regular member identity share the same sign-in flow and the
  same `profiles` table (`supabase/phase1_commissioner_auth.sql`,
  `supabase/phase10_member_accounts.sql`). There's no separate "member
  login" mechanism — `signInWithGoogle()` has no allow-list; what a signed-in
  Google account is *authorized to do* is a separate lookup after the fact
  (see below), same as it always was for the commissioner.
- **One `mixpanel.identify()` call per person, ever — never two different
  values in the same session.** The commissioner role and member identity
  used to identify independently (`identifyCommissioner(userId)` and
  `identifyMember(memberId)`, each its own effect in `App.jsx`) — fine in
  isolation, but the commissioner is usually *also* a league member, so
  both fired for the same real person and Mixpanel has no guarantee of
  merging a UUID-keyed profile and a member-id-keyed profile into one.
  Both are now `identifyPerson({ userId, email, memberId })` in
  `analytics.js`, called from one combined effect in `App.jsx`: it picks
  **member_id over the Supabase auth UUID whenever both are known** — the
  UUID is only the distinct_id for a commissioner who hasn't claimed a
  member identity. Safe to call on every render with a session (a no-op
  if the id hasn't changed); the one-time-per-sign-in bookkeeping (login
  counts, `first_commissioner_login`, etc.) lives separately in
  `markCommissionerLogin(role)`, gated to the actual sign-in transition
  so it doesn't fire again on every re-render that touches identity.
- **Commissioner role**: switched from magic-link email after hitting
  Supabase's shared-mailer rate limit and a localStorage session-corruption
  issue; see `docs/commissioner-auth-phase1.md`. `markCommissionerLogin(role)`
  sets `role`, `first_commissioner_login` (set_once), `last_commissioner_login`,
  increments `commissioner_login_count`, and registers `is_commissioner: true`
  as a super property — called once per actual sign-in transition, not
  on every render.
- **Member identity**: mostly automatic now. `supabase/phase13_email_member_map.sql`
  maps each real league member's email to their static `DRAFT_MEMBERS`
  id (seeded manually, not committed — see that file's own note, same
  reasoning as `commissioner_emails`). On every sign-in with no
  `profiles.member_id` yet, `App.jsx`'s auth listener calls
  `auto_claim_member_identity()` — if the account's email is mapped, it's
  claimed immediately, no UI interaction needed at all. The manual "who
  are you?" picker (the account menu in `App.jsx`'s header, visible on
  every tab, `claim_member_identity` RPC from phase10) still exists as a
  **fallback** for any email that isn't in the map — a guest, a changed
  email, someone added after the map was last updated — rather than being
  removed; it's just unreachable in practice for anyone the map already
  covers, since `memberId` resolves before they'd ever open the menu.
  Either path lands in the same `identifyPerson()` call above — the
  stable member id (e.g. `"adam"`), never a display name or email, per
  the rule this file already had for this feature before it was built.
  Claiming fires `member_claimed` once, with `method: "auto"` or
  `"manual"`; every later session re-identifies to the same `member_id`
  automatically, so no repeat event is needed for the KPI in "Value
  Moment" below. `member_id` is registered as a super property
  (unregistered on sign-out).
  - The open-self-claim gap this file used to flag (phase10's own
    migration comment) is closed for anyone in the map — the automatic
    path makes a mismatch physically require signing in as someone
    else's actual Google account, not just picking their name from a
    list. The manual fallback is still open self-claim for an unmapped
    email; keep that in mind if member_id is ever used to authorize an
    action (e.g. a live draft pick) for someone who reached it that way.
- On sign-out, `resetIdentity()` calls `mixpanel.reset()` (and unregisters
  `member_id`) — breaks the identity link so a later visitor on a shared
  device doesn't inherit the previous signed-in person's profile. The
  account menu's visible avatar + name + explicit "Sign out" exists
  specifically so that's obvious to see and easy to act on, rather than
  relying on people remembering to log out of a device that isn't theirs.
- **Never call `identify()` with an email or a league member's display
  name** — identify with the stable `userId` (commissioner-only, no
  claimed member identity) or `member_id` (everyone else) instead, per
  `identifyPerson()` above.
- **`authReady` vs. `authConfirmed` in `App.jsx`**: on mount, `commissionerSession`/
  `commissionerRole`/`memberId` are optimistically hydrated straight from
  localStorage (the same `sb-...-auth-token` blob Supabase itself persists,
  plus a small `fl-cached-identity` cache this app writes) so the account
  menu doesn't sit blank for several seconds waiting on supabase-js's
  lock-gated `getSession()` on every refresh — see the "Optimistic auth
  hydration" comment above `App()`. `authReady` is `true` from the first
  render because of this and no longer means "the real check finished."
  `identifyPerson()` fires off `commissionerSession` alone (including the
  optimistic one) — safe, since it's explicitly idempotent (see
  analytics.js's own comment), and gating it on confirmation turned out to
  be a real bug, not extra safety: a role-lookup timeout with nothing left
  to retry it could leave that whole session's activity anonymous. Only
  the genuinely non-idempotent bookkeeping — `markCommissionerLogin()`,
  `COMMISSIONER_SIGNED_IN`/`OUT` — gates on the separate `authConfirmed`
  flag, which only flips once `loadAuth()`/`onAuthStateChange` actually
  resolves a role (now with one retry on timeout before giving up — see
  that branch's comment). Any new effect that isn't idempotent should gate
  on `authConfirmed`, the same way; anything that is (like `identifyPerson()`)
  doesn't need to.
- **Never await a Supabase call inside the `onAuthStateChange` callback.**
  The SDK holds its session lock until the callback returns, and every
  signed-in query needs that lock, so it stalls for 20 seconds (sign-in, and
  any draft pick made meanwhile). The callback only queues
  `handleAuthEvent()`.
- **Known limitation, not yet fixed**: a few foundational events
  (`app_loaded` in particular) can fire before the async auth check
  resolves and `identifyPerson()` has run, landing under the anonymous
  `$device_id` instead of the now-identified profile for a split second
  of page-load race. Most mixpanel-browser projects' default ID-merge
  behavior retroactively associates that anonymous activity with the
  identified profile once `identify()` fires in the same browser session,
  but that depends on this project's specific Mixpanel ID-merge
  configuration, which hasn't been verified either way. Low practical
  impact (it's a handful of the very first events in a session, not
  ongoing double-counting), but worth knowing if "weekly unique
  distinct_ids" ever looks inflated relative to the real league size.

## Naming conventions

- **Events:** snake_case, `{object}_{past_tense_verb}` — e.g.
  `draft_pick_made`, `lock_toggled`. This matches Mixpanel's own setup-skill
  guidance. All event names are defined once as constants in the `EVENTS`
  object in `analytics.js` — call sites always use `EVENTS.X`, never a
  literal string, so a rename only ever touches one file.
- **Properties:** snake_case, no abbreviations. Booleans are prefixed
  `is_` (`is_mobile`, `is_custom_pick`, `is_locked`). No `$` or `mp_`
  prefix on custom names (those are reserved). Never `length` or `bucket`
  as a property name (collide with JS internals / a legacy Mixpanel
  reserved name).
- **No dynamic values in event names.** Variable data is always a
  property, never baked into the event name.
- **Reused events over near-duplicates.** The same interaction pattern
  (category-pill filtering, row expansion) fires one shared event with a
  `surface` property (`scoreboard` \| `trends` \| `settings` \| `recap`)
  rather than a separate event per component.
- **No PII beyond what's already public in the UI.** Free text a user
  types (bonus notes, custom draft picks, search filters) is never sent as
  an event property. League member names ARE sent — they're public
  throughout the UI with no login required, and are this app's primary
  identifiers, the same way a username is in any multiplayer product.

## Super properties (registered globally)

`is_commissioner`, `device_type` (`mobile`/`desktop`), `season_year`,
`data_source` (`supabase`/`local`/`prebuilt`/`hardcoded`) — see
`analytics.js` for the setter functions (`setDeviceTypeSuperProperty`,
`setSeasonSuperProperties`). `prebuilt` is the build-time season snapshot
(`scripts/build-preload-snapshot.js` → `public/preload-season.js` →
`readPreloadedSeason()` in `storage.js`) — see its own section below.

## Value Moment

This app has no signup funnel, so the usual "sign_up_completed →
value_moment" mini plan doesn't map directly. The closest equivalent:

- **Value Moment:** `tab_viewed` with `tab_name: "scoreboard"`, at a
  **weekly** cadence during an active season — checking the scoreboard is
  the single action that signals a league member is actively engaged.
- **Supporting KPIs:** weekly unique `distinct_id`s firing any event
  (season engagement); `draft_started` → `draft_finalized` completion rate
  (draft UX health); `data_fallback_used` count (backend reliability).

## Adding a new event

1. Check this file and `analytics.js`'s `EVENTS` object first — reuse an
   existing event + a new `surface`/discriminator value before adding a
   new event name.
2. Add the constant to `EVENTS` in `src/utils/analytics.js` (snake_case,
   `{object}_{verb}`).
3. Call `track(EVENTS.YOUR_EVENT, { ...snake_case_props })` directly in the
   existing event handler — no new abstraction layer.
4. Add a row to this file's reference table below and keep the taxonomy
   doc in sync if you have access to it.

## Event reference

| Event | Surface(s) | Key properties |
| --- | --- | --- |
| `tab_viewed` | app-wide | `tab_name`, `previous_tab`, `is_mobile` |
| `push_notifications_toggled` | app-wide | `is_enabled`, `reason` (on failure) |
| `category_filter_changed` | scoreboard, trends, settings, recap | `surface`, `category`, `previous_category` |
| `member_row_expanded` | scoreboard | `surface`, `category`, `member_name`, `source` (`path_button` when opened by "My path to 1st") |
| `data_fallback_used` | season, calendar, trends, activity_feed | `surface`, `fallback_level`, `reason` |
| `app_loaded` | app | `data_source`, `is_mobile`, `archived_season_count` |
| `season_loaded` | app | `data_source`, `year`, `is_refresh`, `trigger` (`initial`\|`manual_refresh`\|`realtime`\|`settings_resync`\|`resume`\|`reconnect`) |
| `data_refresh_triggered` | app | `success`, `jobs_succeeded`, `jobs_failed`, `jobs_skipped` (per-job cooldown, see `api/_lib/refreshCooldowns.js`), `duration_ms`, `is_skipped` (global 2-min cooldown) |
| `overall_category_tile_clicked` | scoreboard | `category` |
| `activity_feed_load_failed` | scoreboard | `error_message` |
| `projections_toggled` | scoreboard | `surface`, `is_enabled`, `view` (`current`\|`projected`\|`path`), `season_year` |
| `trends_view_toggled` | trends | `view` |
| `trends_series_toggled` | trends | `member_name`, `is_hidden` |
| `trends_series_focused` | trends | `member_name`, `is_focused` |
| `trends_table_expanded` | trends | `total_snapshots` |
| `trends_load_failed` | trends | `error_message` |
| `calendar_filter_changed` | calendar | `filter` |
| `calendar_event_expanded` | calendar | `event_title`, `category`, `event_type`, `status`, `is_bonus_eligible` |
| `draft_recap_view_changed` | recap | `view` (also `season`\|`history` for the top switch) |
| `draft_recap_member_selected` | recap | `member_name` |
| `draft_recap_round_filtered` | recap | `round` |
| `draft_member_added` | draft | `member_count_after` |
| `draft_member_removed` | draft | `member_count_after` |
| `draft_order_generated` | draft | `method`, `member_count` |
| `draft_order_adjusted` | draft | `from_slot`, `to_slot` |
| `draft_guessing_toggled` | draft | `is_open`, `member_count` |
| `draft_guess_submitted` | draft | `is_change` (never the guess) |
| `draft_started` | draft | `member_count`, `round_count`, `total_picks` |
| `draft_pick_made` | draft | `pick_number`, `round`, `category`, `member_id`, `is_custom_pick`, `seconds_remaining`, `is_timer_active` |
| `draft_pick_undone` | draft | `pick_number` |
| `draft_timer_toggled` | draft | `action` |
| `draft_panel_switched` | draft | `panel` |
| `draft_roster_viewed` | draft | `member_id` |
| `draft_history_panel_toggled` | draft | `is_visible` |
| `draft_csv_exported` | draft, recap | `member_count` |
| `draft_finalize_modal_opened` | draft | `season_name` |
| `draft_finalized` | draft | `season_year`, `member_count`, `total_picks`, auto `$duration` |
| `draft_finalize_failed` | draft | `season_year`, `error_message` |
| `commissioner_login_submitted` | header | — |
| `commissioner_login_failed` | header | `error_message` |
| `commissioner_signed_in` | header | `role` (also calls `identify()`) |
| `commissioner_signed_out` | header | — (also calls `reset()`) |
| `member_claimed` | header | `member_id`, `method` (`auto`\|`manual`) (also calls `identify()`) |
| `settings_mode_changed` | settings | `mode` (incl. `health`) |
| `lock_toggled` | settings | `category`, `field_key`, `is_locked` |
| `detail_row_added` | settings | `category`, `row_type` |
| `detail_row_deleted` | settings | `category`, `row_type` |
| `settings_changes_saved` | settings | `mode`, `changes_count` (also fires for `mode: "paywall"`) |
| `settings_changes_reset` | settings | `mode` |
| `paywall_payment_completed` | scoreboard | `member_id`, `member_name` |

## Paywall (commissioner novelty feature)

- Commissioner-only toggle in Settings → Paywall: per-member `enabled` +
  custom `message`, stored as `seasonData.paywalls[memberId]` (parallel to
  `locks`, persisted via `savePaywallsToSupabase` in `src/utils/storage.js`).
- Enforced in `src/components/Scoreboard.jsx`: blurs a paywalled member's
  total/category numbers and swaps their expanded breakdown for a
  `PayPalButton` (`src/components/PayPalButton.jsx`) + the commissioner's
  message. Off = zero behavior change from status quo.
- PayPal is loaded via the public JS SDK (`REACT_APP_PAYPAL_CLIENT_ID`,
  safe to expose client-side — see `.env.example`), with order create/capture
  done entirely in the browser since this app has no backend. There is no
  server-side verification of the payment — acceptable for a joke toll in a
  private friend league, not a pattern to copy for anything that matters.
- A paying visitor unlocks only their own row through the
  `unlock_paywall` Postgres RPC (`supabase/phase3_paywalls.sql`), a
  security-definer function that can only flip one member's `enabled` flag.
  Anonymous visitors have no other write access to `seasons` — don't widen
  that without re-checking the RLS policies in `supabase/phase1_commissioner_auth.sql`.
- Toll amount/currency: `src/constants/paywall.js`.

## Shared cron code (`api/_lib/`)

Change these once instead of editing each cron. They don't count toward the
12-function cap.

- `scoring.js`: `startCron()` (secret and service-key checks, client),
  `loadActiveSeason()` and `loadMemberNames()` (both throw on a failed read),
  `isFieldLocked()`, `assignRankPoints()` (tie-averaged
  ranking points), `isActive()`, `updatePickScore()` (the guarded `picks`
  write), `scoreDelta()` and `finishRun()` (500 if any category has status
  `'error'`, e.g. `picksReadFailed()`, or any write failed). Pass every other
  write's error to `noteWriteError()`. Every score write goes through
  `updatePickScore()`; log a score event only when it returns `ok`.
- `breakdownRows.js`: `syncBreakdownRows()` for `sport_rounds` and
  `event_majors`, locks included. College passes `orderFollowsWanted`; the pro
  leagues and events add new rows last.
- `postseason.js`: round matching and team schedules. A failed read is `null`.
  update-sports.js must keep it apart from "no games", or it writes "missed
  the playoffs".
- `awardPages.js`, `fantasyYear.js`: Wikipedia pages. `pickMatch.js`: names to
  ESPN teams and athletes. `dates.js`: date helpers. `supabase.js`: the
  project URL.
- Kept apart on purpose: each cron's round tables and points, how Oscar and
  Grammy winners are read, and the pro and college team matchers.

## Activity feed (Scoreboard sidebar)

- `score_events` (`supabase/phase7_score_events.sql` — numbered 7 because
  main had already taken phase5/phase6 for Projections by the time this
  merged; the table and column names are unaffected by the filename) is
  an append-only log of individual nonzero score changes, distinct from
  `score_history` (phase 2's one-row-per-member-per-category-per-day
  snapshot that powers Trends). Each row has a `cause` string and a
  `source` naming which cron wrote it.
- `api/cron/update-sports.js` (NFL/NBA/NHL/MLB/MLS), `update-college.js`
  (NCAAF/NCAAB), `update-events.js` (Tennis/Golf/F1), `update-billboard.js`
  (Musician), `update-entertainment.js` (Actor/Actress), `update-stocks.js`
  (Stock), and `update-country.js` (Country) write here — each diffs its
  own pick's old vs. new total at write time, reusing whatever stat it
  already has in memory (matched ESPN team/athlete, chart weeks,
  box-office/RT score, % price change, GDP growth %, Olympic medal rank)
  for the `cause` text, then calls the shared `writeScoreEventsAndNotify()`
  — but only after the `picks` UPDATE that actually applies the real
  score change, and that UPDATE is itself optimistically-concurrent on
  whichever of `base`/`bonus` it's writing (conditioned on the pre-update
  value this run read, checked via `.select('id')` returning a row).
  Without that, two near-simultaneous invocations of the SAME cron — the
  scheduled Vercel cron and a visitor's manual Refresh
  (`/api/refresh-all`, which runs these same handlers in-process with no
  coordination against the independent schedule in `vercel.json`), or
  Vercel itself retrying a cron trigger — both read the same pre-update
  row, both compute the same new value from the same fetched data
  (harmless on its own: the final `picks` row ends up correct either
  way), and both used to unconditionally overwrite it and push their own
  `score_events` row for the one real change — the Activity Feed showed
  it twice and the affected member got two push notifications for it.
  Whichever invocation's conditional UPDATE commits first moves
  base/bonus away from what the other one read, so a second, racing
  invocation's own conditional UPDATE matches zero rows and it backs off
  — logged, not pushed as a duplicate — instead of double-recording the
  change. `update-entertainment.js` folds this into its existing
  `writeFailed` flag (a lost race means the same thing as a failed write
  for this purpose: nothing to diff from this invocation's perspective).
  All of them do this through `updatePickScore()` in `api/_lib/scoring.js`.
  (`api/_lib/push.js`) to batch-insert the run's `scoreEvents` and send
  the resulting pushes — extracted there (originally inline, only in
  update-sports.js) specifically so this logic has one copy shared across
  every cron, not one per file. `update-country.js` is the one category
  where a single run can write *two* score_events rows for the same
  member: GDP (→ `base`) and Olympics (→ `bonus`) are independent
  mechanisms with their own lock keys, so both a rank shift and a medal-
  count shift can land in the same run. `buildScoreDigest()` handles this
  — see its own comment in `api/_lib/push.js` — by naming the one real
  category instead of claiming "2 categories updated" when a member's
  batch of events all share the same `category`, and `writeScoreEventsAndNotify()`'s
  existing per-member grouping already guarantees exactly one push either
  way. Two things worth noting from the billboard/entertainment/stocks
  extension pass: `update-stocks.js` deliberately diffs
  `base` only, never `bonus` — `bonus` is unconditionally reset to 0
  every run regardless of any real change (there's no actual Stock bonus
  mechanism), so diffing it would generate a misleading "bonus −X" event
  on every single run. `update-billboard.js` had a pre-existing display
  bug fixed in passing: its rankings output showed `bonus` in place of
  `base` whenever base was locked, because `base` was never fetched from
  `picks` at all before this pass added it (needed for the new diff).
- Rendered by `src/components/ActivityFeed.jsx` in `Scoreboard.jsx`'s
  sidebar. A paywalled member's entries still show (name, category,
  cause) but the delta number is blurred with the same
  `PAYWALL_BLUR_STYLE` the rest of Scoreboard.jsx uses — a bare "something
  changed" with no number doesn't undercut the paywall the way a visible
  delta would. Keep this consistent if the feed is ever extended to other
  categories: a paywalled member's events should never show an unblurred
  delta anywhere.
- Clicking an entry filters the scoreboard to that category via the
  existing `EVENTS.CATEGORY_FILTER_CHANGED` with `surface: "scoreboard"`
  — reused, not a new event, per this file's own naming convention.

## Projections

- Full design + category-by-category automation methodology + confidence
  tiers: `docs/projections-feature-plan.md`. Read it before touching
  anything in this section — in particular, this league's scoring is
  **relative rank among the 12 picks per category**, not additive
  fantasy-football-style points, which is the single fact that shapes the
  whole engine.
- `api/cron/update-projections.js` runs a Monte Carlo simulation per
  category and writes to `projections`/`projection_runs`
  (`supabase/phase5_projections.sql`). Read-only with respect to `picks` —
  never mutates a real score.
- Free data sources only (no paid odds API) — Kalshi/Polymarket public
  endpoints for championship/major/awards bonus EV, ESPN power-index for
  sports base projection, TMDB upcoming-release discovery for
  Actor/Actress (reuses `TMDB_API_KEY`), and the league's own cached
  `billboard_weeks`/`music_songs` history for Musician, and Yahoo
  Finance's own trailing daily-close history for Stock's volatility
  (same host `update-stocks.js` already uses). Country is deliberately
  NOT simulated — see the design doc for why; Stock now is (2026-12,
  real historical volatility, not an invented trend — see the design
  doc's own "Stock: real volatility-based swing" section for why this
  doesn't cross that line).
- Frontend: `src/utils/storage.js`'s `fetchProjectionsFromSupabase()` →
  `seasonData.projections`, consumed by the "Current / Projected Final"
  toggle in `src/components/Scoreboard.jsx`. Degrades to hiding the toggle
  entirely if no projections have loaded for the season — never blocks or
  errors the real scoreboard.
- **Path to 1st** (`src/utils/pathToFirst.js`, `PathToFirst.jsx`): shown in
  every member's expanded Overall row as a short list of real results they
  need. The search's coin-flip costs only rank paths; never show them (or
  p10/p90) as odds, since projected bonuses are one fixed bracket slot per
  pick. Paywalled members get the paywall panel instead, a paywalled
  comparison target hides the panel, and a paywalled rival is never named as
  the threat to the leader. See "Path to 1st" in the design doc.

## Push notifications (Web Push via the PWA)

- Builds on the PWA setup (`public/manifest.json`, `src/service-worker.js`
  — see that file's `push`/`notificationclick` handlers). Browser-native
  push, not a third-party service. On iOS this only fires for a site
  that's been Added to Home Screen (Safari doesn't deliver web push to an
  ordinary browser tab); desktop and Android work from any tab, open or
  closed.
- **Opt-in UI:** the bell icon in `App.jsx`'s header, visible on every tab
  whenever `isPushSupported()` is true (requires `serviceWorker`,
  `PushManager`, `Notification`, and `REACT_APP_VAPID_PUBLIC_KEY` all
  present — silently hidden otherwise, never a broken button).
  `src/utils/push.js` holds the browser-side logic: `subscribeToPush()`
  requests `Notification` permission, subscribes via
  `registration.pushManager.subscribe()` with the VAPID public key, and
  POSTs the resulting `{endpoint, keys}` to `api/push.js?action=subscribe`;
  `unsubscribeFromPush()` is the mirror image, through
  `api/push.js?action=unsubscribe`. All three actions (`subscribe`,
  `unsubscribe`, the manual `test` trigger) live in the one file
  `api/push.js`, dispatched by the `?action=` query param rather than a
  separate file per route or a `[action].js` dynamic path segment — a
  separate file per route would push this app's Serverless Function
  count over the Vercel Hobby plan's 12-per-deployment cap (this repo
  sits at exactly 12 as of `api/draft-lookup.js` below — every file
  under `api/`, cron subfolder included, not prefixed `_`, is its own
  function — meaning there is no slot left for a 13th without either
  consolidating further or upgrading off Hobby), and the bracket-segment version specifically
  does not route correctly on this project's Vercel config — a request
  to it 404/405s through the static SPA fallback instead of reaching
  the function. A flat, non-nested filename is what every other route
  in this app already uses successfully, so this mirrors that.
- **Storage:** `supabase/phase9_push_subscriptions.sql`'s
  `push_subscriptions` table — one row per browser subscription (not per
  person; a subscription predates per-member identity entirely, and
  someone can still have multiple devices subscribed under the same
  member, or none). `endpoint` is unique and is itself the authorization
  check (unguessable bearer token), so the table has **no
  anon/authenticated RLS policies at all** — `api/push.js` writes with
  the service role key, same pattern as every other write in this app.
  `supabase/phase12_push_member_targeting.sql` added a nullable
  `member_id` column (FK to `members`, `on delete set null`):
  `subscribeToPush(memberId)` (`src/utils/push.js`) sends the browser's
  current claimed identity (or `null`) on every subscribe call, so the
  stored row always reflects live state — including clearing it back to
  `null` if someone ever un-claims. `App.jsx`'s `handleClaimMember` also
  re-calls `subscribeToPush()` right after a successful claim if push was
  already on, so a device that enabled push *before* claiming an
  identity doesn't stay stuck with `member_id: null` forever.
- **Sending:** `api/_lib/push.js` exports three entry points over one
  shared `sendPush()` core, via the `web-push` package and three env vars
  (`REACT_APP_VAPID_PUBLIC_KEY`, server-only `VAPID_PRIVATE_KEY`,
  `VAPID_SUBJECT`): `sendPushToAllSubscribers()` (literally everyone —
  used by the manual `?action=test` trigger when called with no
  `memberId`; pass one in the test request body to exercise
  `sendPushToMember()` instead, on demand, rather than waiting for a real
  score change to a claimed member's pick),
  `sendPushToUnclaimedSubscribers()` (only `member_id is null` rows —
  the broad digest's actual audience, see below), and
  `sendPushToMember(memberId, ...)` (one member's device(s) only). A
  subscription the push service reports as gone (404/410) is deleted
  automatically on send, so the table self-cleans, regardless of which
  of the three sent it.
- **The only current caller** is `api/cron/update-sports.js`, right after
  it writes `score_events`. Per run: the broad "N score updates" digest
  (`buildScoreDigest()` — single event → a specific message using the
  same `cause` text the Activity Feed shows; multiple → a generic count)
  goes only to unclaimed subscribers now; separately, `score_events` for
  this run are grouped by `member_id` and each member whose own score
  moved gets one targeted `sendPushToMember()` push via the same
  `buildScoreDigest()`, called with `{ targeted: true }`, scoped to just
  their events — **targeted replaces broad for a claimed member, it
  doesn't add to it**: if their own score didn't move this run, they get
  nothing from this run even if other members' scores did. With
  `targeted: true`, a multi-category run also names each category's own
  delta (`"NFL +16 · NBA +5"`) instead of falling back to a bare count,
  since there's one specific person to be specific for — the broad,
  potentially-multi-member digest keeps the generic count, there's no
  single person to deep-link it to. Every push's `url` deep-links into
  the relevant category via `scoreboardUrl()` (`/?tab=scoreboard&cat=X`,
  or no `cat` for the multi-category/broad cases) — reuses the `cat` URL
  param `Scoreboard.jsx`'s own `selCat` effect already reads on mount,
  no new frontend wiring needed. `service-worker.js`'s
  `notificationclick` handler navigates an already-open tab to that URL
  (falling back to a plain focus if `WindowClient.navigate()` isn't
  available, notably on older WebKit) instead of just focusing it
  wherever it already was, which used to silently swallow the deep link
  whenever the app was already open — the common case for an engaged
  user. This cron runs once daily (`vercel.json`), so there's no spam
  risk from either call site. `update-college.js`, `update-events.js`,
  `update-billboard.js`, `update-entertainment.js`, `update-stocks.js`,
  and `update-country.js` all now call the same `writeScoreEventsAndNotify()`
  too — each on its own `vercel.json` schedule (college/events daily
  like sports, stocks daily on weekdays, billboard weekly on Fridays,
  entertainment weekly on Mondays, country monthly), every one infrequent
  enough that the same "no spam risk" reasoning holds regardless of the
  exact cadence. `update-country.js`'s GDP and Olympics loops each push
  their own `scoreEvents` entries into one shared array before the single
  `writeScoreEventsAndNotify()` call at the end, so a run where both a
  member's GDP rank and their Olympic medal count move still sends that
  member exactly one push, not two — see the Activity feed section above
  for how `buildScoreDigest()` keeps that push's wording accurate.
- **Second caller, added for self-service draft picking**
  (`docs/live-draft-phase2.md`'s self-service section): `DraftTool.jsx`
  calls `notifyTurn()` (`src/utils/push.js`) after any pick lands, which
  hits a new `?action=notify-turn` case in `api/push.js` (no new
  Serverless Function — same flat-file-plus-query-param pattern as
  subscribe/unsubscribe/test, for the Vercel Hobby 12-function-cap
  reason explained above). Unlike every other action here, it takes NO
  `memberId` from the request body at all — the endpoint reads
  `draft_sessions` itself and derives who's on the clock from the
  server's own `current_pick`/`snake_order`, so a caller can trigger a
  check but never choose who gets pushed (an open "push this memberId"
  endpoint would let anyone who knows a member id — public, it's in the
  UI — spam that person's phone on demand). A staleness guard (skip
  unless `draft_sessions.updated_at` is within the last 15 seconds) caps
  how often even a repeated call can do anything.
- **Commissioner-facing test tool**: Settings → "🔔 Push Test"
  (`SeasonSettings.jsx`) lists every current-season member with a "Send
  test push" button, so the commissioner can confirm a given member will
  actually receive a push (device subscribed, permission granted) before
  relying on it live — same motivation as the Paywall tab it's modeled
  on, one row per member. Hits a new `?action=test-member` case in
  `api/push.js` (still no new Serverless Function). Unlike the existing
  `?action=test` (gated by `CRON_SECRET`, a server-only secret no
  browser could ever hold), this one is gated by asking Supabase whether
  the CALLER's own session is a commissioner — `sendTestPush()`
  (`src/utils/push.js`) sends the signed-in user's own access token as a
  Bearer header, and the endpoint builds a throwaway anon-key client
  scoped to that token and calls `is_commissioner()` with it, the same
  check every other commissioner-only write in this app already goes
  through, just asked from a Vercel function since sending a push has to
  happen server-side (`VAPID_PRIVATE_KEY`). Reports back `sent`/`failed`
  counts so "no active subscription for this member" is distinguishable
  from a real send failure.

- **Monday weekly digest** (`api/_lib/weeklyDigest.js`, dispatched as
  `?action=weekly-digest` in `api/push.js`, same `CRON_SECRET` gate as
  `?action=test`; still no new Serverless Function). vercel.json's
  `weekly-digest` schedule POSTs `/api/push?action=weekly-digest` at 7:43am
  `America/New_York` every Monday (Hobby's 15-minute jitter lands it before
  ~8am Eastern; `timezone` follows DST). One `sendPushToMember()` push per
  *claimed* member (distinct `push_subscriptions.member_id`), deep-linked to
  `/?tab=scoreboard`: their overall rank of N (+ up/down vs. a week ago) and
  points this week, the league's biggest mover (largest |weekly delta|),
  and up to two `calendar_events` this week
  (Mon–Sun, Eastern). Unclaimed subscribers get nothing. Standings mirror
  `Scoreboard.jsx`'s `overallStandings` (sum of `total` over
  `CATEGORY_ORDER`, competition ranks via a copied `withRanks()`; keep them
  in sync): "now" from live `picks`, "a week ago" from the `score_history`
  baseline date `biggest_score_movers` uses (latest snapshot on/before
  latest-7, else the earliest). Every weekly number (your points, the
  mover, the no-movement skip) is live `picks` minus that baseline; the RPC
  itself isn't called, since its latest snapshot (08:00 UTC) predates
  Monday's `update-events` run and could disagree with live totals. A paywalled member gets no numbers of their own, and a
  paywalled mover is named without a delta. Skips (returns `skipped`, sends
  nothing): `no_active_season`, `offseason` (Eastern date outside
  `fy_start..fy_end`), `no_history` (fewer than two snapshot dates),
  `no_movement` (every weekly delta is 0, e.g. post-Oscars), and
  `no_subscription`. Manual test: POST with the `CRON_SECRET` bearer and an
  optional JSON body `{ "memberId": "adam", "dryRun": true }` (`dryRun`
  returns the would-be `digests` without sending). Not deduplicated: a
  duplicate schedule delivery would send a second copy that Monday.
  The scheduled run is logged in `cron_runs` as job `weekly-digest`
  (`withRunLog` in `weeklyDigestRoute()`), so Settings → Health shows a
  "Monday digest" row and the usual failure and staleness alerts apply. A
  test call (`memberId` or `dryRun`) is not logged. A run where pushes were
  attempted but none was delivered (`sent` 0, `failed` > 0, e.g. every
  subscription expired) returns 500 so it logs as failed; a skip logs as ok
  with `message: "Skipped: <reason>"`. Its `CRON_JOBS` schedule carries
  `tz: "America/New_York"` and slot 11:00 UTC Monday (the summer hour);
  `previousExpectedSlot()` moves a `tz` slot an hour later on days the
  zone is on standard time, so the winter grace window starts at 12:00 UTC.

- **Daily game-day push** (`api/_lib/gameDay.js`, dispatched as
  `?action=game-day` in `api/push.js`, same `CRON_SECRET` gate; no new
  Serverless Function). vercel.json's `game-day` schedule POSTs
  `/api/push?action=game-day` at 11:00 `America/New_York` daily. One
  `sendPushToMember()` push per claimed member whose picks play today
  (Eastern date), deep-linked to `/?tab=scoreboard`, listing up to four
  games with Eastern start times ("Bears vs Packers 1:00 PM ET") plus
  "+N more". Nothing on a day with no games. Sources, one read per league
  per day, only for categories that have a subscribed member's pick:
  ESPN `/teams` + `/scoreboard?dates=YYYYMMDD` for NFL, NBA, NHL, MLB,
  MLS, NCAAF, NCAAB (preseason, finished, postponed and cancelled games
  dropped; bowl/tournament names from `notes`); ESPN PGA scoreboard
  (golfer in the field of a tournament running today, CUT/WD/DQ dropped);
  ESPN ATP scoreboard men's singles (matches ESPN has scheduled for
  today; later rounds often aren't scheduled at 11am, so this misses
  some); Jolpica for F1 (race day only). Actor, Actress, Musician,
  Country and Stock get nothing. Picks resolve to a team against the
  league's full team list (stored `external_id` first, as in scoring),
  then games are found by team id, so a pick never matches a different
  team that happens to play. A league whose read fails is skipped and
  named in `message`; every read failing throws (500). Skips:
  `no_active_season`, `offseason`, `no_subscription`, `no_games_today`.
  Logged in `cron_runs` as job `game-day` (Health row "Game-day pushes",
  `CRON_JOBS` slot 15:00 UTC in summer, 16:00 in winter); test calls (`memberId`,
  `dryRun`) aren't logged. Manual test: POST with the `CRON_SECRET`
  bearer and `{ "dryRun": true }`, or Settings → Push Test → "Game-day
  test" (`?action=test-member` with `kind: "game-day"`, commissioner
  session): a dry run for everyone, then that member's own push sent for
  real, plus a summary of members reached and leagues that couldn't be
  read. Like the real run, it sends nothing on a day none of the member's
  picks play (no "no games" or "couldn't read" push); the Settings row says
  why instead. Also not logged.
- **Shared pick matching** (`api/_lib/pickMatch.js`): the team and athlete
  matchers used by `update-sports.js` (pro teams), `update-college.js`
  (college teams, exported as `matchCollegeTeam`/`COLLEGE_NAME_ALIASES`)
  and `update-events.js` (`matchAthleteStrict`), moved unchanged so the
  game-day push matches picks exactly the way scoring does. The crons
  still re-export them on `module.exports` for their tests. The loose
  `matchAthlete()` stays in `update-events.js`.

## Calendar sync

- `api/_lib/calendarSync.js`, run as `?action=calendar-sync` in `api/push.js`
  (no new Serverless Function): daily from `vercel.json` (logged in
  `cron_runs` as `calendar-sync`), and by the commissioner's browser right
  after a draft is finalized (`syncCalendar()` in `src/utils/push.js`).
  Needs `supabase/phase30_calendar_sync.sql`; until then it skips.
- A season with no non-film rows gets the fixed list in
  `api/_lib/calendarTemplate.js`. Its dates are estimates, stored with
  `is_date_tbd` and shown as "TBD"; TBD rows are left out of the header's next
  event, the Monday digest and Path to 1st dates. **Keep the titles stable:**
  Path to 1st matches on them.
- Film rows mirror `film_entries` (the films the scoreboard counts), including
  date changes of any size. A film with no box office is dropped two weeks
  after release. Oscar night comes from Wikipedia; once confirmed, a move of
  more than 14 days is held and commissioners are told (Mondays).
- **Hand edits win.** A row is only managed while `event_date` equals
  `auto_date`. To set a date by hand, change `event_date` alone. To keep a
  film off the Calendar, delete it in Settings; a row deleted from the
  table comes back.
- Sports dates come from ESPN (`api/_lib/espnDates.js`, one entry per
  `event_key`) once it lists the event, and are rechecked daily until they
  pass. A date more than 14 days from the current one is held, same as above.
  ESPN has nothing for the NFL Draft, CFP Selection Day, Grammy nominations,
  Grammys or Oscar nominations; those stay TBD until set by hand (if the
  estimate is already right, set `is_date_tbd` to false instead).

## Draft day

- **Before a draft** the Draft tab is `DraftSetup.jsx`. Members see only the
  word and a box for their own guess; the roster, guesses, order and Start are
  commissioner-only. There is no local practice draft any more: `DraftTool.jsx`
  renders only a live `draft_sessions` row.
- **Guessing round** (`supabase/phase31_draft_guesses.sql`, `draftGuess.js`):
  both tables have no RLS policies; go through the four RPCs. Guesses stay
  hidden from everyone, the commissioner included, until guessing is closed,
  and then only the commissioner gets them. They're stripped from `draft_order`
  at Start because that row is public. Moves after "Calculate" are agreed
  handicaps, saved in `draft_guess_round.data` so a refresh keeps them.
- **Backups** (`draftBackup.js`): every device with the Draft tab open keeps the
  last 3 drafts for 7 days. The commissioner can resume one from the setup
  screen, or from a "Save backup" file. `cleanDraft()` rebuilds the row from
  `pick_history` and refuses one that doesn't add up. Restoring is an insert,
  so it can't replace a running draft; the clock comes back paused.
- **Readiness:** `?action=draft-readiness` in `api/push.js` (commissioner
  session) reports per member: email on the list, how they signed in, whether
  that account's email is the listed one, devices
  with alerts. It never returns an email.
- **Whose turn:** `LiveDraftBar.jsx` shows on every tab except Draft.
- **Export** (`draftExport.js`): teams, draft order and every pick in order.
  Commissioner-only, on Draft Complete and in Recap for any past season.

## League history

- Recap → League history (`LeagueHistory.jsx`, `leagueHistory.js`) is worked
  out from `picks.total` of every `archived` season on each view. Nothing is
  stored, so a finished season appears by itself after the next draft.

## Finalizing a draft

- `saveFinalizedDraft()` (`src/utils/finalizeDraft.js`): the current season
  stays active until the new season row (`status: "pending"`) and picks are
  saved; then one upsert archives it and activates the new one. Keep that
  order and that single request, so a failure never leaves zero or two active
  seasons. Finalize can always be pressed again, including when a save worked
  but its reply was lost.
- Open pages follow the switch: `App.jsx` reloads when the `draft_sessions`
  row is deleted, and moves `selectedYear` along when the active year changes.
- `fetchDraftSession()` returns `null` for "no live draft" and `undefined` for
  a failed read. Never treat `undefined` as "no draft".

## Draft-time pick lookup (autocomplete / "did you mean")

- Fixes a real gap: the categories with no closed option list (Actor,
  Actress, Musician, Stock) and the three sports whose curated dropdown is
  a popularity-trimmed subset of a bigger real league (NCAAF, NCAAB, MLS —
  see "Custom..." in `src/constants/pickOptions.js`) used to go straight
  to free text with nothing checking it until the scoring cron ran, weeks
  later, with no human watching. A misspelling either froze that
  category's score at zero forever with the only trace a Vercel log line
  no one reads, or — for Actor/Actress specifically — `findPersonId()`'s
  TMDB fuzzy-search fallback (`update-entertainment.js`) could silently
  attach a real but WRONG person's stats to the pick, no error at all.
  Country had the same problem until its own fix (see "Country" in the
  event reference above this file's Mixpanel section) gave it a real,
  closed dropdown; these five categories can't get that same fix because
  there's no small closed universe to enumerate — the fix here is a live
  lookup instead.
- `api/draft-lookup.js` is a read-only, on-demand resolver — no auth, no
  DB writes — hit from `DraftTool.jsx`'s "Custom..." field as the person
  types (350ms debounce), dispatched by `?category=actor|actress|
  musician|stock|team` (`&sport=ncaaf|ncaab|mls` for `team`) the same way
  `api/push.js` dispatches by `?action=` — see that file's own comment on
  why this has to be one file, not five: it's the 12th and last available
  function under the Hobby 12-cap (see "Push notifications" above).
- Actor/Actress hits TMDB's `/search/person` (same `TMDB_API_KEY` as
  `update-entertainment.js`); Musician hits MusicBrainz's `/ws/2/artist`
  (free, no key, requires a descriptive `User-Agent` per its usage
  policy); Stock hits Yahoo Finance's `/v1/finance/search` (free, no key —
  a different Yahoo endpoint than `update-stocks.js`'s own `/v8/finance/
  chart` price fetch, since that one needs an already-correct ticker and
  returns no company name, wrong shape for "search by whatever was
  typed"). `team` reuses `update-sports.js`'s `fetchESPNStandings`/
  `ESPN_LEAGUES` (MLS) and `update-college.js`'s `fetchESPNTeams`/
  `COLLEGE_LEAGUES` (NCAAF/NCAAB) — both files now attach those to their
  `module.exports` specifically so this endpoint has one live-fetch
  source of truth to call instead of a second copy of the ESPN URL/
  parsing that could drift, same reasoning as Country's shared
  `src/constants/countries.js`. Deliberately NOT reusing either file's own
  `matchTeam()` — that's single-best-match, built for resolving an
  already-fully-typed pick during scoring, not listing live candidates as
  someone types; this file does its own lightweight substring filter over
  the same fetched team list instead.
- Tennis/Golf/F1 are deliberately NOT covered — `update-events.js`'s
  matching for those depends on HTML-scraped ESPN pages, too slow/fragile
  to call synchronously from an autocomplete, and their curated dropdowns
  already cover the realistic field well enough that Custom is rarely
  reached for them anyway.
- The key design choice: a confirmed suggestion submits that candidate's
  own canonical label (`isCustom: false`, same path as a normal dropdown
  click) instead of the person's raw typed text. That's what actually
  closes both failure modes — a name picked this way is, by construction,
  one the scoring cron's exact/near-exact match path resolves on the
  first try, never needing TMDB's risky first-fuzzy-result fallback or
  leaving a typo to fail silently. Raw free text is still accepted exactly
  as before (Enter, or the Pick button with no suggestion chosen) for
  whenever there's genuinely no good match — this is additive, not a
  replacement for that escape hatch.
- **External IDs (roadmap 6a, `supabase/phase26_pick_external_ids.sql`):**
  each lookup candidate also carries `id` + `source` (`tmdb_person`,
  `musicbrainz_artist`, `ticker`, `espn_team`). A confirmed suggestion
  passes them through `submit_draft_pick`'s two optional trailing params
  into that pick's `pick_history` entry, and `handleFinalize` writes them
  to `picks.external_id`/`external_source` (null for curated dropdown and
  raw typed picks). Plumbing lives in `src/utils/draftPicks.js`; both the
  RPC call and the finalize insert fall back to the pre-phase26 shape if
  the SQL hasn't been run. **Crons (6b, `api/_lib/externalIds.js`):**
  update-sports (any league, `espn_team`, scoped to the pick's league),
  update-college (`espn_team`) and update-entertainment (`tmdb_person`)
  resolve by stored id first, but only trust it when the entity's name
  still equals the pick (normalized; teams also accept it when name
  matching against the whole league list lands on that same team), since the id is member-supplied and survives a Settings
  rename. Otherwise they warn and match by name as before. Picks are read
  through `selectPicks()`, which retries without the columns if phase26
  is missing. They also self-backfill: an exact, unambiguous name match
  (unique full/short team name, or a unique exact TMDB name; never a
  substring, location-only, abbreviation or TMDB first-result fallback)
  writes its id with `UPDATE ... WHERE external_id IS NULL`, never
  overwriting. Musician and Stock don't use ids: billboard scoring matches
  chart-entry text (chart rows carry no MBID) and a Stock pick already is
  its ticker.

## Cron run log, Health panel, failure alerts

- Every cron in `api/cron/` ends with
  `module.exports = require('../_lib/cronRuns').withRunLog('<job>', module.exports);`
  (keep it the last line: it copies helpers already attached to the export,
  e.g. `fetchESPNStandings` for `api/draft-lookup.js`). Each call that carries
  the real `CRON_SECRET` writes one `cron_runs` row
  (`supabase/phase28_cron_runs.sql`): job, `trigger` (`schedule` or
  `manual_refresh`, the latter set by `api/refresh-all.js` via the
  `x-fl-trigger` header), times, `ok` (status < 400 and no throw),
  `http_status`, a small `summary` of the response, `unmatched` picks
  (`{category, member_id, pick}`), `error`. Unauthorized calls (401s) are
  never logged, so strangers can't trip the alerts. The response body is
  sent unchanged, after the row is written; logging is try/caught and
  capped at 8s, and a missing table just logs one console line. Rows older
  than 90 days are pruned per job on insert.
- `unmatched` comes from the cron's own response. Common shape (read by
  `genericUnmatched()` for every job): `results[key].unmatched`, a list of
  pick strings (sports, no member id) or `{ member, pick, category? }`
  objects (college: not in ESPN's full team list; stocks: Yahoo 404s the
  ticker, while a ticker Yahoo knows but with no opening price goes in
  `results.Stock.missingOpenPrice` and `summary.missing_open_price`
  instead; events/country early-return skips). Plus job-specific readers of
  ranking rows: events (`espnMatch: 'Not found'`), country (GDP
  `'No data'`), entertainment (`status: 'not found on TMDB'`; keep `status`
  on its rankings). Tennis/Golf picks missing from ESPN's rankings list
  (ATP JSON stops at 150, the golf page at 200) are checked against ESPN's
  player search (`api/_lib/athleteSearch.js`): a real player ranked below
  the list keeps the last-place metric but gets `status:
  'below_ranking_list'`, record "Outside ESPN top N", and is not unmatched.
  Only a name the search can't find (or a failed search) stays unmatched.
  Billboard lists a Musician pick only when it has no chart weeks
  **and** its name looks wrong (`findMisspelledArtists()` in
  `api/_lib/artistNames.js`): one or two letters off a charting artist, or
  unknown to MusicBrainz, or known there only as an alias ("J-Lo"). Its
  entries can carry a `suggestion`, shown in Health as "Did you mean". When
  MusicBrainz doesn't answer (it is often "busy"), nothing is reported.
- `results[key].noneMatched: true` (with `category` when the key isn't the
  category, e.g. country's `gdp`) means every pick in that category failed
  at once, including a skip because the source returned no data at all
  (sports "no ESPN data", events "no data from any source"), which almost
  always means the source is down or changed shape,
  not misspellings. It's stored as `summary.none_matched`, shown on the
  job's Health row ("Nothing matched"), and kept out of the per-pick
  unmatched list (`spellingUnmatched()` in `src/utils/cronHealth.js`).
- Alerts (sent to commissioners' claimed member ids via `sendPushToMember()`,
  found from `profiles.role` plus `commissioner_emails`): a job's last 2 runs
  both failed; a category newly has no pick matched (source-outage wording);
  or a pick stayed unmatched across successful runs spanning 3+ days
  (skipped for a category whose current run matched nothing). Deduped
  statelessly: each fires only on the run where the condition first becomes
  true (`shouldAlertConsecutiveFailures`, `findNewlyNoneMatched`,
  `findNewlyStaleUnmatched`).
- **Last successful run of job X:** `getLastSuccessfulRun(supabase, 'X')` in
  `api/_lib/cronRuns.js`, i.e. `select started_at from cron_runs where
  job = 'X' and ok order by started_at desc limit 1`.
- Settings → Health (`SeasonSettings.jsx`, `?tab=settings&settings=health`
  opens it directly; alert pushes link there) shows per job last run, last
  success, failed/stale, plus the unmatched list. Staleness uses
  `CRON_JOBS` in `src/utils/cronHealth.js`, which must mirror
  `vercel.json`'s schedules (a test checks this). Opening the tab fires the
  existing `settings_mode_changed` with `mode: "health"`, no new event.

## Musician and Stock in a new season

- **Musician names** are matched by `artistMatches()` in
  `api/_lib/artistNames.js`, for charts and Grammys: whole words only, and
  accents and punctuation never count. The chart data drops accents
  ("Beyonce") but the draft's suggestions keep them ("Beyoncé").
- **Stock opening prices:** the first `update-stocks.js` run after a draft
  saves each pick's last close before draft day (Eastern date of
  `seasons.draft_date`) to `stock_prices.open_price`. An existing price is
  never replaced; correct one in Settings.
- **Stock dividends** count, as if reinvested, from the 2027 season; earlier
  seasons are price only (`countsDividends()` in `src/constants/stock.js`).
  `picks.metric` holds the full return and `stock_prices.pct_change` stays
  price only, so the app reads the metric for those seasons. Compute a return
  with `stockReturn()`, never from the two prices alone.
- **F1:** ESPN's standings page shows the previous season until the new one
  has standings, so its title's year has to match.

## Settings edits → Supabase

- Every Settings save goes through `handleSettingsSave` (`App.jsx`), which
  writes locks, paywalls, and (via `src/utils/seasonEdits.js`) any changed
  picks columns and detail rows. Detail rows are written through the
  commissioner-checked `replace_pick_detail_rows` RPC
  (`supabase/phase24_settings_detail_writes.sql`), never by opening table
  RLS. Country's Olympic medals (`country_olympics`) and Stock's prices
  (`stock_prices`) are single fields, not rows, and go through
  `update_pick_single_row` (`supabase/phase25_settings_single_row_writes.sql`)
  instead, writing only the changed columns; GDP and % change go to
  `picks.metric`. Stock `pct_change` is never written (it follows
  open/close; Settings shows it read-only). If you add an editable field to
  Settings, add it to `diffSeasonEdits`/`DETAIL_TABLES`/`SINGLE_ROW_TABLES`
  too, or it will silently stay local. The crons that rebuild a pick's rows
  from scratch (`update-entertainment.js` films, `update-billboard.js` songs)
  keep Settings' row and field locks via `api/_lib/rowLocks.js`, before
  totals are computed, so a locked film or song counts toward the ranking.
  Settings never sets a lock on its
  own: an edited value the next cron run would recompute (Country GDP and
  Olympics, Stock close price) only sticks if the commissioner locks it.
- Breakdown rows for Tennis/Golf/F1 (`event_majors`) are also written by
  `update-events.js`; see "Breakdown rows" in `docs/bonus-automation.md`.

- Grammy lines (`music_grammys`) and the Musician bonus are written by
  `update-billboard.js`, nominations as soon as they're announced; the bonus
  is the sum of the pick's rows. Covers 7 categories (`GRAMMY_CATEGORIES`).
  See "Grammy nominations score when announced" in `docs/bonus-automation.md`.

## Actor/Actress film rows (`update-entertainment.js`)

- Each credit in the fantasy-year window costs one TMDB call,
  `/movie/{id}?append_to_response=external_ids,release_dates`
  (`getMovieDetails`): box office, IMDb id and release types together,
  inside the existing `mapWithConcurrency` limits and the 40-starts/s TMDB
  pacer.
- **Noise rule:** a credit is kept if it has a theatrical release (TMDB
  release type 2 or 3) in any country, past or scheduled, **or** any box
  office (fetched, the pick's stored row, or the sibling-pick borrow).
  Score is box office × RT, so dropping a credit can never change a score.
  A `NON_FILM_PATTERNS` title with no box office is also dropped. Unknown
  release types (details call failed, or no `release_dates` in the
  response) never drop a film on their own. The old genre/vote/"Becoming
  {name}" heuristics were removed: release types cover them. A real film
  with no release dates entered on TMDB yet is dropped until TMDB adds one
  (it has no box office, so nothing is lost).
- Title dedup runs after the details call and prefers the copy with box
  office, then the non-noise one, then the theatrical one, then the longer
  title. Titles match on whole words, so "Her" isn't inside "Brothers". The kept
  credit carries the dropped copies' titles (`aliases`), so
  the stored-row and sibling-pick box office/RT fallbacks look under them
  too, and a stored row under an alias is replaced, not kept twice. Sibling
  borrowing only looks at this season's picks.
- Oscar names match on whole words, ignoring accents and punctuation
  (`namesMatch()`), so a pick typed "Penelope Cruz" still gets its bonus.
- Stored rows whose title was dropped as noise are removed on the next run,
  never a row-locked or field-locked one, never one with box office, and
  never when it would shift a later locked row's position.
- **RT:** OMDb by IMDb id (`i=tt…`); title + year only for a film with no
  IMDb id. `null` (failed lookup, including "Incorrect IMDb ID.") keeps the
  stored value; `0` is a real "no rating". At most one OMDb call per kept
  film (free tier: 1,000/day); none for a credit about to be dropped. A
  likely-noise credit that is kept after all (stored or borrowed box office)
  and has no RT gets its one OMDb call from the handler.
- **OMDb cache on manual Refresh:** on a `manual_refresh` run (the
  `x-fl-trigger` header), a film released 60+ days ago
  (`OMDB_CACHE_MIN_AGE_DAYS`) with a stored RT above 0 for that pick reuses
  the stored value and makes no OMDb call (`cachedRTFor()`, one
  `film_entries` read per run). Scheduled runs still look every film up, so
  RT keeps refreshing weekly. A stored 0 is always looked up again; a failed
  stored read means no cache. `results[category].omdbCached` counts the
  hits and is kept in the run log summary.
- **Commissioner deletions stick:** deleting a film row in Settings also
  writes `"<cat>|<owner>|exclude|<lowercased title>"` into `seasons.locks`
  (`filmExclusionKey()` in `helpers.js`). The cron skips that title for that
  pick (`excludedFilmTitles()`), applied after dedup to the kept title and
  every duplicate title folded into it. It shows in Settings →
  Locks as "deleted film", where Restore removes it; `hasAnyLock()` ignores
  these keys. No SQL: it rides on the existing locks save.
- **Upcoming:** a film whose `release_date` (`MM-DD-YY`, parsed by
  `src/utils/filmDates.js`) is after today shows "Upcoming" in place of its
  $0 / 0% values on the Scoreboard, and an Upcoming tag in Settings.
- Re-releases with their own TMDB entry and theatrical date (e.g. "Avengers
  Endgame: Encore") count, per league rule.

## Fantasy-year boundaries (league rules — read before touching any cron's date logic)

- **The Oscars are the last scored event of every fantasy year.** The
  {Y} season ends on the night of the {Y+1} Academy Awards (2026 → 99th
  Oscars, Mar 14 2027). That date moves yearly, so `api/_lib/fantasyYear.js`
  resolves it live from Wikipedia; `seasons.fy_end` is only the fallback.
  `update-entertainment.js` scores only the {Y+1} ceremony for season Y.
- **A season's window is `seasons.fy_start` → `fy_end`.** From the 2027
  season on, `fy_start` is draft day: finalizing a draft (`DraftTool.jsx`,
  via `newSeasonWindow()` in `src/utils/seasonDates.js`) sets it to the
  drafter's local date, and `fy_end` to March 31 of the next year (only a
  fallback; the crons use the live Oscar date). Dates already on the row
  are kept. 2026 is the one exception, with a deliberate `fy_start` of
  2026-02-13 entered by hand.
- **Pro playoff bonuses only count games on or after `fy_start`**
  (`playedSince()` in `update-sports.js`). In March ESPN still shows the last
  Super Bowl, which belongs to the previous season.
- **The active season switches only at the next draft**, which can be on
  Oscar day itself. `update-entertainment.js` therefore also settles the
  prior season's Oscars for 30 days after that ceremony.
- **Base = the season that starts during the fantasy year; bonus = the most
  recently finished postseason.** NBA/NHL/NCAAB for 2026: base is the
  2026-27 regular season, bonus is the spring-2026 playoffs/tournament.
  The March 2027 NCAA tournament and 2027 F1 Australian GP belong to the 2027
  season. Tennis/Golf majors use the same draft→Oscars window: the 2026
  Tennis "year" is French Open 2026 → Australian Open Jan 2027 (see "Which
  majors count" in `docs/bonus-automation.md`). College postseason lookups pin ESPN `season=seasonYear` for this.
  Golf base freezes on Aug 31 and stays frozen until the next draft
  (`isGolfActive()` in `update-events.js`), not just until Jan 1.
  Don't auto-lock NBA/NHL base on regular-season end (see `AUTO_LOCK_RULES`).
  NBA/NHL base scores Oct–Feb plus March through Oscar night, the latter
  only while the ending season is still active (`extendBaseToOscarNight`).
- **MLS changes by fantasy year** (`api/_lib/mlsSeason.js`). 2027 scores only
  the February-May 2027 sprint season, for both base and bonus; the July 2027
  regular season is never scored. From 2028 on it works like NBA/NHL: bonus is
  that May's MLS Cup, base is the season starting that July, through Oscar
  night.

## Build-time season snapshot (first-paint content for visitors, crawlers, link previews)

- This app is a pure client-rendered SPA (`src/index.js` does a plain
  `ReactDOM.createRoot(...).render(...)`, no SSR). Every visit starts from
  an empty `<div id="root">` and waits on a live Supabase fetch
  (`loadSeason()` in `App.jsx`) before any real content exists — a
  returning visitor on the same device skips that wait via the
  `readCachedActiveSeason()` localStorage cache, but a first-ever visit
  (and every search crawler's or link-preview fetcher's visit, by
  definition) has nothing to seed from and sits on the "Loading scores..."
  spinner for however long that fetch takes. Confirmed directly: the same
  URL returned either literally nothing but that spinner text, or the full
  real page, depending only on how long the fetch was given to resolve
  before the page was read. (First found during an AdSense review; the ads
  are gone, but first paint, search and link previews still need this.)
- Fix: `scripts/build-preload-snapshot.js` runs as part of `npm run build`
  (wired in `package.json`, before `react-scripts build`; failure-safe —
  every error path just leaves the build's existing
  `public/preload-season.js` alone rather than ever failing the build).
  It does the same public, anon-key `seasons`/`members`/`picks` read
  `fetchSeasonFromSupabase()` does for the active season and writes a
  minimal real snapshot (`categories` only — not the much larger
  `detailedData` or `projections`, both of which `Scoreboard.jsx` already
  treats as optional on every normal page load) to
  `public/preload-season.js` as `window.__PRELOADED_SEASON__` +
  `window.__PRELOADED_SEASON_GENERATED_AT__`. That file is loaded via a
  plain blocking `<script>` tag in `index.html`'s `<head>` (before the app
  bundle, which is injected at the end of `<body>`), so the global is
  guaranteed to exist by the time `App.jsx`'s first render reads it.
- The same file also starts the live-scores request
  (`window.__EARLY_SEASON_FETCH__`), so it runs while the app's code is still
  downloading. `fetchSeasonViaRpc()` uses it for the first load only and makes
  its own request if it failed. This, not frequent redeploys, is what keeps
  the snapshot from showing for long.
- `readPreloadedSeason()` (`storage.js`) reads it back.`App.jsx`'s four
  first-paint state initializers (`activeSeason`, `loaded`, `lastUpdated`,
  `dataSource`) and `loadSeason()`'s own supabase→local→hardcoded fallback
  chain all fall back to it — **after** the localStorage cache, **before**
  the fully-synthetic `build2025()` stub — so every visitor's very first
  paint has real member names and real scores already on screen, no
  network wait, while the live fetch still runs immediately after and
  overwrites it with current data. `dataSource: "prebuilt"` (status line
  shows "Preview") is this path; it can be as stale as the last deploy,
  which is why it's a step below `"local"` (a per-device cache of an
  actually-succeeded live fetch, not a build-time snapshot) in every
  fallback chain, never a replacement for the live fetch.
- Committed `public/preload-season.js` is a `window.__PRELOADED_SEASON__ =
  null;` placeholder — what local `npm start` sees (the snapshot script
  only runs as part of `npm run build`), and what production falls back to
  if the snapshot script's own Supabase read ever fails. Either way,
  `readPreloadedSeason()` already treats `null` as "nothing to preload,"
  so this degrades to exactly the app's pre-existing behavior.

## Governance

- No consent gate is implemented. This is a private ~12-person friend
  league, not a public product with known EU/California users — if that
  ever changes, add `opt_out_tracking_by_default: true` to `init()` in
  `analytics.js` and gate `opt_in_tracking()` behind explicit consent
  before shipping to a wider audience.
- Populate Lexicon descriptions for each event/property in the Mixpanel
  UI as they're reviewed — not yet done as of this file's creation.
