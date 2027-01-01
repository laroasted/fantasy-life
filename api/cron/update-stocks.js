/**
 * Fantasy Life — Daily Stock Price Updater
 * Respects commissioner locks from seasons.locks column.
 *
 * Tiebreaker: stocks with the same % change split/average the base points
 * they collectively occupy.
 * e.g. 2-way tie for ranks 1–2 out of 12 = (12+11)/2 = 11.5 each
 *
 * Stock splits: pctChange is (closePrice - openPrice) / openPrice, where
 * openPrice is a snapshot taken once, at draft time, and never otherwise
 * touched. A forward N-for-1 split divides the live trading price by N
 * with zero real change to anyone's position — SNDK's 8-for-1 split
 * (effective 2026-11-20) turned a flat stock into an apparent ~-87.5% move
 * because openPrice was still carrying the pre-split price. fetchPrice()
 * below also asks Yahoo for any splits between openPrice's capture date
 * and today and rebases openPrice by the cumulative factor — the same
 * thing a brokerage does to your cost basis after a split — so this is a
 * one-time fix for SNDK and an evergreen one for every future split on
 * any ticker. See phase23_stock_split_adjustments.sql for the column this
 * uses to avoid re-applying a split it already folded in.
 */
 
const { startCron, loadActiveSeason, loadMemberNames, noteWriteError, finishRun, isFieldLocked, assignRankPoints, updatePickScore, scoreDelta } = require('../_lib/scoring');
const { writeScoreEventsAndNotify } = require('../_lib/push');
const { localDateString, addDays } = require('../_lib/dates');
const { countsDividends, stockReturn } = require('../../src/constants/stock');

 
/**
 * Fetches the current price, plus any stock splits between `sinceUnix`
 * (unix seconds — either the last split this pick already folded into its
 * open price, or its draft date if it's never had one) and now.
 *
 * Yahoo's chart API returns splits as `events.splits`, keyed by the
 * split's own unix timestamp, e.g. SNDK's 8-for-1:
 *   { "1795185000": { date: 1795185000, numerator: 8, denominator: 1 } }
 * A forward N-for-1 split has numerator=N, denominator=1 (reverse splits
 * are the same shape the other way round); the price-rebasing factor is
 * always denominator/numerator. Confirmed against SNDK's real numbers:
 * $776.22 pre-split * (1/8) = $97.03, its actual first post-split price.
 */
async function fetchPrice(ticker, sinceUnix) {
  try {
    // Yahoo Finance uses dashes not dots for class shares (e.g. BRK.B must be BRK-B)
    var yahooTicker = ticker.replace(/\./g, '-');
    var period1 = sinceUnix || (Math.floor(Date.now() / 1000) - 400 * 86400);
    var period2 = Math.floor(Date.now() / 1000) + 86400; // pad a day for clock skew
    // interval=1mo, not 1d: split events are metadata independent of bar
    // granularity (confirmed against Yahoo's real response), and this
    // window only ever grows over a season — daily bars would mean
    // fetching and parsing an ever-larger full-season OHLC history just
    // to check for splits, for every stock pick, on every single run.
    var url = 'https://query1.finance.yahoo.com/v8/finance/chart/' + yahooTicker
      + '?period1=' + period1 + '&period2=' + period2 + '&interval=1mo&events=split';
    var res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
    // 404 is Yahoo's answer for an unknown symbol ("No data found, symbol
    // may be delisted"): a pick problem, reported as unmatched. Any other
    // failure is transient and just preserves the stored score.
    if (res.status === 404) { console.error('Yahoo Finance has no symbol ' + ticker); return { notFound: true }; }
    if (!res.ok) { console.error('Yahoo Finance HTTP ' + res.status + ' for ' + ticker); return null; }
    var data = await res.json();
    if (data?.chart?.error?.code === 'Not Found') { console.error('Yahoo Finance has no symbol ' + ticker); return { notFound: true }; }
    var result = data?.chart?.result?.[0];
    var meta = result?.meta;
    if (!meta) { console.error('No meta data for ' + ticker); return null; }
    var price = meta.regularMarketPrice || meta.previousClose || null;
    if (price === null) return null;
    var splitsByTimestamp = (result.events && result.events.splits) || {};
    var splits = Object.values(splitsByTimestamp).filter(function(s) { return !sinceUnix || s.date > sinceUnix; });
    return { price: price, splits: splits };
  } catch (err) { console.error('Failed to fetch ' + ticker + ':', err.message); return null; }
}
 
