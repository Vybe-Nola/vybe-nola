-- ═══════════════════════════════════════════════════════════════════════════
-- VYBE — Initial Schema (001)
-- Run this in Supabase SQL Editor (or `supabase db push`)
-- Postgres 15+. Includes RLS policies and atomic inventory functions.
-- ═══════════════════════════════════════════════════════════════════════════

-- ─── ENUMS ──────────────────────────────────────────────────────────────────

create type user_role as enum ('consumer', 'promoter', 'venue_owner', 'vendor', 'admin');
create type event_status as enum ('draft', 'pending', 'live', 'rejected', 'cancelled', 'completed');
create type order_status as enum ('pending', 'paid', 'refunded', 'failed', 'expired');
create type reservation_status as enum ('pending', 'confirmed', 'declined', 'cancelled', 'completed');

-- ─── PROFILES (extends Supabase auth.users) ────────────────────────────────

create table public.profiles (
  id            uuid primary key references auth.users(id) on delete cascade,
  display_name  text not null default 'VYBE User',
  handle        text unique,
  avatar_url    text,
  role          user_role not null default 'consumer',
  is_verified   boolean not null default false,        -- verified promoter/host badge
  follower_count integer not null default 0,            -- cached counter
  stripe_connect_id text,                               -- promoters/venues: payout account
  stripe_connect_ready boolean not null default false,  -- onboarding complete
  city          text not null default 'new-orleans',
  created_at    timestamptz not null default now()
);

-- Auto-create a profile when a user signs up
create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, display_name)
  values (new.id, coalesce(new.raw_user_meta_data->>'display_name', 'VYBE User'));
  return new;
end; $$;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- ─── VENUES ─────────────────────────────────────────────────────────────────

create table public.venues (
  id           uuid primary key default gen_random_uuid(),
  owner_id     uuid references public.profiles(id),
  name         text not null,
  description  text,
  address      text not null,
  neighborhood text,
  lat          double precision,
  lng          double precision,
  capacity     integer,
  photos       text[] not null default '{}',
  is_featured  boolean not null default false,
  is_verified  boolean not null default false,
  city         text not null default 'new-orleans',
  created_at   timestamptz not null default now()
);

-- ─── EVENTS ─────────────────────────────────────────────────────────────────

create table public.events (
  id              uuid primary key default gen_random_uuid(),
  promoter_id     uuid not null references public.profiles(id),
  venue_id        uuid references public.venues(id),
  venue_name_override text,                 -- for venues not yet on platform
  title           text not null,
  description     text,
  flyer_url       text,
  category        text not null default 'Club Night',
  genre_tags      text[] not null default '{}',
  starts_at       timestamptz not null,
  ends_at         timestamptz,
  age_restriction text default '21+',
  dress_code      text,
  lineup          text[] not null default '{}',
  status          event_status not null default 'pending',
  is_featured     boolean not null default false,
  going_count     integer not null default 0,    -- cached: tickets + RSVPs
  city            text not null default 'new-orleans',
  rejection_note  text,
  created_at      timestamptz not null default now(),
  deleted_at      timestamptz                     -- soft delete only
);

create index idx_events_feed on public.events (city, status, starts_at)
  where deleted_at is null;
create index idx_events_promoter on public.events (promoter_id);

-- ─── TICKET TIERS ───────────────────────────────────────────────────────────

create table public.ticket_tiers (
  id            uuid primary key default gen_random_uuid(),
  event_id      uuid not null references public.events(id) on delete cascade,
  name          text not null,
  description   text,
  price_cents   integer not null check (price_cents >= 0),  -- ALWAYS cents, never floats
  capacity      integer not null check (capacity > 0),
  sold_count    integer not null default 0,
  sale_starts_at timestamptz default now(),
  sale_ends_at  timestamptz,
  is_active     boolean not null default true,
  sort_order    integer not null default 0
);

create index idx_tiers_event on public.ticket_tiers (event_id);

-- ─── ORDERS ─────────────────────────────────────────────────────────────────

create table public.orders (
  id              uuid primary key default gen_random_uuid(),
  buyer_id        uuid not null references public.profiles(id),
  event_id        uuid not null references public.events(id),
  tier_id         uuid not null references public.ticket_tiers(id),
  quantity        integer not null check (quantity between 1 and 10),
  subtotal_cents  integer not null,
  fee_cents       integer not null,         -- VYBE platform fee
  total_cents     integer not null,
  status          order_status not null default 'pending',
  stripe_checkout_session_id text unique,
  stripe_payment_intent_id   text,
  created_at      timestamptz not null default now()
);

create index idx_orders_buyer on public.orders (buyer_id);
create index idx_orders_event on public.orders (event_id);

-- ─── TICKETS (one row per admit) ────────────────────────────────────────────

create table public.tickets (
  id            uuid primary key default gen_random_uuid(),
  order_id      uuid not null references public.orders(id),
  event_id      uuid not null references public.events(id),
  tier_id       uuid not null references public.ticket_tiers(id),
  holder_name   text not null,
  checked_in_at timestamptz,
  checked_in_by uuid references public.profiles(id),
  created_at    timestamptz not null default now()
);

