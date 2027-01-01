// The draft-order guessing round (supabase/phase31_draft_guesses.sql).

// "1,200,000" → 1200000; null for anything that isn't a whole number.
export function parseCount(text) {
  const digits = String(text == null ? "" : text).replace(/[,\s]/g, "");
  return /^\d{1,15}$/.test(digits) ? Number(digits) : null;
}

// Closest guess picks first. Nobody is guessed for: no guess goes last.
export function orderByGuess(members, guesses, actual) {
  const rows = members.map(({ id, name, full }) => {
    const guess = guesses[id] == null ? null : Number(guesses[id]);
    return { id, name, full, guess, diff: guess === null ? null : Math.abs(guess - actual) };
  });
  return rows.sort((a, b) => (a.diff === null ? 1 : 0) - (b.diff === null ? 1 : 0) || (a.diff || 0) - (b.diff || 0));
}

// Members whose place was decided by nothing but the roster order.
export function tiedIds(order) {
  return new Set(order.filter((m) => order.some((o) => o !== m && o.diff === m.diff)).map((m) => m.id));
}

export function moveInOrder(order, index, by) {
  const to = index + by;
  if (to < 0 || to >= order.length) return order;
  const next = [...order];
  [next[index], next[to]] = [next[to], next[index]];
  return next;
}

const MESSAGES = {
  guessing_closed: "Guessing just closed.",
  claim_not_verified: "This account's email isn't on the member list. Ask the commissioner to enter your guess.",
  not_a_member: "This account isn't linked to a league member yet.",
  no_guess_round: "Guessing hasn't opened yet.",
  not_commissioner: "Only the commissioner can do that.",
};

export function guessErrorText(error) {
  if (!error) return "";
  if (!error.code) return "No connection. Try again.";
  if (error.code === "PGRST202") return "The guessing round isn't set up in the database yet. Run supabase/phase31_draft_guesses.sql first.";
  return MESSAGES[error.message] || "Something went wrong. Try again.";
}