// The last close before draft day ("YYYY-MM-DD", Eastern), which is what a
// Stock pick is measured from: 2026's Sunday draft used Friday's close.
// Returns { price, dividendFactor }, { notFound: true } for an unknown ticker,
// or null. Yahoo lowers past adjusted closes for every dividend since, so
// close / adjusted close is what reinvesting them has added (1.02 = 2%).
async function fetchOpeningPrice(ticker, draftDay) {
  try {
    var unix = function(day) { return Math.floor(Date.parse(day + 'T00:00:00Z') / 1000); };
    var url = 'https://query1.finance.yahoo.com/v8/finance/chart/' + ticker.replace(/\./g, '-')
      + '?period1=' + unix(addDays(draftDay, -10)) + '&period2=' + unix(addDays(draftDay, 1)) + '&interval=1d';
    var res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(10000) });
    if (res.status === 404) return { notFound: true };
    if (!res.ok) { console.error('Yahoo Finance HTTP ' + res.status + ' for ' + ticker + ' opening price'); return null; }
    var chart = (await res.json())?.chart;
    if (chart?.error?.code === 'Not Found') return { notFound: true };
    var result = chart?.result?.[0];
    var closes = result?.indicators?.quote?.[0]?.close || [];
    var adjusted = result?.indicators?.adjclose?.[0]?.adjclose || [];
    var before = (result?.timestamp || [])
      .map(function(t, i) { return { day: localDateString(new Date(t * 1000)), close: closes[i], adjusted: adjusted[i] }; })
      .filter(function(b) { return b.close > 0 && b.day < draftDay; });
    var last = before[before.length - 1];
    if (!last) return null;
    return { price: Math.round(last.close * 10000) / 10000, dividendFactor: last.adjusted > 0 ? last.close / last.adjusted : null };
  } catch (err) { console.error('Failed to fetch opening price for ' + ticker + ':', err.message); return null; }
}

// Ends the run as a failure: HTTP 500, so withRunLog records ok=false
// with this error text, refresh-all reports the job as failed, and no
// Refresh cooldown starts. Nothing has been written when this is called.
// Postgres 42703 (undefined column) on stock_prices almost always means
// supabase/phase23_stock_split_adjustments.sql hasn't been run.
function failRun(res, what, err) {
  var detail = (err && err.message) || String(err);
  if (err && err.code === '42703') detail += ' (run supabase/phase23_stock_split_adjustments.sql)';
  console.error('❌ update-stocks: ' + what + ': ' + detail + ' — existing scores preserved');
  return res.status(500).json({ error: 'update-stocks: ' + what, detail: detail });
}

