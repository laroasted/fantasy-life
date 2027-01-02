/**
 * @jest-environment node
 */
// Betting markets and picks don't agree on accents or punctuation
// (api/cron/update-projections.js, matchMarketProbabilities).
jest.mock("@supabase/supabase-js", () => ({ createClient: () => ({}) }));
const { matchMarketProbabilities, mentionsTeam } = require("../../api/cron/update-projections").__testing;

const market = (question, price, groupItemTitle) => ({ question, groupItemTitle, outcomes: '["Yes","No"]', outcomePrices: JSON.stringify([String(price), String(1 - price)]) });
const match = (markets, names, opts) => matchMarketProbabilities([{ title: "Event 2027", markets }],
  names.map((n, id) => ({ id, nameVariants: [n] })), null, opts).probs;

test("people match with the accent on either side", () => {
  const markets = [
    market("Will Timothee Chalamet win Best Actor?", 0.4), market("Will Penélope Cruz win Best Actress?", 0.3),
    market("Will Sergio Perez win the Miami Grand Prix?", 0.2), market("Will Nicolai Højgaard win the Masters?", 0.1),
  ];
  expect(match(markets, ["Timothée Chalamet", "Penelope Cruz", "Sergio Pérez", "Nicolai Hojgaard"])).toEqual({ 0: 0.4, 1: 0.3, 2: 0.2, 3: 0.1 });
});

test("people match whatever the punctuation, and a possessive still counts", () => {
  const markets = [market("Will Michael B. Jordan win Best Actor?", 0.5), market("Will Lupita Nyong’o win?", 0.2), market("Will Beyoncé's album win?", 0.1)];
  expect(match(markets, ["Michael B Jordan", "Lupita Nyongo", "Beyonce", "Tom Holland"])).toEqual({ 0: 0.5, 1: 0.2, 2: 0.1, 3: null });
});

test("teams ignore accents but stay whole-word and keep their punctuation", () => {
  const strict = { strictWinner: true, targetYear: 2027 };
  const markets = [market("Will CF Montréal win the 2027 MLS Cup?", 0.2, "CF Montréal"), market("Will Texas A&M win the 2027 MLS Cup?", 0.3, "Texas A&M")];
  expect(match(markets, ["Montreal", "Texas"], strict)).toEqual({ 0: 0.2, 1: null });
  expect(mentionsTeam("Will San José State win?", "San Jose")).toBe(false);
  expect(mentionsTeam("Will San José State win?", "San Jose State")).toBe(true);
});

test("a hyphen doesn't send a player to the wrong market (live, January 2027)", () => {
  // The title market has no hyphen, so it used to be skipped for "reach the final".
  const events = [
    { title: "2027 Men's Australian Open Winner", markets: [market("Will Felix Auger Aliassime win the 2027 Australian Open?", 0.0105)] },
    { title: "Australian Open 2027: To Reach the Final (Men's Singles)", markets: [market("Will Felix Auger-Aliassime advance to the Final in Men's Singles at the 2027 Australian Open?", 0.35)] },
  ];
  expect(matchMarketProbabilities(events, [{ id: 1, nameVariants: ["Felix Auger-Aliassime"] }], null, {}).probs).toEqual({ 1: 0.0105 });
});
