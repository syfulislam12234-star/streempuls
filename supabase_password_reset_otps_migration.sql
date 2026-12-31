-- Short-lived password reset codes. The backend stores only a SHA-256 digest.
create table if not exists public.password_reset_otps (
  email text primary key,
  code_hash text not null check (code_hash ~ '^[a-f0-9]{64}$'),
  expires_at timestamptz not null,
  attempts integer not null default 0 check (attempts >= 0 and attempts <= 5),
  created_at timestamptz not null default now()
);

alter table public.password_reset_otps enable row level security;
revoke all on table public.password_reset_otps from anon, authenticated;
grant select, insert, update, delete on table public.password_reset_otps to service_role;

create index if not exists password_reset_otps_expires_at_idx
  on public.password_reset_otps (expires_at);