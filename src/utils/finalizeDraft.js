import { insertPickRowsWithFallback } from "./draftPicks";
import { newSeasonWindow } from "./seasonDates";

function pickKey(row) {
  return [row.member_id, row.category, row.pick].join("|");
}

// True when the database already holds exactly these picks.
export function samePicks(existing, rows) {
  if (existing.length !== rows.length) return false;
  const have = new Set(existing.map(pickKey));
  return rows.every((r) => have.has(pickKey(r)));
}

// Writes a finished draft. The current season stays active until everything
// else is saved, then one statement archives it and activates the new one,
// so a failure anywhere leaves the current season running and Finalize can
// simply be pressed again. That includes a save that worked but whose reply
// never arrived: the same picks already being there is not an error.
// Returns { locks }; throws with a message to show.
export async function saveFinalizedDraft(supabase, { year, memberRows, draftBoard, pickRows, draftedAt = new Date() }) {
  const { data: existingPicks, error: checkErr } = await supabase
    .from("picks").select("member_id, category, pick").eq("season_year", year);
  if (checkErr) throw new Error("Couldn't check for existing picks: " + checkErr.message);
  const alreadySaved = existingPicks.length > 0 && samePicks(existingPicks, pickRows);
  if (existingPicks.length > 0 && !alreadySaved) {
    throw new Error(
      `Season ${year} already has ${existingPicks.length} picks in the database. ` +
      `If you need to re-draft, delete the existing picks in Supabase first, ` +
      `or change the season year to ${year + 1}.`
    );
  }

  const { data: seasons, error: seasonsErr } = await supabase
    .from("seasons").select("year, status, locks, fy_start, fy_end");
  if (seasonsErr) throw new Error("Couldn't read the current seasons: " + seasonsErr.message);
  const existing = seasons.find((s) => s.year === year);

  // Members new this year have to exist before their picks can.
  const { error: memberErr } = await supabase.from("members").upsert(memberRows, { onConflict: "id" });
  if (memberErr) throw new Error("Failed to save members: " + memberErr.message);

  // Dates and locks already on the row are kept. See seasonDates.js.
  const window = newSeasonWindow(year, draftedAt, existing);
  const locks = existing?.locks || {};
  const { error: seasonErr } = await supabase.from("seasons").upsert({
    year,
    name: "Fantasy Life " + year,
    draft_date: draftedAt.toISOString(),
    fy_start: window.fy_start,
    fy_end: window.fy_end,
    draft_board: draftBoard,
    locks,
    // Not "archived", which would list it in the season picker early.
    ...(existing ? {} : { status: "pending" }),
  }, { onConflict: "year" });
  if (seasonErr) throw new Error("Failed to create season: " + seasonErr.message);

  if (!alreadySaved) {
    const { error: pickErr } = await insertPickRowsWithFallback((rows) => supabase.from("picks").insert(rows), pickRows);
    if (pickErr) throw new Error("Failed to insert picks: " + pickErr.message);
  }

  // One request, so there are never two active seasons, or none.
  const flip = seasons.filter((s) => s.status === "active" && s.year !== year)
    .map((s) => ({ year: s.year, status: "archived" }));
  flip.push({ year, status: "active" });
  const { error: flipErr } = await supabase.from("seasons").upsert(flip, { onConflict: "year" });
  if (flipErr) throw new Error("Failed to switch seasons: " + flipErr.message);
  return { locks };
}