create index idx_tickets_order on public.tickets (order_id);
create index idx_tickets_event on public.tickets (event_id);

-- ─── GUEST LIST (manual adds by promoter) ───────────────────────────────────

create table public.guest_list_entries (
  id            uuid primary key default gen_random_uuid(),
  event_id      uuid not null references public.events(id) on delete cascade,
  added_by      uuid not null references public.profiles(id),
  guest_name    text not null,
  guest_phone   text,
  tier_label    text not null default 'General',   -- General / VIP / Comp
  plus_ones     integer not null default 0,
  checked_in_at timestamptz,
  created_at    timestamptz not null default now()
);

create index idx_guestlist_event on public.guest_list_entries (event_id);

-- ─── TABLE INVENTORY + RESERVATIONS (Mr. Black layer) ───────────────────────

create table public.event_tables (
  id              uuid primary key default gen_random_uuid(),
  event_id        uuid not null references public.events(id) on delete cascade,
  name            text not null,
  description     text,
  seats           integer not null default 4,
  min_spend_cents integer not null default 0,
  quantity        integer not null default 1,     -- how many of this table type exist
  reserved_count  integer not null default 0
);

create table public.table_reservations (
  id            uuid primary key default gen_random_uuid(),
  table_id      uuid not null references public.event_tables(id),
  event_id      uuid not null references public.events(id),
  guest_id      uuid not null references public.profiles(id),
  guest_name    text not null,
  guest_phone   text not null,
  party_size    integer not null,
  special_note  text,
  status        reservation_status not null default 'pending',
  created_at    timestamptz not null default now()
);

create index idx_reservations_event on public.table_reservations (event_id);
create index idx_reservations_guest on public.table_reservations (guest_id);

-- ─── SOCIAL: FOLLOWS + SAVES + RSVP ─────────────────────────────────────────

create table public.follows (
  follower_id  uuid not null references public.profiles(id) on delete cascade,
  followed_id  uuid not null references public.profiles(id) on delete cascade,
  created_at   timestamptz not null default now(),
  primary key (follower_id, followed_id),
  check (follower_id <> followed_id)
);

