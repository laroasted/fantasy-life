import { rerankAutoCategory } from "./SeasonSettings";

function country(gdps) {
  const owners = Object.keys(gdps);
  return {
    cats: { Country: owners.map((o) => ({ owner: o, base: 0, bonus: 0, total: 0 })) },
    detail: { Country: owners.map((o) => ({ owner: o, gdp: gdps[o], base: 0, bonus: 0, total: 0 })) },
  };
}
const baseOf = (s, o) => s.cats.Country.find((x) => x.owner === o).base;

test("ranks by GDP, splitting ties like the crons", () => {
  const s = country({ A: 3.1, B: 2.0, C: 2.0, D: -1.4 });
  rerankAutoCategory(s.cats, s.detail, "Country", []);
  expect([baseOf(s, "A"), baseOf(s, "B"), baseOf(s, "C"), baseOf(s, "D")]).toEqual([4, 2.5, 2.5, 1]);
});

test("a country with no GDP figure ranks last, below negative growth", () => {
  const s = country({ A: 1.0, B: null, C: -2.0 });
  rerankAutoCategory(s.cats, s.detail, "Country", []);
  expect([baseOf(s, "A"), baseOf(s, "C"), baseOf(s, "B")]).toEqual([3, 2, 1]);
});

test("a locked base is left alone but still holds its place in the ranking", () => {
  const s = country({ A: 3.0, B: 2.0, C: 1.0 });
  s.cats.Country[0].base = 9;
  rerankAutoCategory(s.cats, s.detail, "Country", [], { "Country|A|base": true });
  expect([baseOf(s, "A"), baseOf(s, "B"), baseOf(s, "C")]).toEqual([9, 2, 1]);
});

test("Country's GDP lock also protects its base, as in update-country.js", () => {
  const s = country({ A: 3.0, B: 2.0, C: 1.0 });
  s.cats.Country[2].base = 7;
  rerankAutoCategory(s.cats, s.detail, "Country", [], { "Country|C|gdp": true });
  expect([baseOf(s, "A"), baseOf(s, "B"), baseOf(s, "C")]).toEqual([3, 2, 7]);
});

test("Musician ranks by chart weeks with each #1 week counted twice, like update-billboard.js", () => {
  const cats = { Musician: [{ owner: "A", base: 0, bonus: 0 }, { owner: "B", base: 0, bonus: 0 }] };
  const detail = { Musician: [
    { owner: "A", songs: [{ title: "x", weeks: 10, numOneWeeks: 0 }] },
    { owner: "B", songs: [{ title: "y", weeks: 8, numOneWeeks: 3 }] },
  ] };
  rerankAutoCategory(cats, detail, "Musician", []);
  expect(cats.Musician.find((x) => x.owner === "B").base).toBe(2);
  expect(cats.Musician.find((x) => x.owner === "A").base).toBe(1);
});
