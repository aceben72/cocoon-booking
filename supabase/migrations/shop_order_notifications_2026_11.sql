-- ============================================================
-- November 2026 — "New shop order" alert dedupe
-- Run in Supabase SQL Editor BEFORE turning on the Square webhook
-- subscription. (/api/webhooks/square returns 500 if this table is
-- missing, and Square keeps retrying.)
-- ============================================================

-- One row per Square order that has been, or is being, emailed to Amanda.
-- The Square webhook (payment.created + payment.updated, at-least-once
-- delivery) claims a row by inserting the order id. A conflict means another
-- delivery already claimed it, so that delivery does nothing.
--   notified_at null     -> claimed, email in progress
--   notified_at not null -> email sent
-- If the Resend send fails, the webhook deletes the row so Square's retry
-- can claim it again.
-- Server-only: written with the service-role key. RLS on, with no policies,
-- so the anon key can't read or write it.

create table if not exists public.shop_order_notifications (
  square_order_id   text primary key,
  square_payment_id text,
  claimed_at        timestamptz not null default now(),
  notified_at       timestamptz
);

alter table public.shop_order_notifications enable row level security;
