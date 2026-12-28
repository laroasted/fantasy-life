# Projections — design & category-by-category automation plan

## Why this is harder than fantasy football

Every other fantasy app (ESPN, Yahoo, Sleeper) scores additively: your
players' points don't depend on what anyone else owns. **This league
doesn't.** Every category in `CATEGORY_ORDER` scores by *relative rank*:
`base = totalMembers - position`, with ties averaged
(`assignBasePointsWithTiebreaker` / `assignBasePointsWithTies`, duplicated
across every `api/cron/update-*.js` file). A pick's points depend on where
its underlying metric (win%, ranking points, chart weeks, BO×RT, GDP
growth) lands *relative to the other 11 picks in that category*, not on an
absolute scale.

That means a projection can't just sum "expected points" per member like a
football app does. The engine has to:

1. Project the underlying **metric** for every pick in a category (not the
   points).
2. **Re-rank** the projected metrics against each other.
3. Re-derive base points from that projected rank, using the exact same
   tie-averaging rule the real scoring crons use.
4. Add projected **bonus** separately — bonus events (win the Super Bowl,
   win a major, win an Oscar) are one-time binary outcomes, not a
   continuous metric, so they're modeled as expected value from a win
   probability, not from a trend line.

Locked fields are a fixed point, not a variable: once the commissioner
locks a `base`/`bonus`/`metric` field because the real outcome happened
(see `isFieldLocked` in `src/utils/helpers.js`), the projection must use
that locked value as-is, not simulate over it. Projecting something that
already happened is a bug, not a feature.

## Method: Monte Carlo, not a single point estimate

Per user decision, the engine runs **N=2,000 simulations per category**
per cron run. Each simulation draws a random "rest of season" outcome for
every pick (per the category-specific model below), computes that
simulation's rank-based base points + sampled bonus, and totals it. Across
all simulations we keep:

- `projected_base`, `projected_bonus_ev`, `projected_total` — the mean
- `p10` / `p50` / `p90` of `projected_total` — the spread, for a range band
  in the UI (this is the "surprises happen" part — a tight band means the
  outcome is close to locked in, a wide band means anything could happen)

This is intentionally more work than a deterministic estimate, because a
single number would misrepresent exactly the dynamic that makes this fun
(golf's done, basketball/hockey base points just started, a dozen majors
and awards shows are still live).

## Confidence tiers (per category) — what's real vs. what's a guess

