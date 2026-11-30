-- The dart leaderboard, reached with the project's publishable key.
-- That key is public, so the table stays closed to it: no policies, no grants.
-- The site reads and writes through the two functions below, and they do the
-- checking themselves, so a call that skips the site still cannot post a round
-- the game could not have produced.

create table if not exists public.darts_scores (
  visitor uuid primary key,
  name text not null check (name ~ '^[A-Za-z0-9 _-]{2,12}$'),
  message text check (message is null or char_length(message) <= 60),
  score integer not null check (score between 0 and 1800),
  darts integer not null check (darts between 3 and 30),
  hidden boolean not null default false, -- set true to take a row off the board by hand
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists darts_scores_top on public.darts_scores (score desc, updated_at asc) where not hidden;

alter table public.darts_scores enable row level security;
revoke all on public.darts_scores from anon, authenticated;

-- The top ten. Visitor ids stay out of it: knowing one would let you write to its row.
create or replace function public.darts_top()
returns table (name text, score integer, message text)
language sql stable security definer set search_path = public
as $$
  select s.name, s.score, s.message
  from darts_scores s
  where not s.hidden
  order by s.score desc, s.updated_at asc
  limit 10;
$$;

-- Post a round. Returns the visitor's best score, or raises:
--   'bad name', 'bad message', 'bad round', 'slow down'.
create or replace function public.darts_submit(p_visitor uuid, p_name text, p_message text, p_hits integer[])
returns integer
language plpgsql security definer set search_path = public
as $$
declare
  n integer := coalesce(array_length(p_hits, 1), 0);
  allowed integer := 3;
  total integer := 0;
  v integer;
  mine darts_scores%rowtype;
begin
  if p_visitor is null then raise exception 'bad round'; end if;
  if p_name is null or p_name !~ '^[A-Za-z0-9 _-]{2,12}$' then raise exception 'bad name'; end if;
  if p_message is not null and (char_length(p_message) > 60 or p_message ~ '[<>[:cntrl:]]') then raise exception 'bad message'; end if;

  -- every dart is a score a real dart can make: a miss, a bull, or 1 to 20 single, double or triple
  if n < 3 or n > 30 then raise exception 'bad round'; end if;
  foreach v in array p_hits loop
    if v is null or not (v in (0, 25, 50)
        or (v between 1 and 20)
        or (v % 2 = 0 and v / 2 between 1 and 20)
        or (v % 3 = 0 and v / 3 between 1 and 20)) then
      raise exception 'bad round';
    end if;
    total := total + v;
  end loop;

  -- and exactly as many darts as the rules give: three, and three more for every set of three worth 100 or more
  while allowed < 30 and n >= allowed and p_hits[allowed - 2] + p_hits[allowed - 1] + p_hits[allowed] >= 100 loop
    allowed := allowed + 3;
  end loop;
  if allowed <> n then raise exception 'bad round'; end if;

  select * into mine from darts_scores where visitor = p_visitor for update;
  if found then
    -- one write every few seconds per browser is plenty
    if now() - mine.updated_at < interval '4 seconds' then raise exception 'slow down'; end if;
    -- each browser keeps its best round; a lower one only updates the name and message
    update darts_scores
      set name = p_name, message = p_message, updated_at = now(),
          score = greatest(score, total),
          darts = case when total > score then n else darts end
      where visitor = p_visitor;
    return greatest(mine.score, total);
  end if;
  insert into darts_scores (visitor, name, message, score, darts) values (p_visitor, p_name, p_message, total, n);
  return total;
end;
$$;

revoke all on function public.darts_top() from public;
revoke all on function public.darts_submit(uuid, text, text, integer[]) from public;
grant execute on function public.darts_top() to anon, authenticated, service_role;
grant execute on function public.darts_submit(uuid, text, text, integer[]) to anon, authenticated, service_role;
