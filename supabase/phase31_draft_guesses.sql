-- Phase 31: everyone enters their own guess for the draft order.
--
-- The commissioner posts a word and opens guessing; each member submits how
-- many search results it gets. Nobody can read a guess but their own until
-- guessing closes, and after that only the commissioner can. Both tables have
-- no RLS policies on purpose: everything goes through the functions below.
--
-- Safe to run more than once.

create table if not exists public.draft_guess_round (
  id int primary key default 1 check (id = 1),
  season_name text not null,
  phrase text not null,
  status text not null default 'open' check (status in ('open', 'closed')),
  data jsonb not null default '{}'::jsonb, -- the commissioner's work: { members, actual, order }
  opened_at timestamptz not null default now()
);

-- No foreign key: someone new this year isn't in `members` until the draft is finalized.
create table if not exists public.draft_guesses (
  member_id text primary key,
  guess bigint not null check (guess >= 0),
  updated_at timestamptz not null default now()
);

alter table public.draft_guess_round enable row level security;
alter table public.draft_guesses enable row level security;

-- Starts a new round and clears the last one's guesses.
create or replace function public.open_draft_guessing(p_season_name text, p_phrase text, p_data jsonb default '{}'::jsonb)
returns void
language plpgsql
security definer
set search_path = public
as $func$
begin
  if not public.is_commissioner() then raise exception 'not_commissioner'; end if;
  if btrim(coalesce(p_phrase, '')) = '' then raise exception 'phrase_required'; end if;
  insert into public.draft_guess_round (id, season_name, phrase, status, data, opened_at)
  values (1, p_season_name, btrim(p_phrase), 'open', coalesce(p_data, '{}'::jsonb), now())
  on conflict (id) do update set season_name = excluded.season_name, phrase = excluded.phrase,
    status = 'open', data = excluded.data, opened_at = now();
  delete from public.draft_guesses where true;
end;
$func$;

-- Closes or reopens guessing, and saves the commissioner's work. Null leaves that part alone.
create or replace function public.update_draft_guessing(p_status text default null, p_data jsonb default null)
returns void
language plpgsql
security definer
set search_path = public
as $func$
begin
  if not public.is_commissioner() then raise exception 'not_commissioner'; end if;
  update public.draft_guess_round
  set status = coalesce(p_status, status), data = coalesce(p_data, data)
  where id = 1;
  if not found then raise exception 'no_guess_round'; end if;
end;
$func$;

-- A member's own guess, changeable until guessing closes. The commissioner can
-- also enter one for somebody else, before or after closing. Same identity
-- rule as submit_draft_pick: the account's email must be on the member list.
create or replace function public.submit_draft_guess(p_guess bigint, p_member_id text default null)
returns void
language plpgsql
security definer
set search_path = public
as $func$
declare
  v_status text;
  v_member_id text;
  v_claim_method text;
begin
  if auth.uid() is null then raise exception 'not_signed_in'; end if;
  if p_guess is null or p_guess < 0 then raise exception 'bad_guess'; end if;
  select status into v_status from public.draft_guess_round where id = 1 for share;
  if v_status is null then raise exception 'no_guess_round'; end if;

  select member_id, claim_method into v_member_id, v_claim_method from public.profiles where id = auth.uid();
  if p_member_id is not null and p_member_id is distinct from v_member_id then
    if not public.is_commissioner() then raise exception 'not_commissioner'; end if;
    v_member_id := p_member_id;
  else
    if v_member_id is null then raise exception 'not_a_member'; end if;
    if v_claim_method is distinct from 'auto' and not public.is_commissioner() then raise exception 'claim_not_verified'; end if;
    if v_status <> 'open' and not public.is_commissioner() then raise exception 'guessing_closed'; end if;
  end if;

  insert into public.draft_guesses (member_id, guess) values (v_member_id, p_guess)
  on conflict (member_id) do update set guess = excluded.guess, updated_at = now();
end;
$func$;

-- What the caller may see, or null if there's no round: everyone gets the
-- word, who has answered and their own guess. Only the commissioner gets
-- everybody's guesses, and only once guessing is closed.
create or replace function public.get_draft_guessing()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $func$
declare
  v_round public.draft_guess_round;
  v_member_id text;
  v_result jsonb;
begin
  select * into v_round from public.draft_guess_round where id = 1;
  if not found then return null; end if;
  select member_id into v_member_id from public.profiles where id = auth.uid();
  v_result := jsonb_build_object(
    'season_name', v_round.season_name,
    'phrase', v_round.phrase,
    'status', v_round.status,
    'submitted', coalesce((select jsonb_agg(member_id) from public.draft_guesses), '[]'::jsonb),
    'my_guess', (select guess from public.draft_guesses where member_id = v_member_id)
  );
  if public.is_commissioner() then
    v_result := v_result || jsonb_build_object('data', v_round.data);
    if v_round.status = 'closed' then
      v_result := v_result || jsonb_build_object('guesses',
        coalesce((select jsonb_object_agg(member_id, guess) from public.draft_guesses), '{}'::jsonb));
    end if;
  end if;
  return v_result;
end;
$func$;

revoke all on function public.open_draft_guessing(text, text, jsonb) from public, anon;
revoke all on function public.update_draft_guessing(text, jsonb) from public, anon;
revoke all on function public.submit_draft_guess(bigint, text) from public, anon;
revoke all on function public.get_draft_guessing() from public;
grant execute on function public.open_draft_guessing(text, text, jsonb) to authenticated;
grant execute on function public.update_draft_guessing(text, jsonb) to authenticated;
grant execute on function public.submit_draft_guess(bigint, text) to authenticated;
grant execute on function public.get_draft_guessing() to anon, authenticated;
