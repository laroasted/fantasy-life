-- Phase 27: load a whole season in one round trip.
--
-- fetchSeasonFromSupabase() (src/utils/storage.js) used to make ~10
-- PostgREST requests in 3 sequential round trips: seasons + members, then
-- picks, then the seven detail tables. It runs on every page load and on
-- every realtime-triggered reload on every open device. This function
-- returns the same raw rows as one JSON object, which the browser shapes
-- with the same shapeSeasonPayload() the old path uses
-- (src/utils/seasonPayload.js), so the result is identical.
--
--   get_season_payload(p_year int default null)
--     p_year null -> the season with status = 'active'
--     returns null if no season matches
--     raises if more than one active season exists (the old path's
--     .single() failed in that case too; the browser then falls back to
--     the multi-query path, which returns null)
--
-- Returned keys: season, members, picks, sport_rounds, film_entries,
-- music_songs, music_grammys, event_majors, country_olympics, stock_prices.
-- Each is the table's full rows (to_jsonb(row)), same columns as the old
-- select('*') queries. Ordering matches the old queries:
--   members by id, sport_rounds by round_order, film_entries and
--   music_songs by id (Settings' row locks are keyed by position, see
--   api/_lib/rowLocks.js), event_majors by event_order.
--
-- SECURITY INVOKER: every read below runs as the caller (anon or
-- authenticated) under the tables' own RLS policies, exactly like the
-- PostgREST queries it replaces. It exposes nothing a caller couldn't
-- already read with select('*') on these tables (public read policies in
-- phase1_commissioner_auth.sql; phase11_tighten_write_policies.sql only
-- touched write policies). If RLS ever hides rows from a caller, this
-- function hides them too.
--
-- Safe to run more than once. Nothing in the app requires it: until it is
-- applied, the browser gets "function not found" and uses the old
-- multi-query path.

create or replace function public.get_season_payload(p_year int default null)
returns jsonb
language plpgsql
stable
security invoker
set search_path = public
as $func$
declare
  v_seasons jsonb;
  v_season jsonb;
  v_year int;
begin
  select jsonb_agg(to_jsonb(s))
    into v_seasons
    from public.seasons s
   where (p_year is not null and s.year = p_year)
      or (p_year is null and s.status = 'active');

  if v_seasons is null then
    return null;
  end if;
  if jsonb_array_length(v_seasons) > 1 then
    raise exception 'get_season_payload: % seasons matched', jsonb_array_length(v_seasons)
      using errcode = '21000';
  end if;

  v_season := v_seasons -> 0;
  v_year := (v_season ->> 'year')::int;

  return jsonb_build_object(
    'season', v_season,
    'members', coalesce((
      select jsonb_agg(to_jsonb(m) order by m.id)
        from public.members m
    ), '[]'::jsonb),
    'picks', coalesce((
      select jsonb_agg(to_jsonb(p))
        from public.picks p
       where p.season_year = v_year
    ), '[]'::jsonb),
    'sport_rounds', coalesce((
      select jsonb_agg(to_jsonb(r) order by r.round_order)
        from public.sport_rounds r
       where r.pick_id in (select p.id from public.picks p where p.season_year = v_year)
    ), '[]'::jsonb),
    'film_entries', coalesce((
      select jsonb_agg(to_jsonb(f) order by f.id)
        from public.film_entries f
       where f.pick_id in (select p.id from public.picks p where p.season_year = v_year)
    ), '[]'::jsonb),
    'music_songs', coalesce((
      select jsonb_agg(to_jsonb(ms) order by ms.id)
        from public.music_songs ms
       where ms.pick_id in (select p.id from public.picks p where p.season_year = v_year)
    ), '[]'::jsonb),
    'music_grammys', coalesce((
      select jsonb_agg(to_jsonb(g))
        from public.music_grammys g
       where g.pick_id in (select p.id from public.picks p where p.season_year = v_year)
    ), '[]'::jsonb),
    'event_majors', coalesce((
      select jsonb_agg(to_jsonb(e) order by e.event_order)
        from public.event_majors e
       where e.pick_id in (select p.id from public.picks p where p.season_year = v_year)
    ), '[]'::jsonb),
    'country_olympics', coalesce((
      select jsonb_agg(to_jsonb(o))
        from public.country_olympics o
       where o.pick_id in (select p.id from public.picks p where p.season_year = v_year)
    ), '[]'::jsonb),
    'stock_prices', coalesce((
      select jsonb_agg(to_jsonb(sp))
        from public.stock_prices sp
       where sp.pick_id in (select p.id from public.picks p where p.season_year = v_year)
    ), '[]'::jsonb)
  );
end;
$func$;

revoke all on function public.get_season_payload(int) from public;
grant execute on function public.get_season_payload(int) to anon, authenticated;

-- Make PostgREST see the new function right away.
notify pgrst, 'reload schema';
