# Fantasy Life — Improvement Roadmap

Started 2026-12-08 from a full review of the codebase. Items are ordered by
priority: correctness and "it just works" first, speed second, new features
last. Each item lists the problem, the evidence in the code, the fix, and
its status. Confidence levels are given where a claim is an estimate.

| # | Item | Area | Status |
|---|------|------|--------|
| 1 | Reload the scoreboard after resume / realtime reconnect | Reliability | ✅ Done (#112) |
| 2 | Entertainment cron: fail safe, add timeouts, then speed up; cap OMDb use from manual Refresh | Reliability + perf | ✅ Done (#113, #120, #124) |
| 3 | Cron run log + commissioner Health panel + failure alerts | Automation | ✅ Done (#121) |
| 4 | Load archived seasons on demand | Perf | ✅ Done (#118) |
| 5 | CI that runs tests, plus scoring-engine tests | Reliability | ✅ Done (#116) |
| 6 | Store external IDs on picks (stop re-matching by name) | Correctness | ✅ Done (#117, #125, #126) |
| 7 | One-round-trip season query | Perf | ✅ Done (#114) |
| 8 | Monday morning digest push | Product | ✅ Done (#115) · first send Mon Dec 14 |
| 9 | "What do I need?" (Path to 1st) on the Scoreboard | Product | ✅ Built |
| — | Backlog: smaller perf items, cleanup, product ideas | Mixed | Backlog |

Each item is built in its own Claude Code session and PR. Migrations:
phase26 (6a), phase27 (7) and phase28 (3). New ones are run by hand in the
Supabase SQL editor; each file is idempotent.

**SQL to run:** none. Phases 26-31 are live (checked 2027-01-01).

**Check after deploy:** item 8's schedule is the first in `vercel.json`
with a query string in `path` (`/api/push?action=weekly-digest`). If the
Monday run in Vercel's Schedules tab returns `404 Unknown push action`,
the query string was dropped; add a `rewrites` entry from a flat path.
The daily `game-day` schedule (`/api/push?action=game-day`) uses the same
pattern; the Monday digest's first logged run shows whether it works.

---

## 1. Reload the scoreboard after resume / reconnect ✅

**Problem.** Supabase Realtime does not replay changes missed while the
socket was down. The app's `visibilitychange` handler only re-checked
auth, not season data, and the scoreboard channel had no reconnect
handling. A phone (or Home Screen PWA) that slept through a cron run kept
showing old scores until a manual Refresh.

**Fix (shipped).** The scoreboard realtime effect in `src/App.jsx` now
runs one catch-up reload when the channel resubscribes after a drop, when
the page becomes visible after 2+ minutes hidden, or on a bfcache restore.
It goes through the existing debounced `scheduleReload`, so the
"updating" chip behaves as before. `season_loaded` gained `trigger:
"resume"` and `"reconnect"`.

**Verified.** Build + tests pass; headless browser check: 30s hidden → no
reload, 10 min hidden → exactly one. The reconnect path was not exercised
directly (same pattern as `subscribeDraftSession`); check on a real phone
by toggling airplane mode for a minute.

---

## 2. Entertainment cron: fail safe first, then fast; cap OMDb use

2a and 2b shipped in #113 (failed lookups keep stored values, fetch
timeouts and one retry, fail closed on unreadable stored films).

Do these in order. Correctness comes before speed.

### 2a. A failed fetch must never be saved as a zero (highest priority)

**Problem.** In `api/cron/update-entertainment.js`, `getBoxOffice()`
returns `0` on any failure (TMDB error, 429, network blip). Box office has
no fallback to the pick's own stored value (only Rotten Tomatoes does, via
`existingRT`), only to a sibling pick with the same title, which usually
doesn't exist. The film scores 0, `film_entries` is rewritten, the pick's
total drops, the category is re-ranked, a `score_events` row is written,
and the member gets a push saying their score fell. The next good run
reverses it, with another event and push. `getActorFilms()` likewise
returns no films on failure. Only `findPersonId()` fails safe today.

**Fix.**
- `getBoxOffice()` / `getRTScore()` return `null` on failure, `0` only when
  the source really reports none.
- On `null`: use this pick's stored value, then a sibling's, and only
  then 0.
- If `getActorFilms()` fails, leave the pick untouched this run (same as
  `findPersonId()` does).
- Test: a simulated failed TMDB response leaves the stored score unchanged.
- Then audit the other crons for the same failure-becomes-zero pattern
  (not yet verified in them).

### 2b. Timeouts and one retry

Every `fetch` in the TMDB/OMDb helpers has no timeout, so one hung request
can eat the whole function budget (and `film_entries` is delete-then-insert,
so a kill between the two leaves the pick with no films until the next run).
Add `AbortSignal.timeout(8000)` everywhere and one retry with a short
backoff on 429/5xx.

### 2c. Remove the fixed pauses and parallelize lightly

The cron sleeps 250ms after the person lookup and the film list, plus
250ms + 200ms per film. At ~24 picks × ~5 films that is about **66 seconds
of sleeping**. No documented reason exists for these: TMDB allows roughly
40–50 requests/second and OMDb's free tier limits calls per day, not per
second. Remove them and process ~4 picks at a time. Expected run time:
~60–90s → ~10–15s (moderate confidence). Only do this after 2a, since
removing pauses slightly raises 429 risk and 429s are currently saved as
zeros.

### 2d. Per-job cooldowns in manual Refresh (OMDb quota)

**Problem.** `/api/refresh-all` is open to anyone with a 2-minute cooldown
and runs all seven data jobs every time. Entertainment makes one OMDb call
per film per pick (~70–150 per run, estimated); OMDb free tier is 1,000
calls/day, so roughly 7–14 manual refreshes in a day could exhaust it
(moderate confidence). Billboard data changes weekly and Country monthly,
yet both are re-scraped on every Refresh.

**Fix.** Per-job minimum intervals inside `refresh-all`: sports, college,
stocks, events ~10 min; entertainment and billboard ~24h; country ~7 days.
Optionally cache OMDb results for films released more than ~60 days ago.

---

## 3. Cron run log, Health panel, failure alerts

**Problem.** Cron failures and unmatched picks only appear in Vercel logs
(87 `console.error`/`console.warn` calls under `api/`), which nobody reads.
Each cron already builds a per-category status (`'not found on TMDB'`,
`skipped`, `bonus_only`) and discards it.

**Fix.**
- `cron_runs` table: job, started_at, finished_at, ok, summary JSON,
  unmatched picks. Keep 90 days (one-line daily delete).
- Settings → "Health" tab: last successful run per job, stale categories,
  unmatched picks.
- Push the commissioner when a job fails twice in a row or a pick stays
  unmatched for 3+ days (reuse `sendPushToMember()`).

**Supabase capacity.** No plan limits table count. Free plan limits the
database to 500 MB; this table would be ~20–50 MB/year unpruned, under
~10 MB with 90-day retention (estimate). Check current size before adding:

```sql
select pg_size_pretty(pg_database_size(current_database()));
select relname, pg_size_pretty(pg_total_relation_size(relid)) as size
from pg_catalog.pg_statio_user_tables
order by pg_total_relation_size(relid) desc limit 10;
```

Egress (Free: 5 GB/month) is the more likely limit to watch, and items 4
and 7 reduce it.

**Constraint.** `api/` is at the Vercel Hobby 12-function cap. Any new
endpoint must go into an existing dispatcher file (`api/push.js`-style
`?action=`) or this needs a plan upgrade.

---

## 4. Load archived seasons on demand

**Problem.** `App.jsx`'s mount effect fetches every archived season in
full (season, members, picks, seven detail tables; about 10 queries in 3
round trips each) for every visitor, even though archived seasons are only
used from the season picker. Confirmed in a browser: page load makes one
`picks` fetch per season.

**Fix.** Load only the list of archived years on mount; fetch a full season
when it's selected, then cache it.

---

## 5. CI tests and scoring-engine tests

**Problem.** `.github/workflows/` only has the Claude workflows; nothing
runs `npm test`. There are 3 test files, all frontend. The scoring
engines have the worst bug history (`FIX 1`–`FIX 8` in
`update-sports.js`, PRs #107–#111) and no tests.

**Fix.** A GitHub Action running `CI=true npm test` and `CI=true npm run
build` on every PR. Fixture-based tests (saved ESPN/TMDB responses) for
`matchTeam`, tie-averaged ranking, and playoff-round classification.

---

## 6. Store external IDs on picks

**Problem.** Every cron re-resolves free-text pick names on every run:
prefix stripping and alias tables in `update-sports.js` (whose header
records a bug where all 48 major-league picks failed to match), and
`findPersonId()` TMDB fuzzy search in `update-entertainment.js`, which can
attach the wrong person's stats. `api/draft-lookup.js` already finds the
exact entity at draft time and then discards its ID.

**Fix.** Add `picks.external_id` + `picks.external_source`. The draft
autocomplete stores the ID (ESPN team id, TMDB person id, MusicBrainz id,
ticker). Crons use the ID when present and fall back to name matching.
Backfill the current season once. Needs a migration; largest item here.

Known name-matching misses for 6b to cover (found by item 5's tests,
`test.todo` in #116): MLS "Sporting KC", MLS "Montreal" (ESPN "CF
Montréal"), MLB "ARI D-backs". All are draft dropdown options; none is a
2026 pick (checked live: every 2026 MLB/MLS pick has a record and score),
so this is a future-draft risk only.

---

## 7. One-round-trip season query

**Problem.** Every realtime event makes every open device run
`fetchSeasonFromSupabase()`: 3 sequential round trips plus every detail
row. A manual Refresh writes in several bursts over up to 120s, each one
triggering another full reload per device.

**Fix (preferred).** A Postgres function `get_season_payload(year)` that
returns the assembled JSON in one round trip. Alternative: on realtime
events re-fetch only `picks` totals and load detail rows on row expand.

---

## 8. Monday morning digest push

Weekly push per claimed member: their rank and week-over-week change (from
`score_history`), the league's biggest mover (`biggest_score_movers`), and
upcoming scoring events from the Calendar. Directly drives the Value
Moment in `AGENTS.md` (weekly scoreboard view). Needs a scheduled job and
must fit under the 12-function cap (see item 3).

---

## Backlog

**Performance**
- ✅ Pinterest tag removed (script, pixel, `p:domain_verify` meta) in #128.
- ✅ AdSense removed (`AdUnit`, `ads.txt`, unfilled-slot CSS, privacy
  policy section) in #128. The boot splash copy and preload snapshot stay
  for first paint, crawlers and link previews.
- ✅ The ~126 KB lazy chunk was Mixpanel's default build, mostly its session
  recorder. The core build is 36 KB.
- ✅ The preload snapshot can be days old, so the page now asks for live
  scores before the app's code has downloaded. On a simulated slow phone
  live scores appear about 0.45s sooner.
- ✅ First visit loaded the app twice: the service worker's first
  `clientsClaim()` fired `controllerchange`, which reloaded the page.
  Fixed in #122 (reload only when an existing worker is replaced).
- ✅ Cache OMDb results for films released more than ~60 days ago (deferred
  from 2d). 2d's cooldown limits Refresh to one *successful* entertainment
  run per 24h; a failed run sets no cooldown, so repeated Refreshes after
  failures could still spend OMDb calls. Done: a manual Refresh reuses the
  stored RT for those films; scheduled runs still look every film up.
- ✅ Misspelled musicians now show in Health with a "Did you mean" hint. An
  artist who just hasn't charted isn't flagged. Musician and Stock don't use
  stored ids (chart rows have no MusicBrainz id; a Stock id is its ticker).
- `refreshCooldowns.js` recognizes no-data cron runs by message text
  (`NO_DATA_MESSAGES`, test-guarded). Returning non-200 for those runs
  would remove the coupling.
- ✅ Trends points come only from the daily scheduled snapshot, not Refresh.

**Maintainability**
- ✅ Cron helpers shared in `api/_lib/` (see "Shared cron code" in
  `AGENTS.md`).
- ✅ A cron that can't read the season, members or picks now fails (500), so
  Health shows it. Before, it logged a success, and a failed members read
  also ignored every lock for that run.
- ✅ A run with any failed score or breakdown write now fails too (500).
- ✅ Full rehearsal of the 2027 draft on a local copy of the database (180
  picks on four devices, finalize with failures, scoring jobs through Feb
  2028). Fixed: 20-second sign-in stalls, finalize leaving zero or two active
  seasons, a dropped request hiding a live draft, open pages staying on the
  old season, and last season's Super Bowl scoring for new NFL picks.
- ✅ Second rehearsal pass, with Golf, F1, Billboard, GDP, stock-price and
  projection sources. Fixed: nothing filled in a new season's opening stock
  prices, accented musicians chosen from the draft's suggestions scored 0
  weeks, short names like "Pink" got other artists' weeks, and F1 scored last
  season's standings. Still to do: a practice draft on two real phones.
- ✅ Film rehearsal, draft day to Oscar night 2028. Fixed: names typed without
  accents missed Oscar bonuses, a short title could be dropped as a duplicate of
  a longer word ("Her" in "Brothers"), and a new film could borrow a past
  season's numbers through a shared title. RT scores, 2027 box office and Oscar
  pages were simulated.
- Trim change-history prose from code comments (`App.jsx` is 1,674 lines);
  keep the "why", move PR history to commit messages.
- Plan for the Vercel 12-function cap: consolidate further or upgrade.

**Product ideas**
- ✅ Game-day pushes: one 11am Eastern push per member on days their
  picks play, from ESPN daily scoreboards and Jolpica (per game, not
  Calendar data). Tennis covers only matches ESPN has scheduled by 11am.
- ✅ All-time league history (Recap tab): champions, standings, record book.
- ✅ Draft day: member guesses, turn alerts, full export, resumable drafts.
- ✅ "What do I need?" view (Path to 1st): see `docs/projections-feature-plan.md`.
- ✅ New seasons get a Calendar at the draft, and film dates stay current
  (`api/_lib/calendarSync.js`). Sports dates are confirmed from ESPN.
- ✅ MLS scoring follows the league's 2027 calendar change
  (`api/_lib/mlsSeason.js`).
- Before the May 2028 MLS playoffs: the first two rounds become two-game,
  total-goals series. Points come out right, but a team that wins one game and
  loses the other would read "series live". Add goal totals once MLS publishes
  its tiebreaker. Also check ESPN's round names, and update the MLS bonus text
  in `src/constants/categories.js` (no more conference rounds).
- Pro Bowl / All-Star bonus stays manual (1 point, once a year).

## Open questions

- ✅ Are ads meant to earn real revenue? No; AdSense and Pinterest removed
  in #128.
- Has a scoring error actually reached the scoreboard this season? If yes,
  items 3 and 6 move up.
