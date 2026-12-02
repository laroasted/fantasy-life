import { diffSeasonEdits, persistSeasonEdits } from "./seasonEdits";

const clone = (o) => JSON.parse(JSON.stringify(o));
const DASH = "—";

const prev = {
  year: 2026,
  members: [{ id: "auzy", name: "Auzy" }, { id: "scott", name: "Scott" }],
  categories: {
    F1: [{ owner: "Auzy", pick: "Max Verstappen", base: 11, bonus: 1, total: 12 }],
    Actor: [{ owner: "Scott", pick: "X", base: 5, bonus: 0, total: 5 }],
  },
  detailedData: {
    F1: [{
      owner: "Auzy", pick: "Max Verstappen", base: 11, bonus: 1, bonusNote: "ATX P3 (+1)",
      majors: [
        { event: "Australian GP", result: "Outside P3", opponent: DASH, score: DASH, pts: 0, note: "" },
        { event: "US GP", result: "3rd", opponent: DASH, score: DASH, pts: 1, note: "" },
      ],
    }],
    Actor: [{ owner: "Scott", pick: "X", films: [{ title: "A", date: "", bo: 100, rt: 50, score: 50 }] }],
  },
};

// Rows as the database stores them (nulls where the UI shows "—").
const dbMajors = [
  { id: 1, pick_id: 7, event_name: "Australian GP", result: "Outside P3", opponent: null, score: null, pts: 0, note: null, event_order: 1 },
  { id: 2, pick_id: 7, event_name: "US GP", result: "3rd", opponent: null, score: null, pts: 1, note: "", event_order: 2 },
];

// Minimal chainable stand-in for the supabase-js query builder.
function mockClient(detailRows, calls, currentBonus = 1) {
  return {
    from(table) {
      const q = {
        filters: [], patch: null,
        select() { return q; }, order() { return q; },
        eq(k, v) { q.filters.push([k, v]); return q; },
        update(v) { q.patch = v; return q; },
        then(resolve) {
          if (table === "picks" && !q.patch) {
            return resolve({ data: [{ id: 7, category: "F1", member_id: "auzy" }, { id: 8, category: "Actor", member_id: "scott" }] });
          }
          if (table === "picks") {
            calls.push(["picks.update", q.patch, q.filters]);
            const ok = q.filters.every(([k, v]) => k !== "bonus" || v === currentBonus);
            return resolve({ data: ok ? [{ id: 7 }] : [] });
          }
          return resolve({ data: detailRows });
        },
      };
      return q;
    },
    async rpc(name, args) { calls.push([name, args]); return { error: null }; },
  };
}

function vegasEdit() {
  const next = clone(prev);
  next.categories.F1[0].bonus = 4;
  next.detailedData.F1[0].bonusNote = "ATX P3 (+1) | LV P1 (+3)";
  next.detailedData.F1[0].majors.push({ event: "Las Vegas GP", result: "Winner", opponent: DASH, score: "P1", pts: 3, note: "" });
  return next;
}

test("a recomputed derived field alone is not an edit", () => {
  const next = clone(prev);
  next.detailedData.Actor[0].films[0].score = 49.99;
  const d = diffSeasonEdits(prev, next);
  expect(d.pickUpdates).toHaveLength(0);
  expect(d.detailReplacements).toHaveLength(0);
});

test("score, note and row edits are diffed", () => {
  const d = diffSeasonEdits(prev, vegasEdit());
  expect(d.pickUpdates).toHaveLength(1);
  expect(d.pickUpdates[0].changes).toEqual({ bonus: 4, bonus_note: "ATX P3 (+1) | LV P1 (+3)" });
  expect(d.detailReplacements.map((r) => r.table)).toEqual(["event_majors"]);
});

test("persists picks columns and replaces the pick's rows", async () => {
  const next = vegasEdit();
  const calls = [];
  const r = await persistSeasonEdits(mockClient(dbMajors, calls), next, diffSeasonEdits(prev, next));
  expect(r.failures).toEqual([]);
  expect(r.written).toBe(2);
  const [, update, filters] = calls.find((c) => c[0] === "picks.update");
  expect(update.bonus).toBe(4);
  expect(filters).toContainEqual(["bonus", 1]); // conditioned on what the commissioner saw
  const [, args] = calls.find((c) => c[0] === "replace_pick_detail_rows");
  expect(args.p_table).toBe("event_majors");
  expect(args.p_pick_id).toBe("7");
  expect(args.p_rows).toHaveLength(3);
  expect(args.p_rows[2]).toEqual({ event_name: "Las Vegas GP", result: "Winner", opponent: null, score: "P1", pts: 3, note: null, event_order: 3 });
});

test("refuses to overwrite rows a cron changed after the page loaded", async () => {
  const next = vegasEdit();
  const calls = [];
  const cronAddedRow = { id: 3, pick_id: 7, event_name: "Las Vegas GP", result: "Winner", score: "P1", pts: 3, event_order: 3 };
  const r = await persistSeasonEdits(mockClient([...dbMajors, cronAddedRow], calls), next, diffSeasonEdits(prev, next));
  expect(calls.filter((c) => c[0] === "replace_pick_detail_rows")).toHaveLength(0);
  expect(r.failures.join(" ")).toMatch(/changed on the server/);
});

test("reports a stale score instead of overwriting it", async () => {
  const next = vegasEdit();
  const calls = [];
  const r = await persistSeasonEdits(mockClient(dbMajors, calls, 2), next, diffSeasonEdits(prev, next));
  expect(r.failures.join(" ")).toMatch(/pick changed on the server/);
});

