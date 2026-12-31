-- Track successful reset completion without deleting the OTP before the
-- password updates have completed. Safe to apply to existing installations.
alter table public.password_reset_otps
  add column if not exists used_at timestamptz;

alter table public.password_reset_otps
  add column if not exists reset_claim uuid;

create index if not exists password_reset_otps_unused_email_idx
  on public.password_reset_otps (email)
  where used_at is null;