module.exports = async function handler(req, res) {
  var supabase = startCron(req, res);
  if (!supabase) return undefined;
  console.log('📈 Fetching stock prices...\n');
 
  var season = await loadActiveSeason(supabase, 'year, locks, draft_date');
  if (!season) return res.status(200).json({ message: 'No active season found, skipping' });

  var seasonYear = season.year, locks = season.locks || {};
  // Falls back to fetchPrice()'s own 400-day lookback if a season somehow
  // has no draft_date — never expected, but splits are rare enough that a
  // slightly-too-wide window of "did this split since draft" costs nothing.
  var draftDateUnix = season.draft_date ? Math.floor(new Date(season.draft_date).getTime() / 1000) : null;
 
  var memberNameById = await loadMemberNames(supabase);
 
  var { data: picks, error: pickErr } = await supabase.from('picks').select('id, member_id, pick, base').eq('season_year', seasonYear).eq('category', 'Stock');
  // A read error is a failed run (non-200, so cron_runs logs ok=false,
  // Settings → Health shows it and two in a row push the commissioner),
  // not "no picks". Only a real empty result skips quietly.
  if (pickErr) return failRun(res, 'picks read failed', pickErr);
  if (!picks || picks.length === 0) return res.status(200).json({ message: 'No Stock picks found, skipping' });
 
  var pickIds = picks.map(function(p) { return p.id; });
  var { data: stockRows, error: stockErr } = await supabase.from('stock_prices').select('pick_id, open_price, split_adjusted_through, pre_split_open_price').in('pick_id', pickIds);
  // Before this check, any error here (e.g. phase23's columns missing)
  // left stockRows null, every pick then hit "No open price" below, and
  // the run ended as an ordinary 200 "No prices fetched" skip: Stock
  // scores froze with nothing anywhere saying so.
  if (stockErr) return failRun(res, 'stock_prices read failed', stockErr);
  var openPriceByPickId = {}, splitAdjustedThroughByPickId = {}, preSplitOpenPriceByPickId = {};
  (stockRows || []).forEach(function(s) {
    openPriceByPickId[s.pick_id] = Number(s.open_price);
    splitAdjustedThroughByPickId[s.pick_id] = s.split_adjusted_through;
    preSplitOpenPriceByPickId[s.pick_id] = s.pre_split_open_price == null ? null : Number(s.pre_split_open_price);
  });

  var priceResults = [];
  // Tickers Yahoo doesn't know (see fetchPrice). Reported in results.Stock
  // for Settings → Health and the cron_runs alerts (api/_lib/cronRuns.js).
  var unmatchedPicks = [];
  // Picks with no usable draft-day price. One or two is a data gap in
  // stock_prices for those picks, reported as missingOpenPrice (not
  // unmatched, which means Yahoo doesn't know the ticker and drives the
  // "check spelling" alert); all of them means the table itself is wrong,
  // which is a failed run.
  var noOpenPricePicks = [];
  var hasOpenPrice = function(p) { return openPriceByPickId[p.id] > 0; };

  // A new season's picks start with no opening price, so the first run after
  // the draft fills it in. One already there, typed in Settings or saved by an
  // earlier run, is never replaced.
  var draftDay = season.draft_date ? localDateString(new Date(season.draft_date)) : null;
  var withDividends = countsDividends(seasonYear) && !!draftDay;
  if (draftDay) {
    for (var newPick of picks.filter(function(p) { return !hasOpenPrice(p); })) {
      if (isFieldLocked(locks, 'Stock', memberNameById[newPick.member_id] || newPick.member_id, 'openPrice')) continue;
      var opening = await fetchOpeningPrice(newPick.pick, draftDay);
      if (opening && opening.notFound) unmatchedPicks.push({ member: newPick.member_id, pick: newPick.pick });
      if (!opening || !opening.price) continue;
      // Yahoo's past closes already include every split up to now.
      var through = Math.floor(Date.now() / 1000);
      var { error: openErr } = await supabase.from('stock_prices').upsert(
        { pick_id: newPick.id, open_price: opening.price, split_adjusted_through: through }, { onConflict: 'pick_id' });
      noteWriteError(supabase, 'stock_prices ' + newPick.member_id, openErr);
      if (openErr) { console.error('  ' + newPick.pick + ': opening price not saved:', openErr.message); continue; }
      openPriceByPickId[newPick.id] = opening.price;
      splitAdjustedThroughByPickId[newPick.id] = through;
      console.log('  ' + newPick.pick + ': opening price set to $' + opening.price.toFixed(2) + ' (last close before ' + draftDay + ')');
    }
  }

  if (!picks.some(hasOpenPrice) && unmatchedPicks.length < picks.length) {
    return failRun(res, 'no Stock pick has an open price', { message: 'stock_prices has no usable open_price for any of ' + picks.length + ' Stock picks' });
  }

  for (var pick of picks) {
    var ticker = pick.pick;
    var openPrice = openPriceByPickId[pick.id];
    if (!hasOpenPrice(pick)) {
      if (unmatchedPicks.some(function(u) { return u.member === pick.member_id; })) continue;
      console.warn('  ' + ticker + ': No open price or open price is 0 — skipping (check stock_prices table)');
      noOpenPricePicks.push({ member: pick.member_id, pick: ticker });
      continue;
    }
    // Where to start looking for splits: right after the last one this
    // pick already folded in, or its draft date if it's never had one.
    var splitCheckSince = splitAdjustedThroughByPickId[pick.id] || draftDateUnix;
    var fetched = await fetchPrice(ticker, splitCheckSince);
    if (fetched === null) { console.warn('  ' + ticker + ': Failed to fetch — preserving existing'); continue; }
    if (fetched.notFound) { console.warn('  ' + ticker + ': unknown ticker — preserving existing'); unmatchedPicks.push({ member: pick.member_id, pick: ticker }); continue; }
    var closePrice = fetched.price;

    // Rebase openPrice for every split since the last check, oldest first,
    // and remember the latest one applied so a future run (Yahoo keeps
    // returning the same historical split forever) doesn't apply it again.
    var splitAdjustedThrough = splitAdjustedThroughByPickId[pick.id] || null;
    var preSplitOpenPrice = preSplitOpenPriceByPickId[pick.id];
    var splitNotes = [];
    fetched.splits.sort(function(a, b) { return a.date - b.date; }).forEach(function(s) {
      // Only the very first split this pick ever sees needs to record the
      // true original price — once set, never overwrite it again.
      if (preSplitOpenPrice == null) preSplitOpenPrice = openPrice;
      openPrice = openPrice * (s.denominator / s.numerator);
      splitAdjustedThrough = s.date;
      splitNotes.push(s.numerator + '-for-' + s.denominator + ' on ' + new Date(s.date * 1000).toISOString().slice(0, 10));
    });
    if (splitNotes.length > 0) console.log('  ' + ticker + ': split-adjusted open price for ' + splitNotes.join(', ') + ' → $' + openPrice.toFixed(2));

    var dividendFactor = 1;
    if (withDividends) {
      // Without this a pick would briefly rank on price alone, so a failed
      // read keeps its score, like a failed price.
      dividendFactor = ((await fetchOpeningPrice(ticker, draftDay)) || {}).dividendFactor;
      if (!dividendFactor) { console.warn('  ' + ticker + ': no dividend data — preserving existing'); continue; }
    }
    var pctChange = stockReturn(openPrice, closePrice, dividendFactor);
    priceResults.push({ ...pick, dividendFactor: dividendFactor, openPrice: openPrice, closePrice: closePrice, pctChange: pctChange, splitAdjustedThrough: splitAdjustedThrough, preSplitOpenPrice: preSplitOpenPrice == null ? null : preSplitOpenPrice });
    console.log('  ' + ticker + ': $' + openPrice.toFixed(2) + ' → $' + closePrice.toFixed(2) + ' (' + (pctChange >= 0 ? '+' : '') + pctChange.toFixed(2) + '%)');
  }
 
  if (priceResults.length === 0) {
    return res.status(200).json({
      message: 'No prices fetched, existing scores preserved',
      results: { Stock: { status: 'skipped', reason: 'no prices fetched', total: picks.length, unmatched: unmatchedPicks, missingOpenPrice: noOpenPricePicks,
        noneMatched: unmatchedPicks.length > 0 && unmatchedPicks.length === picks.length } },
    });
  }
 
  // Sort descending by pctChange, then apply tiebreaker
  priceResults.sort(function(a, b) { return b.pctChange - a.pctChange; });
  priceResults = assignRankPoints(priceResults, picks.length, { metricKey: 'pctChange' });
 
  var updated = 0, rankings = [];
  // Collected across every stock pick, then batch-written once at the end
  // via writeScoreEventsAndNotify (api/_lib/push.js) — same pattern
  // update-sports.js established first. Deliberately diffs `base` ONLY,
  // never bonus: pickUpdate.bonus is unconditionally forced to 0 below
  // whenever base isn't locked (there's no real Stock bonus mechanism
  // behind it), so diffing it would generate a "bonus -X" score_events
  // row — and a push — on every run that just resets a leftover value,
  // not a real change. Confirmed with the user before building this.
  var scoreEvents = [];

  for (var r of priceResults) {
    var ownerName = memberNameById[r.member_id] || r.member_id;
    var baseLocked = isFieldLocked(locks, 'Stock', ownerName, 'base');
    var metricLocked = isFieldLocked(locks, 'Stock', ownerName, 'metric');
    // SeasonSettings.jsx's Stock editor also lets the commissioner lock
    // 'openPrice'/'closePrice' directly (its own detail-row fields,
    // distinct from base/metric above) — honor those the same way, so a
    // manual correction here can't be silently overwritten by this cron.
    var openPriceLocked = isFieldLocked(locks, 'Stock', ownerName, 'openPrice');
    var closePriceLocked = isFieldLocked(locks, 'Stock', ownerName, 'closePrice');

    var pickUpdate = { updated_at: new Date().toISOString() };
    if (!baseLocked) { pickUpdate.base = r.newBase; pickUpdate.bonus = 0; }
    if (!metricLocked) pickUpdate.metric = Math.round(r.pctChange * 100) / 100;

    var skipped = [];
    if (baseLocked) skipped.push('base');
    if (metricLocked) skipped.push('metric');
    if (openPriceLocked) skipped.push('openPrice');
    if (closePriceLocked) skipped.push('closePrice');
    if (skipped.length > 0) console.log('  ' + ownerName + ': skipped locked: ' + skipped.join(', '));
 
    var write = await updatePickScore(supabase, r.id, pickUpdate, baseLocked ? {} : { base: r.base });
    if (write.error) { console.error('  Failed to update pick ' + r.member_id + ':', write.error.message); continue; }
    if (!write.ok) { console.log('  ' + r.member_id + ': a concurrent run already applied this, skipping'); continue; }

    var stockUpdate = {};
    if (!closePriceLocked) stockUpdate.close_price = r.closePrice;
    if (!openPriceLocked) {
      stockUpdate.open_price = r.openPrice;
      stockUpdate.split_adjusted_through = r.splitAdjustedThrough;
      // Record the true pre-split price once, the first time a split is
      // ever applied, so rebasing open_price for comparison against
      // closePrice doesn't permanently erase what was actually drafted.
      if (r.preSplitOpenPrice !== null) stockUpdate.pre_split_open_price = r.preSplitOpenPrice;
    }
    var { error: stockUpdateErr } = await supabase.from('stock_prices').update(stockUpdate).eq('pick_id', r.id);
    noteWriteError(supabase, 'stock_prices ' + r.member_id, stockUpdateErr);
    if (stockUpdateErr) { console.error('  Failed to update stock_prices ' + r.member_id + ':', stockUpdateErr.message); continue; }

    updated++;

    // base-only diff against the pre-update row (r.base) — see the
    // scoreEvents comment above for why bonus is deliberately excluded.
    // A locked base means pickUpdate.base was never set, so newBaseVal
    // === r.base and delta is naturally 0, no special case needed to
    // skip locked no-ops.
    var newBaseVal = baseLocked ? (Number(r.base) || 0) : (Number(r.newBase) || 0);
    var delta = scoreDelta({ base: r.base }, { base: newBaseVal });
    if (delta !== 0) {
      scoreEvents.push({
        season_year: seasonYear,
        member_id: r.member_id,
        category: 'Stock',
        delta: delta,
        cause: r.pick + ' ' + (r.pctChange >= 0 ? '+' : '') + r.pctChange.toFixed(2) + '% ($' + r.openPrice.toFixed(2) + ' → $' + r.closePrice.toFixed(2) + (r.dividendFactor > 1.00005 ? ' plus dividends' : '') + ')',
        source: 'update-stocks',
      });
    }

    rankings.push({ rank: r.rank, member: r.member_id, ticker: r.pick, openPrice: r.openPrice.toFixed(2), closePrice: r.closePrice.toFixed(2), pctChange: r.pctChange.toFixed(2) + '%', basePoints: baseLocked ? 'locked' : r.newBase, lockedFields: skipped.length > 0 ? skipped : undefined });
  }

  await writeScoreEventsAndNotify(supabase, scoreEvents, memberNameById);

  console.log('\n✅ Updated ' + updated + '/' + priceResults.length + ' stock scores');
  return finishRun(res, supabase, { message: 'Updated ' + updated + '/' + priceResults.length + ' stock scores', season: seasonYear, timestamp: new Date().toISOString(), rankings: rankings,
    results: { Stock: { status: 'updated', updated: updated, total: picks.length, unmatched: unmatchedPicks, missingOpenPrice: noOpenPricePicks } } });
};

module.exports.fetchPrice = fetchPrice;
module.exports.fetchOpeningPrice = fetchOpeningPrice;

// Run log + Health panel + failure alerts (api/_lib/cronRuns.js). Keep last:
// it wraps the export and keeps every helper attached to it above.
module.exports = require('../_lib/cronRuns').withRunLog('update-stocks', module.exports);
