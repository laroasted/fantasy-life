import {
  externalRefFromCandidate,
  externalRefForPick,
  buildPickRows,
  isMissingExternalColumnError,
  isMissingRpcSignatureError,
  stripExternalColumns,
  callSubmitDraftPick,
  insertPickRowsWithFallback,
  _resetRpcSupportForTests,
} from "./draftPicks";

beforeEach(() => {
  _resetRpcSupportForTests();
  jest.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => console.warn.mockRestore());

describe("externalRefFromCandidate", () => {
  it("maps a lookup candidate to an external ref", () => {
    expect(externalRefFromCandidate({ id: 31, source: "tmdb_person", label: "Tom Hanks" }))
      .toEqual({ externalId: "31", externalSource: "tmdb_person" });
  });
  it("returns null for missing id, unknown source, or oversized id", () => {
    expect(externalRefFromCandidate(null)).toBeNull();
    expect(externalRefFromCandidate({ id: "", source: "ticker" })).toBeNull();
    expect(externalRefFromCandidate({ id: "AAPL", source: "yahoo" })).toBeNull();
    expect(externalRefFromCandidate({ id: "AAPL" })).toBeNull();
    expect(externalRefFromCandidate({ id: "x".repeat(65), source: "ticker" })).toBeNull();
  });
});

describe("externalRefForPick", () => {
  const history = [
    { memberId: "adam", categoryId: "Actor", selection: "Tom Hanks", externalId: "31", externalSource: "tmdb_person" },
    { memberId: "bob", categoryId: "Actor", selection: "Brad Pitt" },
  ];
  it("finds the ref for the matching member/category/selection", () => {
    expect(externalRefForPick(history, "adam", "Actor", "Tom Hanks"))
      .toEqual({ externalId: "31", externalSource: "tmdb_person" });
  });
  it("is null when the pick had no id, or the selection no longer matches", () => {
    expect(externalRefForPick(history, "bob", "Actor", "Brad Pitt")).toBeNull();
    expect(externalRefForPick(history, "adam", "Actor", "Someone Else")).toBeNull();
    expect(externalRefForPick(history, "adam", "NFL", "Tom Hanks")).toBeNull();
    expect(externalRefForPick(undefined, "adam", "Actor", "Tom Hanks")).toBeNull();
  });
});

describe("buildPickRows", () => {
  const args = {
    yearNum: 2027,
    draftOrder: [{ id: "adam" }, { id: "bob" }],
    picks: { "adam-Actor": "Tom Hanks", "bob-Actor": "Brad Pitt", "adam-Stock": "AAPL" },
    pickHistory: [
      { memberId: "adam", categoryId: "Actor", selection: "Tom Hanks", externalId: "31", externalSource: "tmdb_person" },
      { memberId: "bob", categoryId: "Actor", selection: "Brad Pitt", externalId: null, externalSource: null },
      { memberId: "adam", categoryId: "Stock", selection: "AAPL", externalId: "AAPL", externalSource: "ticker" },
    ],
    categoryOrder: ["actor", "stock"],
    categoryKeyToId: { actor: "Actor", stock: "Stock" },
  };

  it("builds one row per member per category with external ids where known", () => {
    expect(buildPickRows(args)).toEqual([
      { season_year: 2027, member_id: "adam", category: "actor", pick: "Tom Hanks", base: 0, bonus: 0, external_id: "31", external_source: "tmdb_person" },
      { season_year: 2027, member_id: "bob", category: "actor", pick: "Brad Pitt", base: 0, bonus: 0, external_id: null, external_source: null },
      { season_year: 2027, member_id: "adam", category: "stock", pick: "AAPL", base: 0, bonus: 0, external_id: "AAPL", external_source: "ticker" },
      { season_year: 2027, member_id: "bob", category: "stock", pick: "—", base: 0, bonus: 0, external_id: null, external_source: null },
    ]);
  });

  it("never includes the generated total column", () => {
    buildPickRows(args).forEach((r) => expect(r).not.toHaveProperty("total"));
  });
});

describe("error detection", () => {
  it("recognizes a missing external column (phase26 not applied)", () => {
    expect(isMissingExternalColumnError({ code: "PGRST204", message: "Could not find the 'external_id' column of 'picks' in the schema cache" })).toBe(true);
    expect(isMissingExternalColumnError({ code: "42703", message: 'column "external_source" of relation "picks" does not exist' })).toBe(true);
    expect(isMissingExternalColumnError({ code: "PGRST204", message: "Could not find the 'pick' column" })).toBe(false);
    expect(isMissingExternalColumnError({ code: "23505", message: "duplicate key" })).toBe(false);
    expect(isMissingExternalColumnError(null)).toBe(false);
  });
  it("recognizes a missing RPC signature", () => {
    expect(isMissingRpcSignatureError({ code: "PGRST202", message: "..." })).toBe(true);
    expect(isMissingRpcSignatureError({ message: "Could not find the function public.submit_draft_pick(p_category_id, ...) in the schema cache" })).toBe(true);
    expect(isMissingRpcSignatureError({ message: "stale_pick" })).toBe(false);
    expect(isMissingRpcSignatureError(null)).toBe(false);
  });
  it("strips only the external columns", () => {
    expect(stripExternalColumns([{ pick: "x", external_id: "1", external_source: "ticker" }])).toEqual([{ pick: "x" }]);
  });
});

describe("callSubmitDraftPick", () => {
  const pick = { expectedPick: 3, categoryId: "Actor", selection: "Tom Hanks", isCustom: false };
  const oldArgs = { p_expected_pick: 3, p_category_id: "Actor", p_selection: "Tom Hanks", p_is_custom: false };

  it("uses the old 4-arg call shape when there is no external ref", async () => {
    const rpc = jest.fn().mockResolvedValue({ data: { ok: 1 }, error: null });
    await callSubmitDraftPick(rpc, pick);
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith("submit_draft_pick", oldArgs);
  });

  it("sends the external params when there is a ref", async () => {
    const rpc = jest.fn().mockResolvedValue({ data: { ok: 1 }, error: null });
    const res = await callSubmitDraftPick(rpc, { ...pick, externalRef: { externalId: "31", externalSource: "tmdb_person" } });
    expect(res.data).toEqual({ ok: 1 });
    expect(rpc).toHaveBeenCalledWith("submit_draft_pick", { ...oldArgs, p_external_id: "31", p_external_source: "tmdb_person" });
  });

  it("falls back to the old call when phase26 isn't applied, and remembers it", async () => {
    const rpc = jest.fn()
      .mockResolvedValueOnce({ data: null, error: { code: "PGRST202", message: "Could not find the function" } })
      .mockResolvedValue({ data: { ok: 1 }, error: null });
    const ref = { externalId: "31", externalSource: "tmdb_person" };
    const res = await callSubmitDraftPick(rpc, { ...pick, externalRef: ref });
    expect(res.data).toEqual({ ok: 1 });
    expect(rpc).toHaveBeenNthCalledWith(2, "submit_draft_pick", oldArgs);

    await callSubmitDraftPick(rpc, { ...pick, externalRef: ref });
    expect(rpc).toHaveBeenCalledTimes(3);
    expect(rpc).toHaveBeenLastCalledWith("submit_draft_pick", oldArgs);
  });

  it("does not retry on a real pick error", async () => {
    const rpc = jest.fn().mockResolvedValue({ data: null, error: { message: "stale_pick" } });
    const res = await callSubmitDraftPick(rpc, { ...pick, externalRef: { externalId: "31", externalSource: "tmdb_person" } });
    expect(res.error.message).toBe("stale_pick");
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it("drops a malformed ref instead of sending it", async () => {
    const rpc = jest.fn().mockResolvedValue({ data: {}, error: null });
    await callSubmitDraftPick(rpc, { ...pick, externalRef: { externalId: "31", externalSource: "imdb" } });
    expect(rpc).toHaveBeenCalledWith("submit_draft_pick", oldArgs);
  });
});

describe("insertPickRowsWithFallback", () => {
  const rows = [{ pick: "Tom Hanks", external_id: "31", external_source: "tmdb_person" }];

  it("inserts once when the columns exist", async () => {
    const insert = jest.fn().mockResolvedValue({ error: null });
    expect(await insertPickRowsWithFallback(insert, rows)).toEqual({ error: null, droppedExternalIds: false });
    expect(insert).toHaveBeenCalledWith(rows);
  });

  it("retries without the columns when phase26 isn't applied", async () => {
    const insert = jest.fn()
      .mockResolvedValueOnce({ error: { code: "PGRST204", message: "Could not find the 'external_id' column of 'picks' in the schema cache" } })
      .mockResolvedValueOnce({ error: null });
    expect(await insertPickRowsWithFallback(insert, rows)).toEqual({ error: null, droppedExternalIds: true });
    expect(insert).toHaveBeenLastCalledWith([{ pick: "Tom Hanks" }]);
  });

  it("passes other errors through without retrying", async () => {
    const err = { code: "42501", message: "permission denied" };
    const insert = jest.fn().mockResolvedValue({ error: err });
    expect(await insertPickRowsWithFallback(insert, rows)).toEqual({ error: err, droppedExternalIds: false });
    expect(insert).toHaveBeenCalledTimes(1);
  });
});
