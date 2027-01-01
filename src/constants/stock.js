// Shared by the app and api/cron/update-stocks.js, so CommonJS like countries.js.

// Dividends count, as if reinvested, from the 2027 season (commissioner,
// 2027-01). Earlier seasons are price change only.
const countsDividends = (seasonYear) => Number(seasonYear) >= 2027;

/** % return from two prices. dividendFactor is 1.02 when reinvested dividends added 2% more shares. */
const stockReturn = (openPrice, closePrice, dividendFactor = 1) =>
  (Number(openPrice) > 0 ? ((Number(closePrice) * dividendFactor) / Number(openPrice) - 1) * 100 : 0);

module.exports = { countsDividends, stockReturn };