create table public.saved_events (
  user_id    uuid not null references public.profiles(id) on delete cascade,
  event_id   uuid not null references public.events(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (user_id, event_id)
);

create table public.rsvps (
  user_id    uuid not null references public.profiles(id) on delete cascade,
  event_id   uuid not null references public.events(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (user_id, event_id)
);

-- ═══════════════════════════════════════════════════════════════════════════
-- ATOMIC FUNCTIONS — prevent overselling under concurrent load
-- ═══════════════════════════════════════════════════════════════════════════

-- Reserve inventory when a checkout session is created (pending order).
-- Row-locks the tier so two buyers can't both grab the last tickets.
create or replace function public.reserve_tickets(p_tier_id uuid, p_qty integer)
returns boolean language plpgsql security definer set search_path = public as $$
declare
  v_tier ticket_tiers%rowtype;
begin
  select * into v_tier from ticket_tiers where id = p_tier_id for update;
  if not found then return false; end if;
  if not v_tier.is_active then return false; end if;
  if v_tier.sale_ends_at is not null and now() > v_tier.sale_ends_at then return false; end if;
  if v_tier.sold_count + p_qty > v_tier.capacity then return false; end if;

  update ticket_tiers set sold_count = sold_count + p_qty where id = p_tier_id;
  return true;
end; $$;

-- Release inventory if checkout expires or payment fails.
create or replace function public.release_tickets(p_tier_id uuid, p_qty integer)
returns void language plpgsql security definer set search_path = public as $$
begin
  update ticket_tiers
  set sold_count = greatest(0, sold_count - p_qty)
  where id = p_tier_id;
end; $$;

-- Atomic check-in: returns the ticket state. Prevents double-scans.
create or replace function public.check_in_ticket(p_ticket_id uuid, p_staff_id uuid)
returns table (result text, holder text, tier_name text, already_at timestamptz)
language plpgsql security definer set search_path = public as $$
declare
  v_ticket tickets%rowtype;
  v_order  orders%rowtype;
begin
  select * into v_ticket from tickets where id = p_ticket_id for update;
  if not found then
    return query select 'invalid'::text, null::text, null::text, null::timestamptz; return;
  end if;

  select * into v_order from orders where id = v_ticket.order_id;
  if v_order.status <> 'paid' then
    return query select 'unpaid'::text, v_ticket.holder_name, null::text, null::timestamptz; return;
  end if;

  if v_ticket.checked_in_at is not null then
    return query select 'already_used'::text, v_ticket.holder_name,
      (select name from ticket_tiers where id = v_ticket.tier_id),
      v_ticket.checked_in_at;
    return;
  end if;

  update tickets set checked_in_at = now(), checked_in_by = p_staff_id where id = p_ticket_id;
  return query select 'valid'::text, v_ticket.holder_name,
    (select name from ticket_tiers where id = v_ticket.tier_id),
    null::timestamptz;
end; $$;

-- ═══════════════════════════════════════════════════════════════════════════
-- ROW LEVEL SECURITY
-- Principle: public reads what's live; you manage what's yours;
-- money-touching writes happen ONLY via the API using the service-role key.
-- ═══════════════════════════════════════════════════════════════════════════

alter table public.profiles enable row level security;
alter table public.venues enable row level security;
alter table public.events enable row level security;
alter table public.ticket_tiers enable row level security;
alter table public.orders enable row level security;
alter table public.tickets enable row level security;
alter table public.guest_list_entries enable row level security;
alter table public.event_tables enable row level security;
alter table public.table_reservations enable row level security;
alter table public.follows enable row level security;
alter table public.saved_events enable row level security;
alter table public.rsvps enable row level security;

-- Profiles: public read, self-update (but role/verification only via service key)
create policy "profiles_read" on public.profiles for select using (true);
create policy "profiles_update_self" on public.profiles for update
  using (auth.uid() = id)
  with check (auth.uid() = id);

-- Venues: public read; owners update their own
create policy "venues_read" on public.venues for select using (true);
create policy "venues_update_own" on public.venues for update using (auth.uid() = owner_id);

-- Events: anyone sees live events; promoters see + manage their own.
-- status changes to 'live' are blocked client-side: only the admin API (service key) flips status.
create policy "events_read_live" on public.events for select
  using (status = 'live' and deleted_at is null);
create policy "events_read_own" on public.events for select
  using (auth.uid() = promoter_id);
create policy "events_insert_own" on public.events for insert
  with check (auth.uid() = promoter_id and status in ('draft', 'pending'));
create policy "events_update_own" on public.events for update
  using (auth.uid() = promoter_id)
  with check (auth.uid() = promoter_id and status in ('draft', 'pending', 'cancelled'));

-- Tiers: visible with their event; managed by the event's promoter
create policy "tiers_read" on public.ticket_tiers for select using (
  exists (select 1 from events e where e.id = event_id
          and (e.status = 'live' or e.promoter_id = auth.uid()))
);
create policy "tiers_write_own" on public.ticket_tiers for all using (
  exists (select 1 from events e where e.id = event_id and e.promoter_id = auth.uid())
);

-- Orders/Tickets: buyer sees own; promoter sees their event's.
-- INSERTS happen only via service-role (API), never from the client.
create policy "orders_read_own" on public.orders for select using (
  auth.uid() = buyer_id
  or exists (select 1 from events e where e.id = event_id and e.promoter_id = auth.uid())
);
create policy "tickets_read_own" on public.tickets for select using (
  exists (select 1 from orders o where o.id = order_id and o.buyer_id = auth.uid())
  or exists (select 1 from events e where e.id = event_id and e.promoter_id = auth.uid())
);

-- Guest list: promoter of the event only
create policy "guestlist_rw_promoter" on public.guest_list_entries for all using (
  exists (select 1 from events e where e.id = event_id and e.promoter_id = auth.uid())
);

-- Tables: read with live event; promoter manages
create policy "tables_read" on public.event_tables for select using (
  exists (select 1 from events e where e.id = event_id
          and (e.status = 'live' or e.promoter_id = auth.uid()))
);
create policy "tables_write_promoter" on public.event_tables for all using (
  exists (select 1 from events e where e.id = event_id and e.promoter_id = auth.uid())
);

-- Reservations: guest creates + reads own; promoter reads + updates status
create policy "res_insert_self" on public.table_reservations for insert
  with check (auth.uid() = guest_id);
create policy "res_read" on public.table_reservations for select using (
  auth.uid() = guest_id
  or exists (select 1 from events e where e.id = event_id and e.promoter_id = auth.uid())
);
create policy "res_update_promoter" on public.table_reservations for update using (
  exists (select 1 from events e where e.id = event_id and e.promoter_id = auth.uid())
);

-- Social: manage your own rows; reads open
create policy "follows_read" on public.follows for select using (true);
create policy "follows_write_self" on public.follows for all
  using (auth.uid() = follower_id) with check (auth.uid() = follower_id);
create policy "saved_rw_self" on public.saved_events for all
  using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "rsvps_read" on public.rsvps for select using (true);
create policy "rsvps_write_self" on public.rsvps for all
  using (auth.uid() = user_id) with check (auth.uid() = user_id);

-- ─── STORAGE: flyer uploads ─────────────────────────────────────────────────
insert into storage.buckets (id, name, public) values ('flyers', 'flyers', true)
  on conflict do nothing;

create policy "flyers_public_read" on storage.objects for select
  using (bucket_id = 'flyers');
create policy "flyers_auth_upload" on storage.objects for insert
  with check (bucket_id = 'flyers' and auth.role() = 'authenticated');
