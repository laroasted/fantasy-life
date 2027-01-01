/**
 * @jest-environment node
 */
const { artistMatches, nearestChartArtist, findMisspelledArtists } = require("../../api/_lib/artistNames");
const { extractUnmatched } = require("../../api/_lib/cronRuns").__testing;

const CREDITS = ["Kendrick Lamar & SZA", "The Weeknd, Travis Scott & Florence + The Machine", "Tyler, The Creator", "Beyonce", "BLACKPINK", "PinkPantheress"];

test("accents, case and punctuation don't matter", () => {
  [["Beyonc\u00e9", "Beyonce"], ["ROSAL\u00cdA", "ROSALIA & Yahritza y Su Esencia"], ["JAY\u2010Z", "Jay-Z"], ["Asap Rocky", "A$AP Rocky"], ["Pink", "P!nk"],
    ["Tyler The Creator", "Clipse Featuring Tyler, The Creator"], ["The Weeknd", "The Weeknd & Future"], ["Sza", "Kendrick Lamar & SZA"]]
    .forEach(([pick, credit]) => expect([pick, artistMatches(pick, credit)]).toEqual([pick, true]));
});

test("only whole names match", () => {
  [["Pink", "BLACKPINK"], ["Pink", "PinkPantheress"], ["Ye", "Yeat"], ["Ye", "Ty Myers"], ["", "Drake"]]
    .forEach(([pick, credit]) => expect([pick, credit, artistMatches(pick, credit)]).toEqual([pick, credit, false]));
});

test("suggests the charting artist a typo is closest to", () => {
  expect(nearestChartArtist("Kendrik Lamar", CREDITS)).toBe("Kendrick Lamar");
  expect(nearestChartArtist("The Weekend", CREDITS)).toBe("The Weeknd");
  expect(nearestChartArtist("Coldplay", CREDITS)).toBeNull();
  expect(nearestChartArtist("SZB", CREDITS)).toBeNull(); // too short to judge
});

describe("findMisspelledArtists", () => {
  const answers = {
    Coldplay: [{ name: "Coldplay" }],
    "J-Lo": [{ name: "Jennifer Lopez", aliases: [{ name: "J\u2010Lo" }] }],
    Zzqx: [],
  };
  const check = (names) => findMisspelledArtists(names.map((pick, i) => ({ member: "m" + i, pick })), CREDITS, { waitMs: 0 });
  beforeEach(() => jest.spyOn(console, "warn").mockImplementation(() => {}));
  afterEach(() => jest.restoreAllMocks());

  test("a real artist who didn't chart isn't reported; an alias or unknown name is", async () => {
    global.fetch = jest.fn(async (url) => {
      const pick = Object.keys(answers).find((k) => decodeURIComponent(url).includes('"' + k + '"'));
      return { ok: true, status: 200, json: async () => ({ artists: answers[pick] }) };
    });
    const unmatched = await check(["Coldplay", "J-Lo", "Zzqx", "The Weekend"]);
    expect(unmatched).toEqual([
      { member: "m1", pick: "J-Lo", suggestion: "Jennifer Lopez" },
      { member: "m2", pick: "Zzqx" },
      { member: "m3", pick: "The Weekend", suggestion: "The Weeknd" },
    ]);
    expect(extractUnmatched("update-billboard", { results: { Musician: { unmatched } } })[0])
      .toEqual({ category: "Musician", member_id: "m1", pick: "J-Lo", suggestion: "Jennifer Lopez" });
  });

  test("when MusicBrainz is busy it retries, and never guesses", async () => {
    global.fetch = jest.fn(async () => ({ ok: false, status: 503, json: async () => ({}) }));
    expect(await check(["Zzqx"])).toEqual([]);
    expect(global.fetch).toHaveBeenCalledTimes(3);
  });
});
