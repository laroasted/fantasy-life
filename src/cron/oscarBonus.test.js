/**
 * @jest-environment node
 */
// Oscar nomination scoring, on the acting categories copied from the real
// 98th Academy Awards article.
jest.mock("@supabase/supabase-js", () => ({ createClient: () => ({}) }));
const { computeOscarCategoryResults, resolveOscarBonusForPick, resolveOscars, OSCAR_CATEGORIES } = require("../../api/cron/update-entertainment");
const { addSingleWinnerTier, onlyNominees, leadOscarBanked } = require("../../api/cron/update-projections").__testing;

const AIRED = `| {{Award category|#F9EFAA|[[Academy Award for Best Actor|Best Actor in a Leading Role]]}}
* '''[[Michael B. Jordan]] – ''[[Sinners (2025 film)|Sinners]]'' as Elijah "Smoke" Moore / Elias "Stack" Moore ‡'''
** [[Timothée Chalamet]] – ''[[Marty Supreme]]'' as Marty Mauser
** [[Ethan Hawke]] – ''[[Blue Moon (2025 film)|Blue Moon]]'' as [[Lorenz Hart]]
| {{Award category|#F9EFAA|[[Academy Award for Best Actress|Best Actress in a Leading Role]]}}
* '''[[Jessie Buckley]] – ''[[Hamnet (film)|Hamnet]]'' as [[Anne Hathaway (wife of Shakespeare)|Agnes Shakespeare]] ‡'''
** [[Kate Hudson]] – ''[[Song Sung Blue (2025 film)|Song Sung Blue]]'' as [[Claire Sardina]]
|-
| {{Award category|#F9EFAA|[[Academy Award for Best Supporting Actor|Best Actor in a Supporting Role]]}}
* '''[[Sean Penn]] – ''[[One Battle After Another]]'' as Col. Steven J. Lockjaw ‡'''
** [[Benicio del Toro]] – ''One Battle After Another'' as Sensei Sergio St. Carlos
|-`;
const NOMS = AIRED.replace(/'''/g, "").replace(/ ‡/g, "").replace(/^\*\* /gm, "* ");
const score = (cat, pick, page, allowWinner, note) =>
  resolveOscarBonusForPick(pick, computeOscarCategoryResults(page, OSCAR_CATEGORIES[cat], allowWinner), note);

test("nominations score before the ceremony", () => {
  expect(score("Actor", "Timothée Chalamet", NOMS, false)).toEqual({ tier: 3, label: "Nominated Best Actor (Marty Supreme)" });
  expect(score("Actor", "Michael B. Jordan", NOMS, false)).toEqual({ tier: 3, label: "Nominated Best Actor (Sinners)" });
  expect(score("Actor", "Benicio del Toro", NOMS, false)).toEqual({ tier: 2, label: "Nominated Best Supporting Actor (One Battle After Another)" });
  expect(score("Actor", "Tom Holland", NOMS, false)).toBeNull();
});

test("a win replaces the nomination, and only from ceremony day", () => {
  expect(score("Actor", "Michael B. Jordan", AIRED, false).tier).toBe(3);
  expect(score("Actor", "Michael B. Jordan", AIRED, true)).toEqual({ tier: 10, label: "Won Best Actor (Sinners)" });
  expect(score("Actor", "Sean Penn", AIRED, true).tier).toBe(7);
  expect(score("Actress", "Kate Hudson", AIRED, true).tier).toBe(3);
});

test("accents and punctuation in a name never cost a bonus", () => {
  expect(score("Actor", "Timothee Chalamet", AIRED, true).tier).toBe(3);
  expect(score("Actor", "Michael B Jordan", AIRED, true).tier).toBe(10);
  const page = AIRED.replace("[[Jessie Buckley]]", "[[Penélope Cruz]]").replace("[[Kate Hudson]]", "[[Lupita Nyong'o]]");
  expect(score("Actress", "Penelope Cruz", page, true)).toEqual({ tier: 10, label: "Won Best Actress (Hamnet)" });
  expect(score("Actress", "Lupita Nyongo", page, true).tier).toBe(3);
});

test("names match on whole words, not parts of one", () => {
  const page = AIRED.replace("[[Sean Penn]]", "[[Sean Pennington]]");
  expect(score("Actor", "Sean Penn", page, true)).toBeNull();
});

test("a role named after a real person isn't that person's nomination", () => {
  expect(score("Actress", "Anne Hathaway", AIRED, true)).toBeNull();
  expect(score("Actress", "Jessie Buckley", AIRED, true).tier).toBe(10);
});

test("two nominations in one category score once; lead plus supporting add up", () => {
  const twice = NOMS.replace("* [[Ethan Hawke]]", "* [[Timothée Chalamet]]").replace("* [[Benicio del Toro]]", "* [[Timothée Chalamet]]");
  expect(score("Actor", "Timothée Chalamet", twice, false)).toEqual({
    tier: 5, label: "Nominated Best Actor (Marty Supreme, Blue Moon) | Nominated Best Supporting Actor (One Battle After Another)",
  });
});

test("a stored win or an unreadable category keeps its credit", () => {
  expect(score("Actor", "Michael B. Jordan", NOMS, true, "Won Best Actor (Sinners)").tier).toBe(10);
  const leadGone = NOMS.slice(NOMS.indexOf("|-")).replace("Benicio del Toro", "Ethan Hawke");
  expect(score("Actor", "Ethan Hawke", leadGone, false, "Nominated Best Actor (Blue Moon)").tier).toBe(5);
});

test("projections consider only nominees once nominations are out", () => {
  const picks = [{ id: 1, bonus_note: "Nominated Best Actor (X) | Nominated Best Supporting Actor (Y)" }, { id: 2, bonus_note: null }, { id: 3, bonus_note: "Nominated Best Actress (Z)" }];
  expect(leadOscarBanked([{ id: 2, bonus_note: null }], "Best Actor")).toBeNull();
  const banked = leadOscarBanked(picks, "Best Actor");
  expect(banked).toEqual({ 1: 3 });
  const models = [{ id: 1, bonusSampler: () => 5 }, { id: 2, bonusSampler: () => 0 }];
  const out = addSingleWinnerTier(models, onlyNominees({ 1: 0.1, 2: 0.9 }, banked), 10, "Projected", banked);
  expect(out.map((m) => m.bonusSampler())).toEqual([12, 0]);
});

test("a nomination missing from a full category is cleared; from a partial one it's kept", () => {
  const note = "Nominated Best Actor (Joker)";
  const full = NOMS.replace("* [[Ethan Hawke]]", "* [[Leonardo DiCaprio]] – ''[[X]]'' as Bob\n* [[Wagner Moura]] – ''[[Y]]'' as A\n* [[Ethan Hawke]]");
  expect(score("Actor", "Joaquin Phoenix", full, false, note)).toEqual({ tier: 0, label: "" });
  expect(score("Actor", "Joaquin Phoenix", NOMS, false, note)).toEqual({ tier: 3, label: note });
  // Notes this job didn't write, and a page that didn't load, change nothing.
  expect(score("Actor", "Joaquin Phoenix", full, false, "Commissioner's gift")).toBeNull();
  expect(resolveOscarBonusForPick("Joaquin Phoenix", [], note)).toBeNull();
});

test("winners need a readable ceremony date that has passed", async () => {
  const page = async (date) => {
    const text = `{{Infobox film awards\n| date = ${date}\n}}\n${AIRED}`;
    global.fetch = async () => ({ ok: true, status: 200, json: async () => ({ parse: { wikitext: { "*": text } } }), text: async () => text });
    return (await resolveOscars(2026)).allowWinner;
  };
  expect(await page("{{Start date|2020|3|14}}")).toBe(true);
  expect(await page("March 14, 2020")).toBe(true);
  expect(await page("{{Start date|2999|3|14}}")).toBe(false);
  expect(await page("TBD")).toBe(false);
});
