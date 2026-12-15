-- Isolated Video Store catalog and order records.
-- This migration deliberately does not read or write profiles, subscriptions,
-- streaming entitlements, or trial state. Store approval is independent.
create table if not exists public.store_videos (
  id uuid primary key default gen_random_uuid(),
  title text not null,
  description text,
  thumbnail_url text,
  preview_video_url text,
  drive_download_url text not null,
  duration_label text,
  resolution text default '1080p',
  format_type text default 'Videos',
  category text default 'General',
  price_bdt numeric not null,
  is_active boolean default true,
  created_at timestamptz default now()
);

alter table public.store_videos
  add column if not exists format_type text default 'Videos',
  add column if not exists category text default 'General';

create table if not exists public.user_video_purchases (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  video_id uuid not null references public.store_videos(id) on delete cascade,
  payment_status text default 'pending' check (payment_status in ('pending', 'approved', 'rejected')),
  payment_method text,
  transaction_id text,
  purchased_at timestamptz default now(),
  unique (user_id, video_id)
);

alter table public.user_video_purchases
  add column if not exists payment_screenshot_url text;

alter table public.store_videos enable row level security;
alter table public.user_video_purchases enable row level security;

-- No direct catalog table grants: the public catalog view intentionally omits the Drive URL.
revoke all on public.store_videos from anon, authenticated;
grant select (id, title, description, thumbnail_url, preview_video_url, duration_label, resolution, format_type, category, price_bdt, is_active, created_at)
  on public.store_videos to anon, authenticated;
-- Catalog writes are intentionally not granted to end-user roles. Manage rows
-- through the trusted Supabase SQL editor/service role until an admin API exists.

drop policy if exists "Anyone can browse active store videos" on public.store_videos;
create policy "Anyone can browse active store videos"
  on public.store_videos for select to anon, authenticated using (is_active = true);

drop policy if exists "Users can view their purchases" on public.user_video_purchases;
create policy "Users can view their purchases"
  on public.user_video_purchases for select to authenticated using (auth.uid() = user_id);
drop policy if exists "Users can submit their own purchases" on public.user_video_purchases;
create policy "Users can submit their own purchases"
  on public.user_video_purchases for insert to authenticated
  with check (auth.uid() = user_id and payment_status = 'pending');
revoke all on public.user_video_purchases from anon, authenticated;
grant select (id, user_id, video_id, payment_status, payment_method, transaction_id, payment_screenshot_url, purchased_at)
  on public.user_video_purchases to authenticated;
grant insert (user_id, video_id, payment_status, payment_method, transaction_id, payment_screenshot_url)
  on public.user_video_purchases to authenticated;

create or replace function public.get_purchased_video_link(p_video_id uuid)
returns text
language sql
security definer
set search_path = ''
as $$
  select v.drive_download_url
  from public.store_videos v
  where v.id = p_video_id
    and exists (
      select 1 from public.user_video_purchases p
      where p.user_id = (select auth.uid())
        and p.video_id = p_video_id
        and p.payment_status = 'approved'
    );
$$;
comment on function public.get_purchased_video_link(uuid) is
  'Returns a store download link only for the caller''s approved purchase; independent of streaming plans and trials.';
revoke all on function public.get_purchased_video_link(uuid) from public;
grant execute on function public.get_purchased_video_link(uuid) to authenticated;