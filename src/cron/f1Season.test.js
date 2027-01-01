/**
 * @jest-environment node
 */
const { fetchF1Standings } = require("../../api/cron/update-events").__testing;

// ESPN's page for a season it has no standings for shows the previous one.
const espn = (year) => `<title>${year} - Formula 1 F1 Standings - ESPN</title>
  <a href="/racing/driver/_/id/4665/max-verstappen">Max Verstappen</a></td><td class="x">341</td>`;
const jolpica = { MRData: { StandingsTable: { StandingsLists: [{ DriverStandings: [{ points: "25", Driver: { givenName: "George", familyName: "Russell" } }] }] } } };

function stub(pageYear, jolpicaBody) {
  global.fetch = jest.fn(async (url) => {
    if (url.includes("www.espn.com")) return { ok: true, text: async () => espn(pageYear) };
    if (url.includes("jolpi.ca")) return { ok: true, json: async () => jolpicaBody };
    return { ok: false, status: 404 };
  });
}
beforeEach(() => jest.spyOn(console, "log").mockImplementation(() => {}));
afterEach(() => jest.restoreAllMocks());

test("last season's standings never score the new season", async () => {
  stub(2026, { MRData: { StandingsTable: { StandingsLists: [] } } });
  expect(await fetchF1Standings(2027)).toBeNull();
  stub(2026, jolpica);
  expect(await fetchF1Standings(2027)).toEqual([{ name: "George Russell", shortName: "", points: 25 }]);
});

test("the right season's page is used", async () => {
  stub(2027, jolpica);
  expect(await fetchF1Standings(2027)).toMatchObject([{ name: "Max Verstappen", points: 341 }]);
});