| Category | Metric projection | Bonus EV source | Confidence |
|---|---|---|---|
| NFL/NBA/MLB/NHL/MLS | ESPN power index / BPI (`sports.core.api.espn.com/.../powerindex`) if reachable, else regression-to-mean extrapolation of current win% with binomial variance over games remaining | Kalshi/Polymarket championship market, found by **keyword search** (`"Super Bowl"`, `"NBA Finals"`, etc.) against `gamma-api.polymarket.com/events` and `external-api.kalshi.com/trade-api/v2/markets` — never a hardcoded ticker, since tickers change every season | **Medium** — ESPN's power-index endpoint and both markets are documented as public/free but were not live-reachable from this build sandbox (network policy blocks `sports.core.api.espn.com` and `gamma-api.polymarket.com` here); the parsing will very likely need the same kind of iteration the existing `update-sports.js`/`update-events.js`/`update-billboard.js` changelogs show once it runs on Vercel against real traffic |
| Tennis/Golf/F1 | Linear extrapolation of the picked athlete's own points-per-event rate × events remaining (ranking points are already a live cumulative metric, so this is closer to "continue the trend" than a true forecast) | Tennis: Kalshi/Polymarket keyword search for the remaining major. Golf/F1: **no bonusConfig** — Golf has no majors left this year; F1's real bonus rule is per-podium across 4 specific featured races (AUS/MIA/ATX/LV), not a season-championship market, so a generic "F1 champion" search would model the wrong event (caught live — see "Caught via live testing" below) | **Medium** for Tennis; Golf/F1 bonus is just the already-banked value held flat, deliberately not simulated further |
| Actor/Actress | TMDB upcoming-release discovery (reusing the existing `TMDB_API_KEY`) for titles releasing inside the remaining Fantasy Year window; box office is a wide log-normal band **anchored on the film's own disclosed TMDB budget** when a studio has registered one (median guess ≈ 2.2× budget — a rough industry rule of thumb, still a guess) and falls back to a flat $40M median otherwise; RT is centered on the actor's **own already-scored films this season** (`film_entries`, real data) rather than a flat number, falling back to a generic 55 only when they have no scored films yet | Polymarket "Academy Awards" market search, only ever populated close to the ceremony | **Low** — explicitly labeled as such in the stored record (`confidence: "low"`). Still a genuine guess, not a forecast — real signals (budget, own RT history) narrow and center the guess where available, they don't turn it into one. Don't let the UI present it with the same visual confidence as the sports numbers. |
| Musician | Decay-curve regression fit to the artist's **own already-cached** `billboard_weeks`/`music_songs` history (this is the one category where we already have months of real, collected data — no new external dependency) | Polymarket "Grammy" market search | **Medium-high for base** (real historical data), **low for bonus** (depends entirely on whether a Grammy market exists yet) |
| Country | None needed — `update-country.js` now fetches GDP growth live from the IMF DataMapper API every run (`gdp_forecasts` is a cache/fallback, not the source), but IMF only republishes WEO forecasts twice a year, so the "projection" is still just the current value with zero variance | Olympics bonus = 0 unless the season window contains an Olympics | **Deterministic** (correctly reflects that this number doesn't move intra-season) |
| Stock | **(2026-12, superseded — see "Stock: real volatility-based swing" below)** Originally not modeled at all: `method: "trend_only"`, `confidence: "not_a_projection"`, held flat. The product call this row used to defer to a human for ("if you want this changed, that's a product call") was made explicitly — now runs through the real Monte Carlo pipeline with a zero-mean spread sized from the pick's own historical daily volatility, confidence held at `"low"` rather than presented at sports-model weight | n/a (category has no bonus) | **Low** — a real, data-derived spread, not an invented trend, but still a short-horizon normal-return approximation of something genuinely fat-tailed, so it's deliberately not shown with the same confidence as a sports win% model |

## Schema (`supabase/phase5_projections.sql`)

- `projections` — one row per `pick_id` per cron run: `projected_metric`,
  `projected_base`, `projected_bonus_ev`, `projected_total`, `p10`, `p50`,
  `p90`, `method`, `confidence`, `source_detail` (free text — which odds
  market/endpoint it used, or why it fell back), `computed_at`.
- `projection_runs` — one row per cron invocation per category, for
  observability: `status`, `detail` (jsonb), mirroring the existing
  `data_refresh_triggered` analytics event's shape.

Both are append/upsert-only from the service-role cron, RLS-readable by
anon/authenticated — same pattern as `score_history` in
`phase2_score_history.sql`.

## Orchestrator: `api/cron/update-projections.js`

Runs after the category crons (reads their output), never writes to
`picks` — read-only with respect to real scores, exactly like
`snapshot-scores.js`. On any fetch failure for a given pick/category, it
degrades to `confidence: "unavailable"` and stores the *current* actual
value as the projection rather than guessing — it never fabricates a
number it couldn't source, the same rule the rest of this codebase
already follows (`validateAndCleanEntries` in `update-billboard.js`
rejecting a whole batch rather than writing garbage).

## UI

v1 ships as a **toggle on the existing Scoreboard "Overall" view**
(current vs. projected-final), per your call that it's the more common
fantasy-sports pattern and the lower-lift option. A dedicated "Projections"
tab with full per-category breakdowns (closer to how ESPN/Sleeper show
projected-vs-live side by side) is the natural fast-follow — same data,
just a second surface — and is **not built in this pass**; flagging that
explicitly rather than quietly dropping it.

## New Mixpanel events

- `projections_toggled` — `{ surface, is_enabled, season_year }`

Added to `src/utils/analytics.js`'s `EVENTS` object and this repo's
`AGENTS.md` event reference table per the existing "Adding a new event"
procedure.

## Known limitations / what I could not verify from this build

- Could not live-test ESPN's power-index endpoint, Kalshi's public API, or
  Polymarket's Gamma API from this sandbox — its network policy denied
  `sports.core.api.espn.com` and `gamma-api.polymarket.com` (confirmed via
  `$HTTPS_PROXY/__agentproxy/status`, which logged `connect_rejected`/403
  for both). Their existence and no-auth read access is confirmed from
  each provider's own current documentation, not from a live response I
  captured. The production Vercel functions have normal outbound network
  access (the existing crons already hit ESPN, TMDB, OMDB, Billboard,
  Jolpica successfully), so this should work there, but expect the same
  kind of iterate-after-deploy fixing visible in this repo's own cron
  changelogs.
- Actor/Actress box office and Musician unannounced-release risk are
  genuine guesses with wide uncertainty bands, not real forecasts — labeled
  `confidence: "low"` deliberately so the UI can (and should) visually
  de-emphasize them relative to the sports numbers.
- Stock now runs through Monte Carlo too (2026-12) — see "Stock: real
  volatility-based swing" below and the table above.
- **Bonus EV models a single binary event** (win the title, or don't)
  against one odds market's probability. The real bonus schedule
  (`CATEGORY_BONUS_RULES`) pays out smaller tiers for a conference
  championship loss, a divisional loss, etc. — those smaller tiers
  usually add up to more total bonus points league-wide than the single
  championship does. This systematically understates projected bonus EV
  for every pick except the eventual champion/favorite. Flagged in
  `source_detail` as `bonus_ev_models_title_win_only` rather than left
  implicit. Fixing it properly needs either a per-round odds lookup (more
  unverified-shape surface area) or a structured points-per-round table
  to interpolate from title odds alone — future work.

## Caught in self-review before first deploy

A few bugs were caught and fixed by re-reading this file adversarially
before the first live run, worth recording so they don't quietly get
reintroduced:

- The championship-odds lookup was searching a betting market's outcome
  text for the **league member's name** (e.g. "LaRosa") instead of the
  **picked team's name** (e.g. "Kansas City Chiefs"). No market will ever
  mention a member's name, so this would have silently zeroed out every
  sport's bonus EV regardless of whether Kalshi/Polymarket were reachable
  — a correctness bug, not a reachability one. Fixed by threading
  `pickName` through every model builder and matching on that instead.
- The Monte Carlo rank→points conversion used the league-wide member
  count instead of `picks.length` for that specific category. Normally
  identical (everyone drafts every category), but it's the wrong
  semantic — the real scoring crons scale off how many picks actually
  exist in that category, not the roster size. Fixed to match.
- MLS records are `"W-D-L · X pts"` (three numbers) once ESPN's stats are
  available, but the games-played parser only looked for two
  dash-separated numbers, so it read the draw count as losses and
  undercounted games played. Fixed to handle both shapes.

## Caught via live testing against the real deploy

- **Bonus defaulted to zero, erasing already-earned points.** Every model
  builder set `bonusSampler: () => 0` as a placeholder meant to be filled
  in by the odds-lookup logic. When no odds match was found (which, per
  the first live run, is the common case — ESPN's power-index is
  unreachable from Vercel too, and Kalshi/Polymarket aren't confirmed
  matching yet either), that placeholder stayed at flat zero, discarding
  whatever bonus a pick had *already legitimately earned* — a playoff
  round already won, a major already won for an already-finished category
  like Golf, an Oscar/Grammy already decided. The user caught this
  immediately in the real projected numbers ("doesn't account for the
  bonus points that have already happened"). Fixed: the real default is
  now "hold already-recorded bonus flat," applied centrally in
  `runCategory` once `actualBonus` is known, never zero. When an odds
  match for the remaining title *is* found, it now adds the probability-
  weighted upside on top of that banked floor instead of replacing it
  outright.
- **F1's bonus config modeled the wrong event.** The user spotted a pick
  projecting 19.97 total — above what looked like a sane ceiling (12 base
  + 3 bonus = 15). Turned out the ceiling assumption was wrong, not the
  math: F1's real bonus rule (`CATEGORY_BONUS_RULES.F1`) pays per-podium
  across 4 specific featured races (AUS/MIA/ATX/LV), up to 12, not a
  single season-championship tier. The `bonusConfig` for F1 was searching
  "who wins the F1 championship" and capping upside at 3 — a plausible-
  looking config that modeled a completely different event than the
  league's actual rule. The already-banked bonus (8, in the flagged pick)
  was real and correctly held flat by the fix above; the mismatched
  "upside" layer on top of it just happened to clamp to 0 in that
  specific case, which is what made it look coincidentally sane. Fixed by
  removing F1's bonusConfig entirely (same treatment as Golf) rather than
  guessing at a correctly-scoped replacement market this build can't
  verify. Lesson: a plausible-sounding odds-market keyword isn't the same
  as checking the actual scoring rule it's supposed to represent.

## Second iteration — found by re-reading, not by another live run

User asked for the odds-matching to actually start working, not just stay
documented as unverified. Before touching anything live again, re-read
this file adversarially against what the rest of the repo already
documents, and found a real bug that fully explains why the first live
run's bonus-EV numbers never showed any probabilistic variance:

- **Team names were never de-prefixed before the odds-market search.**
  `update-sports.js` stores NFL/NBA/MLB/NHL/MLS picks as `"KC Chiefs"`,
  `"LAL Lakers"` — an abbreviation prefix plus name, specifically because
  ESPN's own team names don't carry it (that file has its own
  `stripPickPrefix()` for exactly this). This file was passing that raw,
  prefixed string straight into the betting-market match as the search
  term. `"kansas city chiefs"` does not contain `"kc chiefs"` as a
  substring — so the match could never have succeeded, regardless of
  whether Kalshi/Polymarket actually carry a Super Bowl market (they
  almost certainly do; these are high-volume, commonly-listed markets).
  This was a real logic bug provable from this repo's own documented data
  format, not a live-reachability question. Fixed by adding the same
  `stripPickPrefix()` pattern here and applying it to the two builders
  that need it (`buildWinPctModel`, `buildPointsRateModel`) — NCAAF/NCAAB
  and the individual-athlete/artist categories don't store a prefix, so
  they were never affected.
- **Artistic categories were upgraded from flat guesses to real-data-
  anchored guesses.** Actor/Actress box office now anchors its median on
  each upcoming film's own disclosed TMDB `budget` (when a studio has
  registered one) instead of a flat $40M for every film; RT now centers
  on the actor's own already-scored films this season (`film_entries`,
  fetched once per run) instead of a flat industry-wide 55 — the gap
  between what an earlier comment here claimed ("RT centered on the
  actor's own average") and what the code actually did, caught by
  re-reading the two against each other. Still genuinely low-confidence
  — narrowing a guess with real signals isn't the same as having a real
  forecast — but no longer ignoring data already sitting in the database.
- Musician's Grammy bonus and Country's GDP/Olympics bonus were checked
  too: both already correctly inherit from the "hold already-recorded
  bonus flat" fix, since whatever a commissioner has entered for either
  already flows through `pick.bonus`/`pick.metric`. No separate fix
  needed there.

## Third iteration — the prefix fix alone wasn't enough

A live run after the prefix fix still showed every sports bonus EV as a
flat whole number (MLB/NBA/NCAAB all checked) — the tell that none of
them carry any probability-weighted contribution, since `alreadyBanked +
probability × upside` is essentially never a round number. The prefix
bug was real and worth fixing, but something else is still blocking the
Polymarket match, and there was no way to tell *what* from this build —
could be no event found for the title search, an event found but no
market's question text matching the team name, an HTTP error, or a
genuinely malformed response.

Rather than guess again, `findPolymarketProbability` now returns a
specific failure reason instead of a bare null
(`no_events_matched_title(...)`, `N_events_M_markets_none_matched_outcome(...)`,
`http_NNN`, `fetch_error:...`), and the orchestrator records the first
one seen per category into `source_detail` as `odds_lookup:<reason>`.
The next live run will say exactly where this is breaking instead of
just confirming — again — that it is.

## Fourth iteration — the diagnostic paid off immediately

The instrumented run reported `odds_lookup:polymarket:
10_events_46_markets_none_matched_outcome(Broncos)` for NFL — a real
diagnosis, not a guess: the title search genuinely finds 10 real events
totaling 46 real markets (the query mechanics work end to end), but none
of them mention the team at all. 46 markets spread across 10 events is
too thin for the real ~32-team Super Bowl Champion market to be among
them — that alone would hold ~32 sub-markets. Most likely those 10 are a
grab-bag of anything with "Super Bowl" in the title (MVP odds, halftime
show, prop bets), and the real championship market either sorts outside
an unordered top-10 window or isn't literally titled with the search
phrase.

Changed the events query to sort by volume descending and widened the
window from 10 to 25 (the real championship market, being one of the
most heavily-traded contracts on the platform, should sort near the top
by volume if this assumption holds), and added `m.title` as a third
fallback field for a sub-market's question text in case the real field
name differs from the two already tried. Both changes are reasoned from
the diagnostic, not blind guesses, but still unverified against a live
response — this build still can't reach Polymarket directly. If the
next run's `marketsScanned` count jumps well past 46, the sort/window
fix helped even if the outcome still doesn't match, which would point at
the field-name guess as the next thing to check.

## Fifth iteration — the sort fix was right for the wrong reason

That run DID produce matches — NFL showed `odds_lookup:matched` with
plausible fractional bonus EV (0.3, 0.11, 1.14 — roughly 3%/1%/11%
championship-win probabilities). Looked like a clean win. A broader
check across MLB/MLS/NCAAB caught the real problem before calling it
done: all three — searching for "World Series", "MLS Cup", and "NCAA
Tournament" respectively, three *unrelated* terms — came back with the
exact same `25_events_1082_markets`. That's not survivable as a
coincidence; it means `order=volume&ascending=false` (undocumented for
Polymarket's `/events` endpoint specifically) silently breaks the
`title` filter entirely once added, falling back to an unfiltered
top-25-by-volume list across all of Polymarket. NFL and NBA only
"matched" because their championship markets are popular enough to
appear in that unfiltered list regardless — the right-looking answer for
the wrong reason, which would have shipped as a confirmed fix without
the second check.

Reverted `order`/`ascending`, kept the wider `limit=25` alone (an
independent change, not implicated by the identical-count evidence).
Re-verifying NFL/NBA still match through genuine per-category filtering
now, not through an unfiltered list they happened to be popular enough
to land in. Also worth remembering when reading the next result: MLB's
real World Series may already be over or concluding around this point in
the season, so a legitimate `no_events_matched_title` for MLB specifically
could mean "the active market genuinely doesn't exist anymore," not
"still broken" — season-end timing, not a bug, needs to be checked
before assuming either way.

## Sixth iteration — root cause confirmed live, not guessed

A follow-up check (removing order/ascending, keeping limit=25) found
MLB, NBA, and NFL *still* returning the identical event/market count
across three unrelated searches. That ruled out order/ascending as the
cause and pointed at something more fundamental: `/events?title=` was
likely never a real filter on this endpoint at all.

This build still can't reach Polymarket directly, but it has a separate
tool (Firecrawl's Alexandria integration) with its own network path that
can execute Polymarket's catalogued capabilities live. Used its
`search/query` capability directly — genuinely live, not a guess — and
it immediately surfaced the real problem and the real fix in one call:
querying `"Super Bowl Champion"` correctly found the current season's
actual championship market, titled **"Pro Football: 2027 Champion"**
(Polymarket avoids the NFL's trademarked "Super Bowl" name) — sharing
zero words with the query. `/events?title=` was doing literal substring
matching against event titles (if it was filtering at all); the real
search is full-text/semantic. That's the actual root cause of all three
earlier symptoms (no match, accidental match, identical counts) at once.

The same live call also confirmed, with real data, the exact field
names this file was already parsing: `question`, `groupItemTitle`,
`outcomes`, `outcomePrices` (JSON-encoded string arrays) on each event's
`markets[]` — e.g. `{"question": "Will the Arizona Cardinals win the
2027 NFL league championship?", "outcomes": "[\"Yes\", \"No\"]",
"outcomePrices": "[\"0.0015\", \"0.9985\"]"}`. The parsing logic was
never the problem — only event discovery was.

Fixed by switching to Polymarket's real search endpoint
(`gamma-api.polymarket.com/public-search`, with `q`, `limit_per_type`,
and `events_status=active` — params confirmed via the capability's own
documented contract, not guessed) in place of the broken `/events?title=`
filter. Kept a client-side `active !== false && closed !== true` filter
as a safety net in case the upstream `events_status` param doesn't
behave exactly as named. The question/outcome parsing code is unchanged
— it didn't need to be, now that it's confirmed correct against real
data.

This endpoint, these exact parameter names, and these field names are
now genuinely verified against a live response — not an educated guess
dressed up as one, unlike everything before this point in the file's
history. Still worth a live run to confirm it end to end, since the
*deployed* code path (plain `fetch()` from Vercel) hasn't itself been
exercised — only the equivalent call through Alexandria's own
infrastructure has.

## Seventh iteration — confirmed live, then closed the remaining gaps the same way

A live run confirmed the fix: NFL, NBA, MLB, and NHL all came back
`odds_lookup:matched` with sane, differentiated fractional bonus EV —
MLB's values clustering higher than NFL/NBA's makes sense too, since the
real World Series is likely underway right now, so most MLB picks
already have real banked bonus from earlier playoff rounds, unlike
NFL/NBA whose playoffs are still months off.

NCAAF, NCAAB, and MLS still weren't matching. Rather than guess at why,
used the same verified Alexandria technique again on each:

- NCAAF searched for "Ohio State" against 267 real markets, no match.
  Live check: the real market says **"Ohio St."** — AP-poll-style
  abbreviation, not the full word. A general pattern, not a one-off —
  should also fix Michigan State, Florida State, Penn State, etc.
- MLS searched for "LAFC" against a thin 31-market result, no match.
  Live check: the real market says **"Los Angeles FC"** — our pick
  storage uses the club's brand initialism, the market spells it out.
- NCAAB searched for "Connecticut", no match. Live check: the real
  market says **"UConn"** — not an abbreviation of "Connecticut" at
  all, a distinct name entirely.

Added a `nameVariants()` helper generating alternate search terms —
the general State→St. substitution, plus the two specific verified
aliases (LAFC, Connecticut/UConn) — tried alongside the original name
for every category (a harmless no-op for names that don't match any
pattern, e.g. "Chiefs"). This is explicitly NOT a comprehensive
team-alias table; it's the three mismatches actually found and
confirmed, not a guess at others that might exist. More will surface
the same way if/when they do — this technique (search live via
Alexandria for the exact pick name, read back the real question text)
is now the established way to resolve a stuck "none_matched_outcome"
diagnostic rather than guessing blind.

## Eighth iteration — one more MLS alias, same pattern as LAFC

A live run after the seventh-iteration fix confirmed NCAAF and NCAAB
now matching (Ohio St. and UConn aliases both worked). MLS still
failed, but on a different team: `1_events_31_markets_none_matched_
outcome(NYCFC)` — LAFC's own alias didn't help a different club's
initialism.

Same technique: queried Polymarket live via Alexandria for "MLS Cup"
and read the real market list (31 markets, one per club). The real
market says **"New York City FC"** — same brand-initialism pattern as
LAFC, a second MLS club whose pick is stored as a bare initialism that
doesn't appear as a substring of its spelled-out market name.

Also checked, while the full 31-market MLS list was in hand, whether
any *other* MLS picks in this league have the same problem — the
matching is a plain lowercase substring check, so a pick only needs an
alias when the pick string literally cannot be found inside the real
market question. Every other MLS pick seen so far (Inter Miami, LA
Galaxy, Red Bull → "New York Red Bulls", Sounders → "Seattle Sounders
FC", Atlanta → "Atlanta United FC", Columbus Crew, Philadelphia Union,
San Diego FC, Vancouver → "Vancouver Whitecaps FC") is already a
substring of its real market name, so none of those need an alias —
only bare initialisms like LAFC/NYCFC do. Added `'NYCFC': 'New York
City FC'` to `VERIFIED_NAME_ALIASES`. Still not a comprehensive
alias table — just the fourth confirmed mismatch. The same
read-the-diagnostic-then-verify-live loop applies to any future one.

## Ninth iteration — bonus went from "fractional EV" to "ranked into the
real bracket", and base now mirrors the real crons' own freeze windows

All 7 sports categories' odds matching confirmed working. User then
reviewed the actual projected numbers against what they know about each
category's real-world state and found a different, bigger class of
problem — not an odds-matching bug, a methodology gap:

1. **MLB was still projecting movement after the season was completely
   over.** BAL Orioles' base showed 5 (current) projecting to 9.14 — but
   the World Series had already concluded. Root cause: this file never
   checked whether a sport's real season was even still active before
   Monte-Carlo-simulating it. update-sports.js already freezes MLB's
   `activeMonths` to `[4,5,6,7,8,9]` (no October) for exactly this
   reason — base is final for the year — but update-projections.js had
   no equivalent check at all, so it kept projecting movement the real
   cron would never actually write.

2. **NBA/NHL bonus was still being probability-weighted after the real
   outcome was already known.** User's example: SA Spurs lost the NBA
   Finals (a fact, not a forecast) and should show bonus = 7 exactly, not
   7.65. Root cause, confirmed by re-reading update-sports.js's own FIX 4
   comment: NBA/NHL's `base` tracks the NEW season (their `activeMonths`
   = Oct–Feb) while `bonus` comes from the PRECEDING season's playoffs,
   which are always fully decided by the time that new-season window
   opens — "Bonus points are NEVER touched" by that cron at all; it's
   pure commissioner entry. So querying live odds for a fresh, unrelated
   future bracket and layering probability-weighted upside on top of an
   already-final number was actively wrong, not just redundant.

3. **The fractional-EV bonus model itself was the wrong shape for a
   single-elimination bracket.** Every pick's own win probability × the
   top prize understates the real favorite (their true win% is well
   under 100%) and spreads false credit across the whole field (everyone
   gets a sliver of a prize only one of them can actually win). User's
   own words: "take the most likely to win it all and slate them in to
   win all the Championship points (10) and the second most likely to be
   the Lose Finals bonus (7 points) and so on" — i.e. RANK the field by
   live win probability and slot it into the league's real bracket tiers
   (`CATEGORY_BONUS_RULES` in `src/constants/categories.js`: NFL/MLB/
   NBA/NHL/MLS all share the same 10/7/5/3/2 ladder — champion / lose
   finals / lose conf champ / lose round 2 / lose round 1).

4. **F1 had NO bonus model at all** (explicitly set to `bonusConfig:
   null` back in the seventh iteration, because a generic "wins the F1
   championship" search was the wrong event). But F1's real bonus rule
   (`CATEGORY_BONUS_RULES.F1`) is concrete and modelable: 3/2/1 points
   for 1st/2nd/3rd place in each of 4 SPECIFIC featured races (AUS, MIA,
   ATX/US, LV). User's example: Kimi Antonelli's 8 banked points (2nd
   AUS + 1st MIA + 1st US GP = 2+3+3) are correct and already reflect 3
   of those 4 races — but the 4th (Las Vegas) hasn't happened yet and
   he's a live favorite for it, and the projection showed zero credit
   for that.

5. **Tennis's bonus lookup was gated by the wrong calendar logic.**
   `remainingEventsThisMonth('Tennis')` read a generic "Grand Slams left
   this calendar year" table that goes to 0 every September–December —
   but this league's Tennis category has ONE specific target event, the
   Australian Open (`CATEGORY_METRICS.Tennis` is literally "Post
   Australian Open World Ranking Pts"; the category's own freeze date in
   update-events.js is Jan 31, right after the AO wraps). So the AO was
   always the real target, hadn't happened yet, and the gate was
   wrongly suppressing the lookup for it. User's example: Sinner
   (favorite) and Alcaraz (2nd favorite) should show 5 and 3 respectively
   ahead of the January AO; both showed 0.

### Fixes

- **`isSportBaseActive(league)`** — a direct duplicate of
  update-sports.js's own `ESPN_LEAGUES[...].activeMonths` table. When a
  sport's base is out of season, the category is routed through
  `runStatic` entirely (same deterministic path used for Country; Stock
  used it too until the 2026-12 volatility-model fix) instead of
  `runCategory`'s Monte Carlo — base AND bonus
  both hold flat at the real actual values, full stop. This is what
  fixes MLB.
- **`bonusConfigFor(league)`** returns `null` for NBA/NHL specifically
  while `isSportBaseActive(league)` is true (their new-season base
  window) — no odds lookup attempted at all, bonus stays locked to
  whatever's already recorded. `source_detail` gets an explicit
  `bonus_locked:prior_season_already_decided` note rather than silently
  doing nothing.
- **`rankIntoTierBonus(models, probs, tierValues)`** — the new core
  bracket model. One search (`findMarketProbabilitiesForPicks`, see
  below) gets every pick's live win probability from the SAME market
  snapshot (not probability in isolation — rank only means something
  when everyone's compared against each other), ranks descending, and
  slots rank 1 into `tierValues[0]`, rank 2 into `tierValues[1]`, etc.
  Still respects the existing floor (`Math.max(actualBonus, tier)`) — a
  pick already eliminated with real banked points never gets projected
  below them just because they now rank outside the modeled tiers.
  Replaces `attachBonusSampler`'s fractional-EV approach for NFL/MLB (when
  in season)/NBA (off-season)/NHL (off-season)/MLS/Tennis, and NCAAF/
  NCAAB since 2026-12 (see "Bracket-slot ladders" at the end of this
  doc, which also replaced the one-pick-per-tier 10/7/5/3/2 ladder
  described here). Actor/Actress/Musician use their own award-shaped
  `custom` bonus paths. The EV path itself (`attachBonusSampler`) was
  removed once nothing used it.
- **`findMarketProbabilitiesForPicks(titleKeyword, picksWithNameVariants)`**
  — does ONE search call per category instead of one per pick (the old
  `findChampionshipProbability` loop), returning a probability per pick
  id from the same event snapshot. Needed for ranking to be meaningful,
  and as a side effect cuts network calls for a 12-pick category from 12
  down to 1.
- **`addTierBonus(models, probs, tierValues)`** — same rank-into-tiers
  idea as `rankIntoTierBonus`, but ADDS the tier instead of taking the
  max, for a bonus that pays out independently more than once (F1's
  per-race podium bonus) rather than a single bracket with one eventual
  winner.
- **`applyF1FeaturedRaceBonus` / `F1_FEATURED_RACES`** — tries each of
  the 4 named races' own market in order. A race that's already run
  won't have an active Polymarket event anymore (resolved/closed), so
  this naturally finds only the race(s) still open without hardcoding
  exact 2026 race dates — the market's own active/closed state IS the
  "has this race happened yet" signal. Whichever race comes back live
  gets its podium tier added on top of the already-banked total.
- **Tennis's bonus config** switched from the old EV shape gated by
  `remainingEventsThisMonth` to `{ kind: 'tierLadder', titleKeyword:
  'Australian Open', tierValues: [5, 3, 2], mode: 'replace' }`, always
  attempted (no gate) — matches this category's real single-target-event
  design instead of a generic any-slam-this-year table.

### Known follow-up, not done this pass

- Tennis's BASE model (not bonus) still uses the old
  `remainingEventsThisMonth`-gated rate projection, which likely
  understates ranking-point growth September–December (ATP ranking
  points accumulate from non-major tournaments too, not just majors) —
  flagged but out of scope for this round, which was about bonus.
- ~~NCAAF/NCAAB bonus still on the single-market fractional-EV model~~ —
  done 2026-12, see "Bracket-slot ladders" at the end of this doc.
  (Actor/Actress/Musician later got their own award-shaped paths.)
- `findMarketProbabilitiesForPicks` (and `applyF1FeaturedRaceBonus`'s
  per-race searches) still don't normalize diacritics the way
  update-events.js's `normalizeStr` does for ESPN name matching — a
  driver/player name with an accent (not an issue for any example seen
  live so far) could fail to match a betting market's plain-ASCII
  question text. Same class of gap as the existing team-name-alias
  table: fix if/when a live diagnostic actually shows it, not guessed at
  in advance.

## Tenth iteration — two more live findings: one real data gap, one real
bug (caught by the user's own domain knowledge, not from a stack trace)

Live run after the ninth-iteration fix confirmed MLB/NBA/NHL all
correct (frozen flat for MLB, bonus locked for NBA/NHL with clean
whole-number values pulled straight from `picks.bonus`, base still
projecting). Two more things stood out:

**Tennis: confirmed no bug, a genuine data-availability gap.** Every
Tennis row came back `odds_lookup:no_active_events_matched_query
(Australian Open)`. Checked directly against Polymarket (two separate
searches, "Australian Open" and "Australian Open winner") rather than
assuming the code was at fault: the only "Australian Open"-tagged
events that exist right now are two stale, already-`closed: true`
match-level bets from the January 2026 tournament — there is no live
outright-winner futures market yet for the January 2027 edition, three
months out. The code's own client-side `active && !closed` filter
correctly excludes the stale ones, which is exactly why nothing
survived. This should resolve on its own once Polymarket actually lists
that market (typically closer to the event) — nothing to fix in this
file.

**F1: a real bug, and a more interesting one than a bad keyword match.**
User expected Kimi Antonelli — 8 points already banked, 2nd at AUS + 1st
at MIA + 1st at the US GP — to be the betting favorite for the
remaining Las Vegas GP and show meaningful added bonus. The live run
instead ranked Leclerc > Piastri > Antonelli (+3/+2/+1). Verified
directly against Polymarket's real Las Vegas GP markets rather than
trusting the ranking: the "Driver Podium Finish" and "Practice 3
Fastest Lap" events (both matched by the broad "Las Vegas Grand Prix"
title search) have the IDENTICAL price, `0.495` / `0.505`, for all 23
drivers — zero differentiation whatsoever, meaning the market has no
real trading volume yet (it's 3 weeks before the race). `rankIntoTierBonus`
and `addTierBonus` sort by probability, and JS's sort is stable — when
every value ties, the sort doesn't reorder anything, so the "ranking"
was silently just the database's own pick-insertion order, not a real
market read. Leclerc/Piastri/Antonelli landing on top was coincidence,
not a signal.

Fixed in `findMarketProbabilitiesForPicks` (shared by every tier-ladder
and F1 lookup, not just this one race): if every pick that matched a
market comes back with the exact same price, that's treated as "no real
signal" — same as no match at all — instead of letting a tie-order
artifact get reported as a ranking. `source_detail` now reports
`flat_untraded_market(all_matched_at_X)` for this case, distinct from
`none_matched_outcome`, so a future live run can tell "the market
exists but isn't priced yet" apart from "the market doesn't exist" or
"the name didn't match." This should also self-resolve as the Las Vegas
GP gets closer and real volume comes in — same open question as Tennis,
different mechanism (a market that exists but isn't priced yet, vs. one
that doesn't exist yet).

Both of these are documented as confirmed live findings, not guesses —
checked directly against Polymarket's real data via Alexandria before
concluding anything, per this file's established methodology.

## Eleventh iteration — Actor/Actress/Musician get real odds, and a
latent accumulation bug in addTierBonus is fixed before it could bite

Verified live (via Alexandria, same technique as every other odds
integration) that real, well-differentiated Polymarket markets exist
for all three remaining categories, contrary to the previous build's
assumption that only sports/Tennis had usable data:

- **Oscars 2027**: separate "Best Actor Winner", "Best Actor
  Nominations", "Best Actress Winner", "Best Actress Nominations"
  events (plus their own Supporting-category equivalents) all exist and
  are well-priced — e.g. Julianne Moore showed 74.5% to win / 96.85% to
  be nominated for Best Actress, nothing like the flat/tied F1 case.
- **Grammys 2027**: Album/Song/Record of the Year, Best Rap Album, and
  Best New Artist Winner markets all exist and are well-priced (e.g.
  Olivia Rodrigo 43% favorite for Album of the Year, Ella Langley 57.5%
  for Best New Artist). No Pop/Rock-album or nomination-only markets
  were found to exist right now — not modeled, rather than guessed at.

**A real cross-match risk, caught before it shipped, not from a live
test.** A loose search for "Best Actor Winner" also matches "Best
Supporting Actor Winner" (confirmed live) — the exact same class of bug
already found in the tenth iteration for F1's practice-lap vs podium
markets. Fixed by adding an optional `eventFilter` parameter to
`findMarketProbabilitiesForPicks` and excluding any event whose title
contains "Supporting" for the Oscar lookups.

**A real, structural bug in `addTierBonus`, also caught before it
shipped.** The function computed each pick's projected bonus as
`m.actualBonus + addition` — but `actualBonus` is a static field set
once at the start of `runCategory` and never updated afterward. F1's
`applyF1FeaturedRaceBonus` calls `addTierBonus` in a loop, once per
featured race; if more than one race's market had been open at the same
time, every call after the first would have silently DISCARDED the
earlier race's addition (overwriting `bonusSampler` from `actualBonus +
this_race_only`, not `running_total + this_race`). This never surfaced
in live testing because only one F1 race (Las Vegas) has ever been open
in a test run — but Grammy's 5-separate-market loop (`applyGrammyBonus`)
was certain to exercise exactly this path, since an artist can
realistically top more than one category's market in the same run.
Fixed by reading the running total from `m.bonusSampler()` (which
reflects whatever the previous call in the chain last set it to, or the
actualBonus-flat default on the first call) instead of the static
field. `rankIntoTierBonus` (used once per category, never chained) and
`combinedAwardTierBonus` (computes both its inputs in one pass, no
chaining) didn't need the same fix.

### New functions

- **`combinedAwardTierBonus`** — merges a WIN-market ranking (single
  most-likely pick gets the win tier) with a NOMINATION-market ranking
  (top `nomineeCount` most-likely picks each get the nomination tier)
  via `Math.max(actualBonus, winTier, nomTier)` — not additive, since a
  pick can't simultaneously be "nominated without winning" and "won" in
  the same category.
- **`applyOscarBonus(models, pastDeadline, awardLabel)`** — the Actor/
  Actress custom bonus applier, parameterized by `awardLabel` ("Best
  Actor" / "Best Actress") so one function serves both categories.
- **`addSingleWinnerTier`** — `addTierBonus` with a single-entry tier
  array; only the market's single most-likely pick gets credit, no 2nd/
  3rd place partial credit (Grammy categories don't have a runner-up
  tier, unlike Oscar nominations or a sports bracket).
- **`applyGrammyBonus`** — loops `GRAMMY_MARKETS`, adding each market's
  tier to whichever pick is that market's most-likely winner.

### Known follow-up, not done this pass

- Actor/Actress Supporting-category cross-nomination (CATEGORY_BONUS_
  RULES' 7/2 tiers) isn't modeled — only the Lead track. Rare enough in
  practice, and not verified live, to be worth guessing at.
- Musician's nomination-without-win tier (1 point) isn't modeled — no
  live nomination-only Grammy market was found to exist. Same honesty
  bar as everywhere else in this file: not guessed at blind.
- Actor/Actress/Musician picks haven't been live-tested against this
  league's actual stored names yet (unlike the sports team-name-alias
  cycle, which went through several real mismatches before settling).
  Expect the same kind of iterate-after-deploy name-matching fixes if a
  live run's `source_detail` shows `none_matched_any_pick` for a
  particular actor/artist whose stored name doesn't exactly match how
  Polymarket spells it.

## Twelfth iteration — plain-English notes, not just numbers

User feedback after reviewing live output across every category: the
numbers alone don't explain themselves — "there is a big opportunity to
add notes to explain how the projections are coming, i.e. projected to
win superbowl, etc." `source_detail` already carries this same
reasoning, but as an internal diagnostic string meant for debugging a
live run (`bonus_tier_ladder(10/7/5/3/2)|odds_lookup:matched`), not for
a league member reading the Scoreboard.

Added `projections.note` (`supabase/phase6_projection_notes.sql`) — a
plain-English sentence describing WHY a pick's bonus is what it is,
set at the exact point in the code that already decided the tier, so it
can never drift out of sync with the number next to it:

- **Sports brackets** (`rankIntoTierBonus`): `SPORT_BRACKETS[league].tierLabels`
  (originally `SPORT_TIER_LABELS`), parallel to its `tierValues` by rank index, pulled straight from
  `CATEGORY_BONUS_RULES` — "Projected to win the Super Bowl", "Projected
  to lose the Conference Championship", etc. Only attached when the
  computed tier is actually what's driving the number (not when a pick's
  real banked bonus already exceeds every modeled tier).
- **NBA/NHL locked bonus**: `SPORT_TIER_LABELS_LOCKED`, same ladder,
  past tense — "Won the NBA Finals (already decided)" — reverse-matched
  against the pick's real `actualBonus` value, since this case has
  nothing to project, only to explain.
- **Tennis**: same mechanism, Australian Open ladder.
- **F1** (`addTierBonus`, accumulates across calls since this bonus pays
  out more than once): "Projected 1st at the Las Vegas Grand Prix",
  comma-joined if more than one race's market is open and matched in the
  same run.
- **Oscars** (`combinedAwardTierBonus`): "Projected to win Best Actor" /
  "Projected Best Actress nominee".
- **Grammys** (`addSingleWinnerTier`, also accumulates): "Projected to
  win Album of the Year", joined across however many of the 5 markets
  this pick tops.
- **NCAAF/NCAAB** (bracket-ranked like the pro sports since 2026-12):
  "Projected to win the CFP National Championship" down to "Projected to
  lose in the CFP First Round" / "Projected to lose in the Round of 32".
  These used to be a probability-stated note ("35% chance to win the CFP
  National Championship") from the removed EV path. No note for a pick
  whose bonus is locked, or when no title-winner market exists
  for the season's own championship year (see "Championship odds
  matched the wrong markets" below).
- **MLB/frozen NHL/MLS** (`runStatic`): "Season complete — locked".

Surfaced on the Scoreboard in the same expanded-detail spot the
"Projected final: X pts (confidence)" line already lives
(`src/components/Scoreboard.jsx`), right below it, in blue italic —
wired through `fetchProjectionsFromSupabase` → `projectedEntryFor` →
`catMembersRaw.projectionNote`, same plumbing pattern as
`projectionConfidence`. Null when no bonus mechanism applies to a pick
(no bonus modeled for the category, or no live match found) — same
degradation behavior as every other projected field, no placeholder
text invented to fill the gap.

## Thirteenth iteration — refresh-all's 60s timeout was never actually
tested until today, and wasn't enough

Final end-to-end pass before merge: user clicked the real Refresh
button's underlying endpoint (`/api/refresh-all`) and hit a 504
`FUNCTION_INVOCATION_TIMEOUT`.

Root-caused before touching anything, since this file (`api/refresh-
all.js`) has a documented history of a previous fix in the exact same
spot getting reverted for being wrong (see its own header comment: an
earlier version raced each job against a per-job timeout and "moved
on" regardless, which let a slow job's write land AFTER snapshot-
scores had already read stale data — that fix was deliberately
backed out in favor of waiting for genuine completion, with Vercel's
own `maxDuration` as the only timeout). Reintroducing a "give up and
move on" timeout would have resurrected that exact bug, so that was
off the table from the start.

Checked whether this was a regression from this PR's own changes:
confirmed against `origin/main` directly — `api/refresh-all.js`,
`vercel.json`'s `maxDuration: 60`, and the whole 7-job dispatcher
already existed on production, untouched by the projections work
except for the `require(modulePath)` bug fix (PR #16, ninth commit)
that made every job there fail INSTANTLY with "Cannot find module" —
meaning **on production right now, the Refresh button's jobs have
never actually run for real at all**, only failed fast. That bug fix
is what exposed the 60s ceiling as a problem for the first time: once
the jobs could genuinely execute, Billboard's retry/backoff (see
update-billboard.js — multiple attempts with 3–5s backoff each) pushed
real wall-clock time past 60s.

Checked Vercel's own current docs (not assumed from training data,
since this number changes across Vercel's pricing eras): Hobby plan
now allows function `maxDuration` up to 300s (not the old 10s/60s
figures), Pro up to 800s. A 504 here is literally
`FUNCTION_INVOCATION_TIMEOUT`, tied directly to the configured
`maxDuration`, not some separate fixed gateway cap. Bumped
`api/refresh-all.js`'s `maxDuration` from 60 to 120 in `vercel.json` —
comfortably within Hobby's own ceiling, no plan upgrade needed, real
headroom over Billboard's worst case, and the job-completion-ordering
logic (the thing already fixed once before) is untouched.

## Fourteenth iteration — Oscar bonus was cross-matching Golden Globes
markets, not Oscar odds

User audit, prompted by a projection that made no sense on its face:
Jon Bernthal showing as projected to win Best Actor. Checked live
against Polymarket (via Alexandria) rather than guessing — the real
**Oscars 2027: Best Actor Winner** market has 22 real nominee markets
(Chalamet, Gosling, Pascal, Stan, Damon, etc.); Bernthal isn't one of
them.

Root cause: `applyOscarBonus`'s search for `"Best Actor Winner"` comes
back with 9 events, not 1 — alongside the two real Oscar events
(Best Actor / Best Supporting Actor), Polymarket's full-text search
also surfaces 6 unrelated **Golden Globes** acting-category events
(Drama, Limited Series, Musical/Comedy, Television Drama, and their
Supporting variants). The existing `excludeSupporting` filter
(added in the eleventh iteration for exactly this class of bug) only
ever excluded the word "supporting" — it did nothing to require the
survivors actually be Oscar events, so all the lead-track Golden
Globes categories sailed straight through. Bernthal is 41.55% to win
**Golden Globes 2027: Best Actor – Limited Series Winner** (confirmed
live) — `findMarketProbabilitiesForPicks` matched his name inside that
event's markets (since it scans every surviving event, not just the
intended one) and that Golden Globes probability got recorded as his
Oscar win probability instead. Confirmed the identical leak for
`"Best Actress Winner"` (6 Golden Globes Actress events), and confirmed
BOTH `"Nominations"` searches come back Oscars-only already (Golden
Globes runs no nomination-only markets), so only the two `Winner`
lookups were affected.

Fixed by renaming `excludeSupporting` to `oscarEventOnly` and requiring
the event title match `/oscar/i` in addition to excluding `/supporting/i`
— every real Oscars event here is literally titled `"Oscars 2027: ..."`,
so this is a precise, verified match, not a broadened guess at a
pattern. Same fix serves both Actor and Actress (one shared function,
`awardLabel`-parameterized, per the original design).

## Fifteenth iteration — MLS Cup bonus had no projection at all, a stale
activeMonths table, not an odds-matching problem this time

User audit: "looks like there is no projections going on for MLS cup
bonus points." Traced it to `SPORTS_ACTIVE_MONTHS.MLS` in this file —
`[4,5,6,7,8,9,10]` — despite this file's own header comment on that
table claiming it's "a direct duplicate of update-sports.js's own
`ESPN_LEAGUES[...].activeMonths`." It wasn't, for MLS specifically:
`update-sports.js`'s real `ESPN_LEAGUES.MLS.activeMonths` is
`[4,5,6,7,8,9,10,11,12]` — Nov/Dec included on purpose, per that file's
own comment, because MLS Cup (and the bonus it decides) is played in
Nov/Dec, after the regular season (base) ends. This file's copy had
silently drifted to exclude both months. Effect: `isSportBaseActive
('MLS')` went false the moment the regular season ended, so the whole
category — base AND bonus — got routed through `runStatic` (flat actual
values, zero Monte Carlo, no odds lookup attempted at all) for exactly
the window MLS Cup is actually being decided in. NFL/NBA/NHL/MLB's
copies were checked against their real `ESPN_LEAGUES` entries too and
all four match — this was an MLS-only drift, not a systemic one.

Fixed the table. That alone would have let a second, previously-latent
bug surface for the first time: `buildPointsRateModel`'s "no games
data" fallback (`sampleNormal(rng, 0, ...)`, non-zero variance) doesn't
distinguish "no data to compute a rate from" from "fully parsed record,
zero games remaining" — MLS past Decision Day is the latter, a
genuinely static metric (the comment on `update-sports.js`'s own MLS
entry: "standings don't move after Decision Day"), not a missing-data
case. Left as-is, re-activating MLS for Nov/Dec would have had its base
projection sampling phantom variance on top of a number that cannot
actually move. Added an explicit zero-remaining branch (`deltaSampler:
() => 0`, `static:regular_season_complete_no_games_remaining`) ahead of
the generic fallback — same treatment Golf's `eventsRemaining === 0`
case already gets in `buildRankingPointsModel`. NHL is unaffected (its
record format has no dash, so `parseRecordToGamesPlayed` always returns
null for it and it never reaches this branch).

## Championship odds matched the wrong markets (2026-11)

Reported from the live Scoreboard: NCAAB showed Illinois "Lost in Final
Four" directly above "50% projected to win NCAA Tournament", Houston
(out in the Sweet 16) at 44%, and the percentages across both college
categories summed far past 100%.

Root cause, confirmed against live Polymarket `/public-search` payloads:
the lookup took the first market *anywhere in the search results* whose
text mentioned the team, never checking what the question asked.
"NCAA Tournament" returns "Which teams will be a #1 seed in the 2027
NCAA Tournament?" first — Illinois's 0.50 there is exactly the "50%" on
screen (four #1 seeds → those prices sum to ~400%). "College Football
Playoff" returns make-the-title-game / make-the-quarters / make-the-semis
/ top-4-seed events and no winner event at all (title-game odds sum to
~200%). The pro bracket path had the same exposure: "World Series"
returns "Team to advance to 2027 World Series" ahead of the champion
market. A second, independent error: every market returned was for
2027, but the 2026 season's NCAAB bonus is the March 2026 tournament,
already played and locked.

Fix (`matchMarketProbabilities`' `strictWinner` mode, used by college
and the five pro brackets; Tennis/F1/Oscars/Grammys unchanged):

- Only questions about winning the title (`win`, `be named … champion`),
  rejecting make/reach/advance/seed/conference/division/"team from"/Final
  Four variants.
- `targetYear`: the championship the season's bonus is actually scored on
  (NFL and NCAAF Y+1; NBA/NHL/MLB/MLS/NCAAB Y). Season-range labels
  resolve to their end year ("2026-27 Stanley Cup" = 2027).
- Whole-word team matching that rejects a different school sharing a word
  ("Texas" ≠ "Texas Tech"/"Texas A&M", "Arizona" ≠ "Arizona State"),
  exact `groupItemTitle` preferred, `active: false` placeholder markets
  ("Team 99" at a flat 0.50) ignored.
- If the matched probabilities in a category sum past 1.25, publish none
  of them (`implausible_winner_prob_sum`).
- Commissioner-locked bonuses are excluded from the lookup entirely (no
  note, no bracket slot).
- College searches changed to queries verified to surface the winner
  events: "College Football National Champion", "NCAA Basketball
  Champion" (women's event filtered out).

Still a simplification, not addressed here: the college EV path credits
only the title win (`prob × (10 − banked)`), not the intermediate tiers
(5 for a semifinal loss, etc.), so mid-bracket college projections
undercount a little.

## Bracket-slot ladders (2026-12)

User feedback: NCAAF projected bonuses were fractional (e.g. 2.37) instead
of modeling a champion getting 10 and a runner-up getting 7 like NFL. Cause:
NCAAF/NCAAB were still on the single-market EV path, which in each
simulation gave a pick the full 10 if a random draw came in under its
title-win odds, so the mean came out to roughly odds x 10. Both now use
`rankIntoTierBonus`.

In the same pass, every bracket ladder went from one pick per tier
(10/7/5/3/2) to one entry per real bracket SLOT, built with
`bracketLadder()`, so two picks can be projected as semifinal losers the
way two real teams lose in the semis:

| Category | Field | Ladder |
| --- | --- | --- |
| NFL | 14 | 10, 7, 5×2, 3×4, 2×6 |
| MLB | 12 | 10, 7, 5×2, 3×4, 2×4 |
| NBA / NHL | 16 | 10, 7, 5×2, 3×4, 2×8 (NBA play-in losers score 0) |
| MLS | 18 | 10, 7, 5×2, 3×4, 2×10 (Wild Card and Round One losers both score 2 in `update-sports.js`) |
| NCAAF | 12 | 10, 7, 5×2, 3×4, 2×4 ("1:Win Other Bowl" not projected) |
| NCAAB | 68 | 10, 7, 5×2, 3×4, 2×8, 1×16 |
| Tennis (AO) | — | 5, 3, 2×2 |

The bracket is projected over the WHOLE market, not just the drafted
teams (follow-up user instruction: "If none of us drafted the highest odds
team then none of us should get 10 projected points... don't just pick the
drafted team with the best odds to be the champion").
`matchMarketProbabilities` returns `fieldRanks`, each pick's team's rank
among every winner-shaped outcome in the same event (ties broken by
market order so two teams can't share the champion slot), and
`rankIntoTierBonus` gives each pick `tierValues[fieldRank - 1]`. Slots
belonging to undrafted teams simply go unused: if the favorite is
undrafted, no pick is projected the 10, and the second favorite, if drafted,
is projected the 7. A team past the ladder length (e.g. 13th-best odds in
a 12-team CFP) gets 0 and keeps whatever bonus it has already banked.

NCAAF also checks real results (`cfpDecidedPickIds()`): a team that lost a
CFP game, or has no CFP row in `sport_rounds` once the first round is over
(Dec 24), is left out of the odds ranking and keeps its banked bonus. Title
odds can still list teams that missed the field.

Only winner-shaped questions (`WINNER_QUESTION_RE` / `NON_WINNER_QUESTION_RE`)
count toward the field, so Tennis's non-strict lookup gets a field rank
too, without "reach the semifinal"-type markets skewing it. If a market
yields no field order at all, `rankIntoTierBonus` falls back to ranking
the picks against each other; the strict pro/college lookups can't hit
that fallback. Not verified against a live Australian Open market
(Polymarket isn't reachable from the dev container this was written in).

NCAAB for season Y scores the March Y tournament, which is over (and its
market closed) by the time the season's fall projections run, so this
only starts affecting NCAAB for a season whose tournament is still ahead.

## Path to 1st ("What do I need?")

Client-side only (`src/utils/pathToFirst.js`). Turns the stored projections
plus live results into a checklist of real outcomes: "Seahawks reach the NFC
title game, Notre Dame out before the semifinal".

- **Open picks:** NFL (projected or actual playoff teams), CFP teams still
  alive in `sport_rounds`, every Australian Open pick until it's played,
  projected Oscar nominees, projected Grammy winners. CFP teams come from
  results because title odds can still list teams that missed the field.
- **Search:** every combination of the member's own outcomes, plus rivals'
  picks finishing below their projection, checked against everyone in the
  league. The member's unlisted picks are assumed to add nothing more;
  rivals' unlisted picks are assumed to land as projected.
- **Bracket rules:** one champion per event, one Super Bowl team per
  conference. Not modeled: who plays whom, or teams nobody drafted.
- **Ranking paths:** each round still to win counts as a coin flip, plus a
  small charge per result listed. That only orders paths. Never show it.
- **Limits:** at most six results. If none reaches 1st, the panel shows the
  best finish that can be reached.
- **Base points:** held at projection, except the member may need to beat it
  by a few, up to the simulated p90 swing (root sum of squares).
- **Leader:** if they need nothing, it shows the simplest way a rival passes
  them. If any single result is enough, the options are listed together.

## Audit: the panel overclaimed certainty, softened instead of rearchitected (2026-12)

User audit, from a screenshot: Marsh's panel read "What Marsh needs to win
it all" with a short, fully concrete bracket checklist (Georgia wins the
title, Seahawks win the Super Bowl, three rivals' picks get eliminated).
Every individual item IS a real, binary, single-elimination fact — that
part isn't invented. The actual problem, confirmed in code: "rivals'
unlisted picks are assumed to land as projected" (above) means a rival's
still-live BASE points (an in-season NBA/NHL team, an Actor/Actress pick
with movies still to release) are held as a FIXED, certain number with
**no modeled variance in either direction** — only the viewed member's own
base gets a modeled upside (`swing`, the p90 spread). So "needs X, Y, Z"
silently assumed every other live score holds exactly at today's snapshot,
when real-world variance left in those categories could make the shown
path either harder than stated (a rival's live score comes in above
projection) or unnecessary (it comes in below, and a cheaper path existed
that was never computed because rivals' base points aren't treated as
a search variable at all).

Considered and rejected: (1) model rivals' base variance properly — this
collides with a design rule this feature already has ("never show the
coin-flip cost as odds — it's not a real probability"); doing it right
makes the output probabilistic, which the user explicitly doesn't want.
(2) Narrow scope to only compute a path when every rival's OTHER picks
are also fully settled (bracket-eliminated, or `confidence` is `final`/
`deterministic` — see "Confidence stayed medium forever" below for what
those mean). Checked against live data before deciding: as of 2026-12-28,
NFL/NBA/NHL/NCAAF/NCAAB/MLS/Tennis/Musician are ALL `confidence: medium`
for all 12 picks apiece — meaning literally every member has at least one
volatile pick right now, so this option would blank the panel for nearly
everyone for most of an active season (roughly Sept–June), not just an
edge case. Flagged this directly before building it.

**Shipped instead: soften the framing, change nothing about the
algorithm or the search.** "What X needs to win it all" implies an
unconditional, provable requirement; "X's likeliest path to win it all"
states the same real, concrete results without claiming they're the only
way there. Headings changed the same way: always "If this happens" / "If
this falls short" (previously only used for the already-hedged
multiple-equivalent-paths case), never the flat imperative "Has to
happen" / "Has to fall short". No change to `pathToFirst.js`'s search,
costs, or assumptions — the underlying simplification (documented above)
is unchanged and still real; only the copy in `PathToFirst.jsx` no longer
overstates what it means.

## Grammy bonus could project a real non-nominee to win (2026-12)

User audit: the live Scoreboard showed Drake "Projected to win Best Rap
Album" — he isn't nominated this cycle (confirmed via Alexandria: the
real `69th Annual GRAMMY Awards` nominees don't include him).

Confirmed live, not guessed: `music_grammys` has zero rows for Drake's
pick in any category, and `projections.computed_at` for that row was
earlier the same day as the fix below — the stale note was written by a
run that predates it, not a currently-reproducing bug by the time this
was investigated. Root cause, traced through `applyGrammyBonus` and
reproduced against the real Polymarket payload: before nominations are
announced, every nominee's own winner-market question is its own binary
Yes/No sub-market inside one event (e.g. "Grammys 2027: Best Rap Album
Winner"), and once a pre-nomination name isn't actually nominated, *that
one sub-market* resolves to "No" (price 0) immediately — while the
*event* itself stays open (other nominees are still undecided). Drake's
own sub-market had already resolved to 0 this way. Nothing in
`addSingleWinnerTier`/`addTierBonus` requires a minimum probability to
"win" a tier — it just ranks whoever matched and takes the top of the
list — so with no other pick's name matching anything in that event at
all, Drake's resolved-to-zero sub-market was the only, and therefore
"top", contender. The same-day nominee gate (`onlyNominees`, keyed off
real `music_grammys` rows) already closes this specific case going
forward, independent of anything below.

Separately, **and the actual ask here**: Grammy's lookups had no
`eventFilter` at all, unlike Oscar's `oscarEventOnly` (added in the
fourteenth iteration after a live Golden Globes cross-match). A loose
full-text search for e.g. "Album of the Year Winner" has no structural
guarantee it stays inside the real Grammy ceremony's own events — it
just happened not to, for the current GRAMMY_MARKETS searches, when
checked live today (each one came back with exactly one event, the real
"Grammys 2027: ..." one). Added `grammyEventOnly` (requires "grammy" in
the event title, excludes "latin" — the Latin Grammys run their own
parallel Album/Song/Record of the Year categories this search phrase
could just as easily surface) and passed it into every
`findMarketProbabilitiesForPicks` call in `applyGrammyBonus`, the same
shape as the Oscar fix. This is hardening against a cross-match that
hasn't happened yet, not a fix for one that has — Oscar's equivalent
filter wasn't added until Golden Globes actually leaked through.

## Grammy bonus was picking the best-of-the-drafted artist, not the real favorite (2026-12)

User audit: Olivia Dean showed "Projected to win Song of the Year" and
"...Record of the Year." Checked live, not guessed: her real odds are
8.4% (Song) and 22% (Record, 3rd place) — the real favorites in both,
Ella Langley (56.3% Song / 26.5% Record) and RAYE (31.25% Record), aren't
in this league's draft at all.

Root cause: `applyGrammyBonus` used `addSingleWinnerTier`, which ranks
probabilities only among the picks that got matched — i.e. only among
this league's own 12 drafted Musician picks — and hands the full tier to
whichever one of THEM has the best odds, regardless of how that
compares to the real field. A sports bracket (most leagues draft most of
the real championship contenders) gets away with that approximation;
a 12-person Musician draft against a 10-16-nominee Grammy field
routinely won't have the real favorite at all. This is the exact same
class of bug the bracket ladder (`rankIntoTierBonus`) was already built
to fix, per the user's own words at the time: "don't just pick the
drafted team with the best odds to be the champion" — Grammy just never
got the same treatment when it was added, since no sports-bracket-style
whole-field rank was expected to matter for Grammy at the time.

Fixed by teaching `addSingleWinnerTier` about the real `fieldRanks` from
`matchMarketProbabilities` (every nominee's own sub-market is itself a
"will X win" question, so it's already winner-shaped and already
counted in the whole-field rank — no new matching logic needed, just
using the field-rank output that was already being computed and
discarded): the top-by-odds MATCHED pick only gets the tier if its real
field rank is actually 1. A real favorite's field rank, if matched, is
always also rank 1 among the matched subset (a subset's max can't beat
the whole field's max) — so this can only ever SUPPRESS the tier, never
redirect it to some other drafted pick; if the real favorite isn't
drafted, nobody here gets it, same as if nobody had matched at all.

An earlier version of this fix tried routing Grammy through
`rankIntoTierBonus` (the bracket ladder's own field-rank mechanism)
instead of `addSingleWinnerTier`, and would have shipped a real
regression: `addSingleWinnerTier`'s whole reason for taking `tier -
banked` instead of the flat `tier` is that, once nominations are out, a
pick's `actualBonus` already includes the REAL nomination points
`music_grammys` paid — adding the full tier on top (as
`rankIntoTierBonus`'s `accumulate` mode does) would have double-counted
them. Caught before shipping by re-deriving what `actualBonus` already
means (`Number(pick.bonus) || 0`, the real DB value) rather than
assuming the two functions were interchangeable. `addSingleWinnerTier`
keeps the subtraction; `rankIntoTierBonus` was left exactly as it was
for its real callers (sports tierLadder, Tennis AO), including a
separate, harmless hardening noted in its own comment (reads
`m.bonusSampler()` instead of the static `m.actualBonus`, in case a
future caller ever does chain it) that turned out not to be needed here
after all.

Verified against the real live Polymarket payloads for all four
affected markets (Song/Record/Album of the Year, Best Rap Album): Dean
now correctly gets no addition for Song or Record of the Year (field
ranks 4 and 3, not 1); Drake still correctly gets nothing for Best Rap
Album; Olivia Rodrigo, who IS the real 39% field-rank-1 favorite for
Album of the Year and a real nominee, still correctly gets "Projected to
win Album of the Year" — this fix changes who gets credited, not
whether a real favorite who happens to be drafted still gets it.

## Oscar bonus had the same best-of-the-drafted flaw, confirmed live and fixed (2026-12)

Flagged right after the Grammy fix above, then confirmed live and fixed
the same day at the user's request. `applyOscarBonus`'s pre-nomination
branch (`combinedAwardTierBonus`) had the identical structural issue —
and, checked live, it wasn't hypothetical: Matt Damon was shown
"Projected to win Best Actor" at a real 10%, while John Malkovich
(58.95%, undrafted) is the actual favorite. Separately, Ryan Gosling,
Robert Pattinson, Pedro Pascal and Timothée Chalamet were ALL shown
"Projected Best Actor nominee" for the same reason Dean's bug happened —
they were simply the only 4 drafted picks (plus Damon) to match anything
in the Nominations market at all, and "top 5 of 5 matched picks" is "all
5 of them" regardless of their real nomination odds (26.5%, 10.5%,
2.35%, 2.25% — only Damon, at 97.4%, was genuinely a real top-5
nominee).

The nomination half needed its own fix, not just a reuse of the win
half's: a "will X be nominated" question never says "win"
(`WINNER_QUESTION_RE` won't match it), and more than one can resolve
Yes, so it has no existing field-rank machinery to borrow.
`matchMarketProbabilities` gained `opts.fieldShapeTest`, an override for
what counts as a field member (default: the existing winner-shaped
test, unchanged for every other caller) — Oscar's nomination lookup
passes `isNominationShaped` (`/\bnominat/i` in the question) to get a
real field rank for "is this nominee really in the top 5" the same way
`fieldRanks` already works for "is this nominee really in 1st". Updated
`combinedAwardTierBonus` to use `winFieldRanks`/`nomFieldRanks` the same
way `addSingleWinnerTier` does for Grammy: the win tier only goes to the
real field-rank-1 pick, and nomination tier only to picks whose real
field rank is within the real top `nomineeCount`. `leadBanked`'s branch
(once nominations are actually out) also now passes `fieldRanks` into
`addSingleWinnerTier`, the identical fix.

Verified against the real live Polymarket payloads for both Best Actor
and Best Actress: Damon now correctly gets the nomination tier only (his
real field rank for nomination is 1, for winning it's 3 — Malkovich and
Andrew Scott are ahead), and Gosling/Pattinson/Pascal/Chalamet correctly
get nothing (their real nomination field ranks are 7/8/11/12 — nowhere
near the real top 5). On Best Actress, Emily Blunt (real field rank 5,
right at the cutoff) correctly keeps her nomination credit; Anne Hathaway
and Zendaya (real ranks 23 and 12) correctly get nothing.
- **Not counted:** Stock moves and awards nobody projected.

## Confidence stayed "medium" forever once a category's season was over (2026-12)

User audit, from a screenshot: a locked Golf pick (base+bonus already
equal to its "Projected final" number) still read "(medium confidence)".
Checked live: Golf and F1's own `sourceNote` already said
`static:no_majors_remaining_this_year` (buildRankingPointsModel already
knows there's nothing left to simulate), and MLS's `source_detail`
already recorded BOTH the regular season being over and
`odds_lookup:skipped:all_bonuses_locked_or_decided` (every pick's bonus
already locked or decided) — the category-is-actually-done signal
already existed, it just never reached the top-level `confidence` field,
which only ever had two values coming out of `runCategory` (`low`,
explicit for box-office/RT guesses with no real forecast data, or the
`medium` default for everything else). MLB (and NFL/NBA/NHL once their
own season is over) were already on a separate, correct path — `method:
'static', confidence: 'deterministic'` via `runStatic` — just labeled
with a word ("deterministic") the Scoreboard printed verbatim as
"(deterministic confidence)", which doesn't read as "this is over" to
someone glancing at it.

Added a real `'final'` confidence tier, assigned inside `runCategory`
once NOTHING left in the category can change the number:
`baseIsStatic` (every model's `sourceNote` already starts with
`static:` — read generically off the builders' own existing
convention, not a hardcoded category list) AND `bonusFullyDecided`
(no bonus mechanism at all counts as decided by definition — Golf;
a `tierLadder` bonus counts once `openModels.length === 0` — MLS, and
any single-bracket league once its champion is fully decided; a
`custom` bonus only counts when its own registration opts in via
`finalWhenBaseStatic`, which only F1 sets — 0 F1 races left this
calendar year, by construction, means all 4 of its featured races are
also over, so there's nothing left for `applyF1FeaturedRaceBonus`
itself to still be waiting on). Oscar/Grammy's `custom` bonus
functions don't set `finalWhenBaseStatic`, and their own base models
never report `static:` either, so this can't accidentally mark a
still-live awards race "final" mid-ceremony.

Gave the Scoreboard a dedicated label for `'final'` — "(final)", not
"(final confidence)" like every other tier, since there's no more
confidence being estimated once a category reads final.

**First attempt also relabeled `runStatic`'s NFL/NBA/MLB/NHL/MLS
confidence from `'deterministic'` to `'final'` — wrong, caught by a
PR review before merge.** `runStatic`'s freeze fires once
`isSportBaseActive(league)` goes false, but that's a BASE-only
signal (the regular season), and it skips `bonusConfigFor`/the real
bonus odds lookup entirely while it's active. "Base season over"
doesn't imply "the championship that decides the bonus is also over":
MLB's inactive months (Oct onward) are precisely when the World
Series itself is being played, and NFL's (Feb onward) start right
around Super Bowl week; same risk for NBA and the Finals. Labeling
that "final" would have been actively wrong exactly while a real
scoring event is still live — worse than the "medium forever" bug
this was meant to fix, since "final" is a stronger, more confident
claim than "medium" ever was. Reverted those five call sites back to
`'deterministic'`, which only ever claimed "not modeled, mirrors the
live value" — true regardless of whether a championship is still
in progress. This also means MLB specifically does NOT get `'final'`
from this change, despite being one of the categories the user named
— getting it there safely needs a real "is the championship also
decided" signal for `runStatic`'s shortcut, not just the calendar
month, and that's left as follow-up work, not invented here under
time pressure. Country's `'deterministic'` was never touched either
way: it means "not modeled, mirrors the live value" for a reason
unrelated to season timing (GDP/Olympics have no forecast at all, at
any point in the season).

**Not done, flagged instead**: this only gets categories to `final`,
not the fuller "low → medium → high → final" progression the user
actually asked for as the season moves along. There's no principled
`high` tier yet — doing that well needs a real signal (e.g. the
simulation's own p10/p90 spread relative to the category's scale, or
games/events remaining) chosen deliberately, not invented ad hoc; left
for the user to decide which signal should drive it before building it.

## Tennis/F1 base: replaced the guessed month table with real schedule data (2026-12)

`EVENTS_REMAINING_BY_MONTH` was a rough, hand-picked `{month: eventsLeft}`
table driving the base-projection extrapolation rate (not just a display
label — see "Ranking paths" above). Replaced with real data for both:

- **Tennis:** `tennisMajorsRemaining()` reuses `seasonTemplate()`
  (`api/_lib/calendarTemplate.js`) — the same real major dates
  calendarSync.js already trusts for the Calendar tab — instead of
  re-guessing them as a month bucket. Confirmed live: the old table read
  0 majors remaining every September–December, even though the
  Australian Open (this fantasy year's 4th major) doesn't happen until
  the following January and hadn't occurred yet — the exact bug this
  category's bonus gating was already fixed for (see "Individual-ranking
  sports" in the handler), just not in the base model until now. Real
  dates fix it the same way: majors remaining stays 1 through the whole
  AO wait instead of falsely freezing at 0.
- **F1:** `fetchF1RacesRemaining()` hits the same Jolpica/Ergast
  `races.json` endpoint `update-events.js`'s featured-GP bonus already
  uses — one live schedule, not a second hand-maintained copy that could
  drift from the real calendar (which moves by weeks every year). Falls
  back to the old month table on any fetch/parse failure, so this never
  trades a working fallback for a hard failure.

Both take an optional `now` parameter (unused in production, always the
real date) purely for deterministic tests — same pattern already
established by `cfpDecidedPickIds`'s own `now` argument. New tests:
`src/cron/rankingPointsModel.test.js`.

## Stock: real volatility-based swing, not zero movement either way (2026-12)

Stock used to go through `runStatic('Stock', 'trend_only', 'not_a_projection')`
— p10/p50/p90 always null, the only category in the app with literally no
modeled variance in either direction. That also meant Stock contributed
nothing to `me.swing` in Path to 1st (`proj.p90 === null` there is
treated as "no real spread to show").

Replaced with `buildStockVolatilityModel()`, now run through the same
Monte Carlo pipeline (`runCategory`) every other continuous category
uses:

- **Spread, not direction.** Each pick's own trailing 3-month daily
  closes (Yahoo Finance, same host/ticker convention `update-stocks.js`
  already uses) give a real historical daily volatility (stdev of daily
  log returns). That's scaled to the trading days remaining until the
  season ends and used as the standard deviation of a **zero-mean**
  normal draw added to the pick's current % change. Zero mean is
  deliberate: this file has no real signal for which way a stock moves,
  only a real, measured fact about how much it typically moves — the
  same "never invent a probability or trend" line this doc already draws
  for every other category.
- **Unclamped.** Every accumulation-style base model above floors its
  delta at 0 (points only go up). A stock can fall, so this is the one
  model allowed to return a negative delta.
- Falls back to held-flat (delta always 0, not a guess) when a ticker's
  history can't be fetched or there are fewer than 10 daily bars —
  confidence stays `low` either way, since even a successful fetch is a
  short-horizon normal-return approximation of something genuinely
  fat-tailed, not a forecast to trust the way, say, a sports win% model
  is.
- Once the season is over (no trading days remain), held flat with
  `static:` sourceNote — picks up `categoryIsFinal` for free, same as
  every other category using that convention.

New tests: `src/cron/stockVolatility.test.js`.

## Path to 1st: rival base-points variance, both directions (2026-12)

Flagged earlier in this doc's own "Path to 1st" audit: rivals' still-live
base points (an in-season NBA/NHL team, an undecided Stock pick, etc.)
were assumed to land exactly at today's projection, with zero modeled
upside or downside — only MY OWN base points got a real swing ("Beat
projection by X+", from `buildSeason`'s `swing`, built off each category's
simulated `p90`). That's the gap this closes, without crossing the
feature's own hard rule: never show a probability, only concrete,
factual if-then results.

**Why this doesn't cross that line:** the existing "Beat projection by
X+" result for ME is already exactly this kind of claim — a real,
simulated threshold, not a percentage, with the actual cost/likelihood
math (`baseCost`) used only to RANK candidate paths against each other
and never displayed. A rival falling short of THEIR OWN projection by a
real, simulated amount is the same kind of claim from the other side —
not a new category of risk, just the mirror image of a result this
feature already ships.

**What changed:**
- `buildSeason` now also computes `downSwing` (root-sum-of-squares of
  each live category's `projectedTotal - p10`), the same way `swing`
  already uses `p90 - projectedTotal` — both real Monte Carlo output,
  never an invented trend. `p10` already existed in every projection row;
  it just wasn't used here before.
- `solve()`'s rival "slips" now also range over a rival's own `downSwing`,
  alongside their existing per-pick bonus slips, producing a real
  "Falls short of projection by N+" miss result (shown in the existing
  "If this falls short" column, next to misses like "Don't win the Super
  Bowl" — same framing, same column, same honesty bar) when that's
  cheaper than relying only on bonus-category misses.
- `baseCost()` is reused unchanged for both directions — it's calibrated
  off `swing`/`downSwing`, not off which side of the distribution it's
  describing, and a roughly-symmetric spread around the projected mean is
  what the simulation already assumes either way.

New tests: `src/utils/pathToFirst.test.js` ("a rival's still-live base
points can fall short too", "a rival's base downside has a real limit").
