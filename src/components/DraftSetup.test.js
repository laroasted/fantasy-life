import { act } from "react";
import { createRoot } from "react-dom/client";
import DraftSetup from "./DraftSetup";
import { fetchDraftGuessing } from "../utils/storage";

jest.mock("../utils/storage", () => ({ fetchDraftGuessing: jest.fn(), openDraftGuessing: jest.fn(), updateDraftGuessing: jest.fn(), submitDraftGuess: jest.fn() }));
jest.mock("../utils/push", () => ({ fetchDraftReadiness: async () => ({ members: {} }) }));
jest.mock("../utils/analytics", () => ({ track: jest.fn(), EVENTS: {} }));
global.IS_REACT_ACT_ENVIRONMENT = true;

// Opening a round clears the last one's guesses, so the form must never show
// while it's unknown whether a round is running.
async function show(reply) {
  let answer;
  fetchDraftGuessing.mockReturnValue(new Promise((r) => { answer = r; }));
  const el = document.createElement("div");
  const root = createRoot(el);
  const members = [{ id: "a", name: "Ann" }, { id: "b", name: "Bo" }];
  await act(async () => root.render(<DraftSetup isCommissioner signedIn memberId="a" seasonName="2027" currentSeasonYear={2026} startingMembers={members} />));
  const before = el.textContent;
  await act(async () => answer(reply));
  const after = el.textContent;
  await act(async () => root.unmount());
  return { before, after };
}

it("offers to open guessing only once it's known there's no round", async () => {
  const { before, after } = await show({ data: null, error: null });
  expect(before).not.toMatch(/Open guessing/);
  expect(after).toMatch(/Open guessing/);
});

it("shows the running round, or an error, instead of the form", async () => {
  const round = { season_name: "2027", phrase: "word", status: "open", submitted: ["b"], my_guess: null, data: {} };
  const running = await show({ data: round, error: null });
  expect(running.before).not.toMatch(/Open guessing/);
  expect(running.after).toMatch(/1 of 2 in/);
  expect(running.after).not.toMatch(/Open guessing/);
  expect((await show({ data: null, error: { code: "", message: "Failed to fetch" } })).after).not.toMatch(/Open guessing/);
});
