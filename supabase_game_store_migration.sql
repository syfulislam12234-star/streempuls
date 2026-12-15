-- Independent Game Store catalog and purchase/approval records.
-- No subscription, streaming, trial, or Video Store records are accessed here.
create table if not exists public.store_games (
  id uuid primary key default gen_random_uuid(),
  title text not null,
  description text,
  cover_image_url text,
  category text,
  download_url text not null,
  price_bdt numeric not null check (price_bdt >= 0),
  is_active boolean not null default true,
  created_at timestamptz not null default now()
);

alter table public.store_games add column if not exists category text;

create table if not exists public.user_game_purchases (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  game_id uuid not null references public.store_games(id) on delete cascade,
  payment_status text not null default 'pending' check (payment_status in ('pending', 'approved', 'rejected')),
  payment_method text,
  transaction_id text,
  payment_screenshot_url text,
  purchased_at timestamptz not null default now(),
  unique (user_id, game_id)
);

alter table public.store_games enable row level security;
alter table public.user_game_purchases enable row level security;

revoke all on public.store_games from anon, authenticated;
grant select (id, title, description, cover_image_url, category, price_bdt, is_active, created_at)
  on public.store_games to anon, authenticated;
drop policy if exists "Anyone can browse active games" on public.store_games;
create policy "Anyone can browse active games" on public.store_games
  for select to anon, authenticated using (is_active = true);

revoke all on public.user_game_purchases from anon, authenticated;
grant select (id, user_id, game_id, payment_status, payment_method, transaction_id, payment_screenshot_url, purchased_at)
  on public.user_game_purchases to authenticated;
grant insert (user_id, game_id, payment_status, payment_method, transaction_id, payment_screenshot_url)
  on public.user_game_purchases to authenticated;
drop policy if exists "Users can view their game purchases" on public.user_game_purchases;
create policy "Users can view their game purchases" on public.user_game_purchases
  for select to authenticated using (auth.uid() = user_id);
drop policy if exists "Users can submit their own game purchases" on public.user_game_purchases;
create policy "Users can submit their own game purchases" on public.user_game_purchases
  for insert to authenticated with check (auth.uid() = user_id and payment_status = 'pending');

create or replace function public.get_purchased_game_link(p_game_id uuid)
returns text
language sql
security definer
set search_path = ''
as $$
  select g.download_url
  from public.store_games g
  where g.id = p_game_id
    and g.is_active = true
    and exists (
      select 1 from public.user_game_purchases p
      where p.user_id = (select auth.uid())
        and p.game_id = p_game_id
        and p.payment_status = 'approved'
    );
$$;
comment on function public.get_purchased_game_link(uuid) is
  'Returns a game download URL only to the caller with an approved Game Store purchase; independent of streaming plans and trials.';
revoke all on function public.get_purchased_game_link(uuid) from public;
grant execute on function public.get_purchased_game_link(uuid) to authenticated;