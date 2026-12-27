/**
 * @jest-environment node
 */
// Tennis's Australian Open projection in api/cron/update-projections.js.
// Tennis bonuses add up across the season's majors (update-events.js
// fetchTennisMajorBonus sums the French Open, Wimbledon, US Open and the
// next January's AO), so the AO's projected bracket slot has to be ADDED
// to what a pick has already banked. It used to take the max of the two,
// so a pick with 5 banked and a projected AO final loss showed 5, not 8.
// Lives under src/ because that's the only folder Create React App's Jest
// runs. Only pure helpers run here, so the database is inert.

jest.mock("@supabase/supabase-js", () => ({ createClient: () => ({}) }));

const { rankIntoTierBonus, tennisAoBonusMode, TENNIS_AO_BRACKET } = require("../../api/cron/update-projections").__testing;

const { tierValues, tierLabels } = TENNIS_AO_BRACKET;

// What runCategory hands the bonus step: actualBonus is the banked total,
// and bonusSampler holds it flat until a bonus path replaces it.
const pick = (id, actualBonus) => ({ id, pickName: id, actualBonus, bonusSampler: () => actualBonus, bonusNote: null });
const projected = (models, id) => models.find((m) => m.id === id).bonusSampler();
const note = (models, id) => models.find((m) => m.id === id).bonusNote;

// Whole-field AO order: Alcaraz favorite, Sinner second, Zverev and
// Djokovic the semifinal losers, Fritz outside the modeled slots.
const field = {
  probs: { alcaraz: 0.38, sinner: 0.30, zverev: 0.06, djokovic: 0.08, fritz: 0.03 },
  fieldRanks: { alcaraz: 1, sinner: 2, djokovic: 3, zverev: 4, fritz: 7 },
};
const run = (models, opts) => rankIntoTierBonus(models, field.probs, tierValues, tierLabels, field.fieldRanks, opts);

describe("Tennis AO projection adds to banked points", () => {
  test("a pick with banked points gets the AO slot on top", () => {
    const out = run([pick("sinner", 5)], { accumulate: true });
    expect(projected(out, "sinner")).toBe(8); // 5 banked + 3 for losing the AO final
    expect(note(out, "sinner")).toBe("Projected to lose the Australian Open Final");
  });

  test("a big banked total no longer hides the AO slot", () => {
    const out = run([pick("zverev", 13)], { accumulate: true });
    expect(projected(out, "zverev")).toBe(15); // 13 banked + 2 for a semifinal loss
    expect(note(out, "zverev")).toBe("Projected to lose in the Australian Open Semifinal");
  });

  test("a pick with nothing banked gets just the slot", () => {
    const out = run([pick("alcaraz", 0)], { accumulate: true });
    expect(projected(out, "alcaraz")).toBe(5);
  });

  test("a pick outside the modeled slots keeps exactly what it banked", () => {
    const out = run([pick("fritz", 2)], { accumulate: true });
    expect(projected(out, "fritz")).toBe(2);
    expect(note(out, "fritz")).toBeNull();
  });

  test("a pick with no market match keeps exactly what it banked", () => {
    const out = run([pick("ruud", 3)], { accumulate: true });
    expect(projected(out, "ruud")).toBe(3);
  });

  test("ranks still come from the whole field, not just the drafted picks", () => {
    // Only Zverev drafted: he's 4th in the market, so he gets a semifinal
    // slot, not the champion's 5 for being the best drafted player.
    const out = run([pick("zverev", 0)], { accumulate: true });
    expect(projected(out, "zverev")).toBe(2);
  });

  test("single-bracket leagues keep the max behavior", () => {
    const out = run([pick("sinner", 5), pick("zverev", 13)]);
    expect(projected(out, "sinner")).toBe(5);
    expect(projected(out, "zverev")).toBe(13);
  });
});

describe("tennisAoBonusMode", () => {
  const row = (result, event_name = "Australian Open") => ({ pick_id: "p1", event_name, result });

  test("adds while this season's AO is still to be played", () => {
    expect(tennisAoBonusMode([row("Not yet played"), row("Winner", "US Open")], null)).toBe("addRanked");
  });

  test("adds when no AO rows exist yet", () => {
    expect(tennisAoBonusMode([], null)).toBe("addRanked");
    expect(tennisAoBonusMode([row(null), row("")], null)).toBe("addRanked");
  });

  test("stops adding once any pick's AO row shows a result, so it isn't counted twice", () => {
    expect(tennisAoBonusMode([row("Not yet played"), row("Before SF")], null)).toBe("replace");
    expect(tennisAoBonusMode([row("Winner")], null)).toBe("replace");
    expect(tennisAoBonusMode([row("Semifinal", "Aus Open")], null)).toBe("replace");
  });

  test("falls back to max when the rows can't be read", () => {
    expect(tennisAoBonusMode([], { message: "boom" })).toBe("replace");
  });
});
