/**
 * @jest-environment node
 */
// Response shape of api/draft-lookup.js: every candidate carries the
// external id + source DraftTool.jsx stores on the pick (roadmap 6a).

jest.mock("../../api/cron/update-sports", () => ({
  ESPN_LEAGUES: { MLS: { sport: "soccer", league: "usa.1" } },
  fetchESPNStandings: jest.fn(async () => [
    { id: 18418, displayName: "Inter Miami CF", teamName: "Miami", location: "Inter Miami", abbreviation: "MIA" },
    { id: 9726, displayName: "LA Galaxy", teamName: "Galaxy", location: "LA", abbreviation: "LA" },
  ]),
}));
jest.mock("../../api/cron/update-college", () => ({
  COLLEGE_LEAGUES: { NCAAF: { sport: "football", league: "college-football" }, NCAAB: { sport: "basketball", league: "mens-college-basketball" } },
  fetchESPNTeams: jest.fn(async () => [
    { id: 333, displayName: "Alabama Crimson Tide", teamName: "Crimson Tide", location: "Alabama", abbreviation: "ALA" },
  ]),
}));

process.env.TMDB_API_KEY = "test-key";
const handler = require("../../api/draft-lookup");

function call(query) {
  return new Promise((resolve) => {
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(body) { resolve({ status: this.statusCode, body }); },
    };
    handler({ query }, res);
  });
}

function mockFetchJson(body) {
  global.fetch = jest.fn(async () => ({ ok: true, json: async () => body }));
}

afterEach(() => { delete global.fetch; });

it("actor candidates carry a TMDB person id", async () => {
  mockFetchJson({ results: [{ id: 31, name: "Tom Hanks", known_for: [{ title: "Big" }], profile_path: null }] });
  const { body } = await call({ category: "actor", query: "tom hanks" });
  expect(body.candidates).toEqual([
    { id: "31", source: "tmdb_person", label: "Tom Hanks", sublabel: "Big", photoUrl: null },
  ]);
});

it("musician candidates carry a MusicBrainz artist id", async () => {
  mockFetchJson({ artists: [{ id: "20244d07-534f-4eff-b4d4-930878889970", name: "Taylor Swift", type: "Person" }] });
  const { body } = await call({ category: "musician", query: "taylor" });
  expect(body.candidates[0]).toMatchObject({ id: "20244d07-534f-4eff-b4d4-930878889970", source: "musicbrainz_artist", label: "Taylor Swift" });
});

it("stock candidates carry the upper-cased ticker as id", async () => {
  mockFetchJson({ quotes: [{ symbol: "aapl", longname: "Apple Inc." }, { longname: "no symbol" }] });
  const { body } = await call({ category: "stock", query: "apple" });
  expect(body.candidates).toEqual([
    { id: "AAPL", source: "ticker", label: "AAPL", sublabel: "Apple Inc.", photoUrl: null },
  ]);
});

it("team candidates carry an ESPN team id", async () => {
  const mls = await call({ category: "team", sport: "mls", query: "miami" });
  expect(mls.body.candidates).toEqual([
    { id: "18418", source: "espn_team", label: "Inter Miami CF", sublabel: "MIA", photoUrl: null },
  ]);
  const ncaaf = await call({ category: "team", sport: "ncaaf", query: "bama" });
  expect(ncaaf.body.candidates[0]).toMatchObject({ id: "333", source: "espn_team", label: "Alabama Crimson Tide" });
});

it("still degrades to an empty list on failure, and rejects unknown categories", async () => {
  global.fetch = jest.fn(async () => { throw new Error("down"); });
  jest.spyOn(console, "warn").mockImplementation(() => {});
  expect((await call({ category: "actor", query: "tom" })).body).toEqual({ candidates: [] });
  console.warn.mockRestore();
  expect((await call({ category: "golf", query: "tiger" })).status).toBe(400);
});
