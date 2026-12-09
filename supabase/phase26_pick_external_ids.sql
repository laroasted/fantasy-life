-- Phase 26: store the real-world entity ID behind each pick (roadmap 6a).
--
-- api/draft-lookup.js already resolves a typed Custom pick to an exact
-- entity at draft time (ESPN team id, TMDB person id, MusicBrainz artist
-- id, ticker) and used to throw that id away, leaving every scoring cron
-- to re-resolve the free-text name on every run. This migration only
-- STORES the id; no cron reads it yet (that's roadmap 6b).
--
-- 1. picks.external_id / picks.external_source: nullable, written once at
--    draft finalize (DraftTool.jsx handleFinalize). Null means "no id
--    known, match by name as before" — curated dropdown picks and raw
--    typed Custom picks stay null.
-- 2. submit_draft_pick gains two optional trailing params and records
--    them in that pick's pick_history entry (externalId/externalSource),
--    which is where handleFinalize reads them back from. `picks` (the
--    key -> selection map) is unchanged, so selection_already_taken and
--    every existing reader keep working.
--
-- The old 4-arg function is DROPPED, not left beside the new one: with
-- both present, PostgREST can't choose between them for a 4-named-arg
-- call (both match, thanks to the defaults) and every pick would fail
-- with an ambiguity error. The 6-arg version still accepts the old
-- 4-arg call shape, so a browser running pre-phase26 code keeps working.
--
-- Trust note for 6b: an on-the-clock member can pass any id/source pair
-- for their own pick (the same way they can already type any name).
-- The source whitelist + length cap below limit the shape, not the
-- truth. A cron that uses external_id should still sanity-check the
-- entity it resolves (e.g. the name roughly matches `pick`).
--
-- Safe to run more than once. Wrapped in one transaction so there is no
-- window where the old function is dropped and the new one not yet live.

begin;

alter table public.picks
  add column if not exists external_id text,
  add column if not exists external_source text;

drop function if exists public.submit_draft_pick(int, text, text, boolean);

create or replace function public.submit_draft_pick(
  p_expected_pick int,
  p_category_id text,
  p_selection text,
  p_is_custom boolean default false,
  p_external_id text default null,
  p_external_source text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
set statement_timeout = '3s'
as $func$
declare
  v_session record;
  v_result jsonb;
  v_is_commissioner boolean := public.is_commissioner();
  v_caller_member_id text;
  v_caller_claim_method text;
  v_on_clock_member_id text;
  v_new_current_pick int;
  v_new_status text;
  v_external_id text;
  v_external_source text;
begin
  -- External ID (phase26): kept only when BOTH halves are present, the
  -- source is one this app actually produces (api/draft-lookup.js), and
  -- the id is a sane length. Anything else is silently dropped to null
  -- rather than rejecting the pick: the id is an optional scoring hint,
  -- never a reason to fail someone's turn.
  if p_external_id is not null
     and p_external_source in ('espn_team', 'tmdb_person', 'musicbrainz_artist', 'ticker')
     and length(btrim(p_external_id)) between 1 and 64 then
    v_external_id := btrim(p_external_id);
    v_external_source := p_external_source;
  end if;

  select * into v_session from public.draft_sessions where id = 1 for update;
  if v_session is null then
    raise exception 'no_live_draft';
  end if;
  if v_session.status = 'complete' then
    raise exception 'draft_already_complete';
  end if;
  if v_session.current_pick != p_expected_pick then
    raise exception 'stale_pick';
  end if;

  v_on_clock_member_id := v_session.snake_order -> p_expected_pick ->> 'memberId';
  if v_on_clock_member_id is null then
    raise exception 'draft_already_complete';
  end if;

  if not v_is_commissioner then
    select member_id, claim_method into v_caller_member_id, v_caller_claim_method
    from public.profiles where id = auth.uid();

    if v_caller_member_id is distinct from v_on_clock_member_id then
      raise exception 'not_your_turn';
    end if;
    if v_caller_claim_method is distinct from 'auto' then
      raise exception 'claim_not_verified';
    end if;
  end if;

  -- Scoped to picks keyed for THIS category only ("-" || p_category_id
  -- as the key's suffix — same memberId-categoryId format every key in
  -- `picks` already uses, built the same way a few lines below). Without
  -- the scope, this matched `value = p_selection` against EVERY key in
  -- `picks`, across every category and member — so the moment anyone
  -- picked e.g. "Alabama" for NCAAF, NCAAB's own, entirely independent
  -- "Alabama" slot was rejected as selection_already_taken for the rest
  -- of the draft, a real false positive (NCAAF/NCAAB share ~30 school
  -- names; NCAAB/MLS both have "Cincinnati"). right() rather than LIKE
  -- so a category id is matched literally, never as a wildcard pattern.
  -- DraftTool.jsx's own advisory list filter had the identical bug and
  -- is fixed the same way there.
  if not p_is_custom and exists (
    select 1 from jsonb_each_text(v_session.picks)
    where value = p_selection
      and right(key, length(p_category_id) + 1) = '-' || p_category_id
  ) then
    raise exception 'selection_already_taken';
  end if;

  -- Codex-caught, real: without this, a client that (bug or otherwise)
  -- calls this RPC with a category this exact member already has on
  -- their board silently OVERWRITES that earlier pick in `picks` (the
  -- `||` merge below just replaces the existing key) while still
  -- appending a new pick_history entry and advancing current_pick — the
  -- member ends up missing one category and double-counted in another,
  -- with pick_history showing more entries than the member actually has
  -- distinct categories for. availCats (DraftTool.jsx) already filters
  -- this out of the UI, but that's advisory only, the same way the
  -- now-server-revalidated selection_already_taken check used to be.
  if v_session.picks ? (v_on_clock_member_id || '-' || p_category_id) then
    raise exception 'category_already_picked';
  end if;

  v_new_current_pick := v_session.current_pick + 1;
  v_new_status := case
    when v_new_current_pick >= jsonb_array_length(v_session.snake_order) then 'complete'
    else 'drafting'
  end;

  update public.draft_sessions set
    picks = v_session.picks || jsonb_build_object(v_on_clock_member_id || '-' || p_category_id, p_selection),
    pick_history = v_session.pick_history || jsonb_build_array(jsonb_build_object(
      'pick', p_expected_pick,
      'memberId', v_on_clock_member_id,
      'categoryId', p_category_id,
      'selection', p_selection,
      'isCustom', p_is_custom,
      'externalId', v_external_id,
      'externalSource', v_external_source,
      'madeAt', now(),
      'byCommissioner', v_is_commissioner
    )),
    current_pick = v_new_current_pick,
    status = v_new_status,
    -- Keeps the clock running for the next person instead of stopping —
    -- same reasoning as the existing client-side patches (DraftTool.jsx).
    -- timer_started_at left null, not a client-style guess: the phase16
    -- trigger stamps it with the server's own now() once this write
    -- actually commits.
    timer_active = true, timer_started_at = null, timer_remaining = v_session.timer_duration
  where id = 1
  -- Into v_result (jsonb), NOT v_session (record) — a Codex-caught bug
  -- in an earlier version of this function did exactly that, and
  -- `returning <single jsonb expression> into a record variable` makes
  -- plpgsql treat the result set as one column named "to_jsonb" and
  -- wrap it INTO that record's one field, rather than spreading the
  -- row's own columns across the record. A subsequent `to_jsonb(v_session)`
  -- then double-wraps it as {"to_jsonb": {...the real row...}} instead of
  -- the flat row DraftTool.jsx expects — it would have broken on the
  -- very first live pick (effective.snakeOrder.length throwing again,
  -- the same crash phase15 fixed for a different reason). Assigning
  -- straight into a plain jsonb variable avoids the ambiguity entirely.
  returning to_jsonb(draft_sessions.*) into v_result;

  return v_result;
end;
$func$;

revoke all on function public.submit_draft_pick(int, text, text, boolean, text, text) from public;
grant execute on function public.submit_draft_pick(int, text, text, boolean, text, text) to authenticated;

-- PostgREST caches function signatures; reload so the new one is callable
-- right away instead of after the next automatic schema-cache refresh.
commit;

notify pgrst, 'reload schema';