test("blank 'New Event' rows are never written; filled-in ones are", () => {
  const withBlank = clone(prev);
  withBlank.detailedData.F1[0].majors.push({ event: "New Event", result: DASH, opponent: DASH, score: DASH, pts: 0, note: "" });
  expect(diffSeasonEdits(prev, withBlank).detailReplacements).toHaveLength(0);
  const filled = clone(withBlank);
  filled.detailedData.F1[0].majors[2] = { event: "Las Vegas GP", result: "Winner", opponent: DASH, score: "P1", pts: 3, note: "" };
  const d = diffSeasonEdits(withBlank, filled);
  expect(d.detailReplacements).toHaveLength(1);
  // prevRows exclude the blank, so the server-side check compares against what's really stored
  expect(d.detailReplacements[0].prevRows).toHaveLength(2);
  expect(d.detailReplacements[0].nextRows).toHaveLength(3);
});

test("sends the rows it read so the RPC can re-check them atomically", async () => {
  const next = vegasEdit();
  const calls = [];
  await persistSeasonEdits(mockClient(dbMajors, calls), next, diffSeasonEdits(prev, next));
  const [, args] = calls.find((c) => c[0] === "replace_pick_detail_rows");
  expect(args.p_expected).toEqual([
    { event_name: "Australian GP", result: "Outside P3", opponent: null, score: null, pts: 0, note: null, event_order: 1 },
    { event_name: "US GP", result: "3rd", opponent: null, score: null, pts: 1, note: "", event_order: 2 },
  ]);
});

test("pick swaps are conditioned on the pick they replace", async () => {
  const next = clone(prev);
  next.categories.F1[0].pick = "Lando Norris";
  const calls = [];
  await persistSeasonEdits(mockClient(dbMajors, calls), next, diffSeasonEdits(prev, next));
  const [, update, filters] = calls.find((c) => c[0] === "picks.update");
  expect(update.pick).toBe("Lando Norris");
  expect(filters).toContainEqual(["pick", "Max Verstappen"]);
});

describe("Country and Stock single fields", () => {
  const base = {
    year: 2026,
    members: [{ id: "auzy", name: "Auzy" }, { id: "scott", name: "Scott" }],
    categories: {
      Country: [{ owner: "Auzy", pick: "USA", base: 6, bonus: 0, total: 6 }],
      Stock: [{ owner: "Scott", pick: "NVDA", base: 9, bonus: 0, total: 9 }],
    },
    detailedData: {
      Country: [{ owner: "Auzy", pick: "USA", gdp: 2.1, base: 6, bonus: 0, total: 6, bonusNote: "",
        olympics: { rank: null, gold: 0, silver: 0, bronze: 0, total: 0, pts: 0, note: "" } }],
      Stock: [{ owner: "Scott", pick: "NVDA", openPrice: 100.5, closePrice: 140, pctChange: 39.30348, base: 9, total: 9 }],
    },
  };

  test("GDP edit writes picks.metric", () => {
    const next = clone(base);
    next.detailedData.Country[0].gdp = 2.6;
    const d = diffSeasonEdits(base, next);
    expect(d.pickUpdates[0].changes).toEqual({ metric: 2.6 });
    expect(d.singleRowUpdates).toHaveLength(0);
  });

  test("Olympic edit writes only the changed columns, with what the commissioner saw", () => {
    const next = clone(base);
    Object.assign(next.detailedData.Country[0].olympics, { rank: 1, gold: 40, silver: 44, bronze: 42, total: 126, pts: 10, note: "#1 by total medals (126)" });
    next.categories.Country[0].bonus = 10;
    next.detailedData.Country[0].bonusNote = "#1 by total medals (126)";
    const d = diffSeasonEdits(base, next);
    expect(d.pickUpdates[0].changes).toEqual({ bonus: 10, bonus_note: "#1 by total medals (126)" });
    expect(d.singleRowUpdates).toEqual([{
      category: "Country", owner: "Auzy", table: "country_olympics",
      values: { medal_rank: 1, gold: 40, silver: 44, bronze: 42, total_medals: 126, pts: 10, note: "#1 by total medals (126)" },
      expected: { medal_rank: null, gold: 0, silver: 0, bronze: 0, total_medals: 0, pts: 0, note: "" },
    }]);
  });

  test("open-price edit writes open_price and the new % change metric, never pct_change", () => {
    const next = clone(base);
    next.detailedData.Stock[0].openPrice = 120;
    next.detailedData.Stock[0].pctChange = ((140 - 120) / 120) * 100;
    const d = diffSeasonEdits(base, next);
    expect(d.pickUpdates[0].changes).toEqual({ metric: 16.67 });
    expect(d.singleRowUpdates).toEqual([{ category: "Stock", owner: "Scott", table: "stock_prices", values: { open_price: 120 }, expected: { open_price: 100.5 } }]);
  });

  test("single-row updates go through update_pick_single_row", async () => {
    const next = clone(base);
    next.detailedData.Stock[0].closePrice = 150;
    next.detailedData.Stock[0].pctChange = ((150 - 100.5) / 100.5) * 100;
    const calls = [];
    const client = mockClient([], calls);
    client.from = ((orig) => (t) => {
      const q = orig(t);
      if (t === "picks") {
        const then = q.then;
        q.then = (resolve) => (q.patch ? then(resolve) : resolve({ data: [{ id: 3, category: "Stock", member_id: "scott" }] }));
      }
      return q;
    })(client.from);
    const r = await persistSeasonEdits(client, next, diffSeasonEdits(base, next));
    expect(r.failures).toEqual([]);
    const [, args] = calls.find((c) => c[0] === "update_pick_single_row");
    expect(args).toEqual({ p_table: "stock_prices", p_pick_id: "3", p_values: { close_price: 150 }, p_expected: { close_price: 140 } });
  });
});
