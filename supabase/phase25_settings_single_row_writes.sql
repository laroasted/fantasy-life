-- Phase 25: let Settings save Country Olympic medals and Stock prices.
--
-- Settings → Scores & Bonus shows these as plain fields (GDP %, Olympic
-- gold/silver/bronze/rank, Stock open/close), and until now every edit to
-- them was dropped before it was even saved locally. GDP and % change live
-- in picks.metric, which the commissioner can already write (phase11
-- policy). Olympic medals live in country_olympics and prices in
-- stock_prices, which have no browser write policy on purpose (phase11).
-- Like phase24's replace_pick_detail_rows, this adds one narrow
-- security-definer function rather than reopening those tables:
--
--   update_pick_single_row(p_table, p_pick_id, p_values, p_expected)
--
-- It sets only the columns in p_values, for one pick's row in
-- country_olympics or stock_prices, creating the row if the pick has none
-- yet. p_expected holds the values the commissioner was looking at for
-- those same columns; if the row no longer has them (a cron changed one
-- since the page loaded) it refuses with SQLSTATE 40001 instead of
-- overwriting. Only the edited columns are checked, so the weekday Stock
-- cron moving close_price never blocks a correction to open_price.
--
-- Checks is_commissioner() itself, accepts only the two tables and their
-- listed columns (stock_prices.pct_change is deliberately not writable: it
-- follows open/close), and locks the parent picks row so a cron write for
-- the same pick waits for this transaction.

create or replace function public.update_pick_single_row(
  p_table text,
  p_pick_id text,
  p_values jsonb,
  p_expected jsonb default null
)
returns integer
language plpgsql
security definer
set search_path = public
as $func$
declare
  v_allowed text[];
  v_key text;
  v_row jsonb;
  v_cur jsonb;
  v_exp jsonb;
  v_mismatch boolean;
  v_cols text;
  v_count integer;
begin
  if not public.is_commissioner() then
    raise exception 'Commissioner access required' using errcode = '42501';
  end if;

  -- Constants only: column names are never taken from input unless they
  -- appear in this list.
  v_allowed := case p_table
    when 'country_olympics' then array['medal_rank','gold','silver','bronze','total_medals','pts','note']
    when 'stock_prices'     then array['open_price','close_price']
  end;
  if v_allowed is null then
    raise exception 'Unsupported table %', p_table;
  end if;

  if p_values is null or jsonb_typeof(p_values) <> 'object' or p_values = '{}'::jsonb then
    raise exception 'p_values must be a non-empty JSON object';
  end if;
  for v_key in select jsonb_object_keys(p_values) loop
    if not v_key = any(v_allowed) then
      raise exception 'Column % is not editable on %', v_key, p_table;
    end if;
  end loop;
  if p_expected is not null then
    for v_key in select jsonb_object_keys(p_expected) loop
      if not v_key = any(v_allowed) then
        raise exception 'Column % is not editable on %', v_key, p_table;
      end if;
    end loop;
  end if;

  perform 1 from public.picks where id::text = p_pick_id for update;
  if not found then
    raise exception 'Unknown pick %', p_pick_id;
  end if;

  execute format('select to_jsonb(t) from public.%I t where pick_id::text = $1 for update', p_table)
    into v_row using p_pick_id;

  -- Only an existing row can have been changed by someone else.
  if v_row is not null and p_expected is not null then
    for v_key in select jsonb_object_keys(p_expected) loop
      v_cur := coalesce(v_row -> v_key, 'null'::jsonb);
      v_exp := coalesce(p_expected -> v_key, 'null'::jsonb);
      if jsonb_typeof(v_cur) = 'number' and jsonb_typeof(v_exp) = 'number' then
        v_mismatch := (v_cur::text)::numeric <> (v_exp::text)::numeric;
      else
        -- The app shows a null text column as "" and a null count as 0.
        v_mismatch := coalesce(nullif(v_cur #>> '{}', ''), '0') is distinct from coalesce(nullif(v_exp #>> '{}', ''), '0');
      end if;
      if v_mismatch then
        raise exception 'This value changed on the server since this page loaded (% on %)', v_key, p_table using errcode = '40001';
      end if;
    end loop;
  end if;

  select string_agg(format('%I', k), ', ') into v_cols from jsonb_object_keys(p_values) k;

  if v_row is null then
    execute format(
      'insert into public.%I (pick_id, %s) select pk.id, %s from jsonb_populate_record(null::public.%I, $2) r cross join (select id from public.picks where id::text = $1) pk',
      p_table, v_cols,
      (select string_agg(format('r.%I', k), ', ') from jsonb_object_keys(p_values) k),
      p_table
    ) using p_pick_id, p_values;
  else
    execute format(
      'update public.%I t set %s from jsonb_populate_record(null::public.%I, $2) r where t.pick_id::text = $1',
      p_table,
      (select string_agg(format('%I = r.%I', k, k), ', ') from jsonb_object_keys(p_values) k),
      p_table
    ) using p_pick_id, p_values;
  end if;

  get diagnostics v_count = row_count;
  return v_count;
end;
$func$;

revoke all on function public.update_pick_single_row(text, text, jsonb, jsonb) from public;
grant execute on function public.update_pick_single_row(text, text, jsonb, jsonb) to authenticated;
