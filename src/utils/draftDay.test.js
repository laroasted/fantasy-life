import { buildDraftCsv, picksFromHistory } from "./draftExport";
import { cleanDraft, saveDraftBackup, readDraftBackups, parseDraftBackup } from "./draftBackup";
import { picksUntilTurn } from "./draftTurn";
import { parseCount, orderByGuess, tiedIds, moveInOrder, guessErrorText } from "./draftGuess";
import { generateSnakeOrder } from "./helpers";

const members = [{ id: "a", name: "Ann" }, { id: "b", name: "Bo, Jr" }];
const snake = generateSnakeOrder(members, 2);
const hist = (n) => [["a", "nfl", "Bears"], ["b", "nfl", "Packers"], ["b", "actor", 'Dwayne "The Rock"'], ["a", "actor", "Léa"]]
  .slice(0, n).map(([memberId, categoryId, selection], pick) => ({ pick, memberId, categoryId, selection }));
const draft = (n, extra) => ({ id: 1, season_name: "2027", created_at: "t1", updated_at: "x", draft_order: members, snake_order: snake, pick_history: hist(n), current_pick: n, timer_duration: 120, ...extra });

describe("draft export", () => {
  const csv = buildDraftCsv({ seasonName: "2027", members, picks: picksFromHistory(hist(4), snake) });
  const lines = csv.slice(1).split("\r\n");
  it("lists every pick in order with its round and place in the round", () => {
    expect(lines).toContain("1,1,1,Ann,NFL,Bears");
    expect(lines).toContain('2,1,2,"Bo, Jr",NFL,Packers');
    expect(lines).toContain('3,2,1,"Bo, Jr",Actor,"Dwayne ""The Rock"""');
    expect(lines).toContain("4,2,2,Ann,Actor,Léa");
  });
  it("has the draft order and the teams", () => {
    expect(lines).toContain("1,Ann");
    expect(lines.find((l) => l.startsWith("Ann,"))).toContain("Bears");
  });
});

describe("draft backup", () => {
  beforeEach(() => localStorage.clear());
  it("rebuilds the row from the picks made, without server-set fields", () => {
    const d = cleanDraft(draft(3, { current_pick: 99, picks: {} }));
    expect(d).toMatchObject({ current_pick: 3, status: "drafting", picks: { "a-nfl": "Bears", "b-nfl": "Packers" } });
    expect(d).not.toHaveProperty("updated_at");
    expect(cleanDraft(draft(4)).status).toBe("complete");
  });
  it("refuses a draft that doesn't add up", () => {
    expect(cleanDraft(draft(2, { pick_history: [hist(2)[1]] }))).toBeNull();
    expect(cleanDraft(draft(2, { pick_history: [...hist(1), { ...hist(1)[0], memberId: "b", selection: "" }] }))).toBeNull();
    expect(cleanDraft(null)).toBeNull();
    expect(parseDraftBackup("nonsense")).toBeNull();
  });
  it("keeps the latest copy of each draft, and a new draft doesn't replace the last one", () => {
    saveDraftBackup(draft(1), 1000);
    saveDraftBackup(draft(3), 2000);
    saveDraftBackup(draft(0, { created_at: "t2" }), 3000);
    expect(readDraftBackups(3000).map((b) => b.draft.current_pick)).toEqual([3]);
    saveDraftBackup(draft(1, { created_at: "t2" }), 4000);
    expect(readDraftBackups(4000).map((b) => b.draft.current_pick)).toEqual([1, 3]);
    expect(readDraftBackups(4000 + 8 * 86400000)).toEqual([]);
  });
  it("survives a round trip through a file", () => {
    const d = cleanDraft(draft(3));
    expect(parseDraftBackup(JSON.stringify(d))).toEqual(d);
  });
});

it("counts picks until a member is up", () => {
  expect(picksUntilTurn(draft(0), "a")).toBe(0);
  expect(picksUntilTurn(draft(1), "a")).toBe(2);
  expect(picksUntilTurn(draft(3), "b")).toBeNull();
  expect(picksUntilTurn(draft(3), null)).toBeNull();
});

describe("draft-order guesses", () => {
  const three = [...members, { id: "c", name: "Cy" }, { id: "d", name: "Di" }];
  it("reads a typed number", () => {
    expect(parseCount("1,200,000")).toBe(1200000);
    expect(parseCount("0")).toBe(0);
    ["", "abc", "-5", "1.5", null].forEach((t) => expect(parseCount(t)).toBeNull());
  });
  it("puts the closest guess first and no guess last, even when the answer is near zero", () => {
    const order = orderByGuess(three, { a: 500, b: 90, d: 0 }, 10);
    expect(order.map((m) => m.id)).toEqual(["d", "b", "a", "c"]);
    expect(order[1].diff).toBe(80);
    expect(order[3].guess).toBeNull();
  });
  it("flags ties", () => {
    expect([...tiedIds(orderByGuess(three, { a: 90, b: 110, c: 5, d: 1 }, 100))].sort()).toEqual(["a", "b"]);
  });
  it("moves one place for a handicap, and never off the end", () => {
    expect(moveInOrder(["x", "y", "z"], 2, -1)).toEqual(["x", "z", "y"]);
    expect(moveInOrder(["x", "y"], 0, -1)).toEqual(["x", "y"]);
  });
  it("explains errors", () => {
    expect(guessErrorText(null)).toBe("");
    expect(guessErrorText({ code: "", message: "Failed to fetch" })).toMatch(/connection/);
    expect(guessErrorText({ code: "P0001", message: "guessing_closed" })).toMatch(/closed/);
  });
});
