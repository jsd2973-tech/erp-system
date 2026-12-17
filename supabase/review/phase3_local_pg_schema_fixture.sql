-- ============================================================================
-- [독립 로컬 PostgreSQL 16 검증 전용 스키마 픽스처 — 운영 DB 절대 실행 금지]
-- 2026-12-16 KST 운영 DB 34개 테이블 메타데이터 대조표 기준 완전 재현
-- ============================================================================

create extension if not exists pgcrypto;

-- 1. Roles & mock auth / private / dispatch_push_private schemas
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
end $$;

create schema if not exists auth;
create schema if not exists private;
create schema if not exists dispatch_push_private;

create table if not exists auth.users (
  id uuid primary key,
  email text not null unique
);

create or replace function auth.uid() returns uuid language sql stable as $$
  select nullif(pg_catalog.current_setting('request.jwt.claim.sub', true), '')::uuid;
$$;

create or replace function auth.jwt() returns jsonb language sql stable as $$
  select coalesce(nullif(pg_catalog.current_setting('request.jwt.claims', true), '')::jsonb, '{}'::jsonb);
$$;

grant usage on schema auth, public, private to anon, authenticated;

-- 2. Push / admin helper tables (excluded from backup, used for trigger/auth verification)
create table public.dispatch_admin_users (
  user_id uuid primary key references auth.users(id) on delete cascade
);
create table public.dispatch_push_devices (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  endpoint text not null
);
create table public.dispatch_push_preferences (
  user_id uuid primary key references auth.users(id) on delete cascade,
  trip_progress boolean not null default true
);
create table public.dispatch_push_notices (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  order_id text not null,
  event_key text not null,
  title text not null,
  body text not null,
  unique (user_id, event_key)
);
create table public.dispatch_push_deliveries (
  id uuid primary key default gen_random_uuid(),
  notice_id uuid not null references public.dispatch_push_notices(id) on delete cascade,
  endpoint text not null
);

-- 3. 34 Business Tables (Exact columns, types, CHECKs, UNIQUEs, FKs from ERP_Phase3.txt)
create table public.vendors (
  id text primary key, code text, name text, owner text, phone text, mobile text, address text, address_detail text
);
create table public.warehouse_groups (
  id text primary key, code text, name text
);
create table public.warehouses (
  id text primary key, code text, "group" text, name text
);
create table public.items (
  id text primary key, code text, name text, spec text, unit text, price numeric
);
create table public.layout_hotspots (
  id bigint generated always as identity primary key,
  page text not null,
  device text not null,
  name text not null,
  "left" numeric not null default 0,
  top numeric not null default 0,
  width numeric not null default 0,
  height numeric not null default 0,
  updated_at timestamptz default now(),
  unique (page, device, name)
);
create table public.maintenance_equipment_items (
  id text primary key default gen_random_uuid()::text,
  category text not null check (length(trim(both from category)) > 0),
  name text not null check (length(trim(both from name)) > 0),
  spec text not null default '',
  dimensions text not null default '',
  bearing text not null default '',
  rollers text not null default '',
  notes text not null default '',
  shared_note_key text,
  warehouse_id text references public.warehouses(id) on delete set null,
  sort_order integer not null default 0,
  cycle_method text not null default 'none' check (cycle_method = any(array['none','average','fixed'])),
  cycle_intervals integer not null default 3 check (cycle_intervals >= 1 and cycle_intervals <= 10),
  fixed_cycle_days numeric(12,4) check (fixed_cycle_days > 0),
  baseline_cycle_days numeric(12,4) check (baseline_cycle_days > 0),
  expected_override date,
  source_key text unique,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  updated_by uuid,
  check (cycle_method <> 'fixed' or fixed_cycle_days is not null)
);
create table public.maintenance_equipment_history (
  id text primary key default gen_random_uuid()::text,
  equipment_item_id text not null references public.maintenance_equipment_items(id) on delete restrict,
  work_date date,
  date_text text not null default '',
  vendor_label text not null default '',
  work_detail text not null default '',
  work_type text not null default 'legacy' check (work_type = any(array['legacy','replacement','repair','inspection','installation','improvement'])),
  cost numeric(18,2) check (cost >= 0),
  cycle_included boolean not null default false,
  source_rank integer not null default 0,
  source_key text unique,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  updated_by uuid,
  check (not cycle_included or work_date is not null),
  check (work_type <> 'inspection' or not cycle_included)
);
create table public.maintenance_equipment_settings (
  id text primary key check (id = 'crusher'),
  title text not null default '파쇄설비현황' check (length(trim(both from title)) > 0),
  common_note text not null default '',
  updated_at timestamptz not null default now(),
  updated_by uuid
);
create table public.purchases (
  id text primary key,
  date text, vendor text, warehouse text, rows jsonb,
  supplytotal numeric, vattotal numeric, total numeric, itemsummary text,
  image_url text, image_urls text[] default array[]::text[],
  tax_invoice_received boolean not null default false,
  payment_status text not null default 'unpaid' check (payment_status = any(array['unpaid','paid'])),
  paid_date date,
  receipt_status text not null default 'unknown' check (receipt_status = any(array['unknown','unreceived','received'])),
  received_date date,
  check ((receipt_status = 'received') = (received_date is not null))
);
create table public.maints (
  id text primary key,
  date text, warehouse text, manager text, title text, detail text, cost numeric,
  items jsonb, "supplyTotal" numeric default 0, "vatTotal" numeric default 0, total numeric default 0,
  image_url text, image_urls text[],
  equipment_item_id text references public.maintenance_equipment_items(id) on delete restrict,
  equipment_work_type text check (equipment_work_type = any(array['replacement','repair','inspection','installation','improvement'])),
  equipment_vendor text not null default '',
  equipment_cycle_included boolean not null default false,
  check (not equipment_cycle_included or (equipment_item_id is not null and equipment_work_type is not null and equipment_work_type <> 'inspection'))
);
create table public.maintenance_purchase_links (
  id uuid primary key default gen_random_uuid(),
  maintenance_id text not null references public.maints(id) on delete restrict,
  maintenance_row_id text not null,
  purchase_id text not null references public.purchases(id) on delete restrict,
  purchase_row_id text not null,
  item_name text not null default '',
  spec text not null default '',
  used_qty numeric(14,3) not null check (used_qty > 0),
  unit_price_snapshot numeric(18,2) not null default 0 check (unit_price_snapshot >= 0),
  purchase_date_snapshot text not null default '',
  vendor_snapshot text not null default '',
  maintenance_date_snapshot text not null default '',
  maintenance_equipment_snapshot text not null default '',
  maintenance_title_snapshot text not null default '',
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  unique (maintenance_id, maintenance_row_id, purchase_id, purchase_row_id)
);
create table public.card_uses (
  id text primary key, date text, user_name text, place text, amount numeric default 0,
  memo text, image_url text, created_at timestamptz default now(), image_urls text[]
);
create table public.permit_renewals (
  id text primary key, company text not null, title text not null, agency text, contact text,
  expiry_date date, check_note text, memo text, cycle text, status text default '유효',
  document_urls text[], created_at timestamptz default now(), updated_at timestamptz default now()
);
create table public.vendor_accounts (
  id text primary key, vendor_name text not null, bank_code text, bank_name text, account_name text,
  account_number text, memo text, created_at timestamptz default now(), updated_at timestamptz default now(),
  customer_display_name text
);
create table public.receipt_photos (
  id text primary key, receipt_date date not null, vendor_name text, memo text,
  image_urls text[] default array[]::text[], created_by text, is_processed boolean default false,
  created_at timestamptz default now()
);
create table public.maintenance_photos (
  id text primary key, maint_date date not null, equipment_name text, memo text,
  image_urls text[] default array[]::text[], created_by text, is_processed boolean default false,
  is_urgent boolean default false, created_at timestamptz default now()
);
create table public.maintenance_schedules (
  id text primary key, schedule_date date not null, equipment_name text, work_detail text,
  worker_name text, priority text default '보통', status text default '예정', memo text,
  created_at timestamptz default now(), updated_at timestamptz default now()
);
create table public.update_notices (
  id text primary key, notice_date date not null, content text not null, is_active boolean default true,
  created_at timestamptz default now(), updated_at timestamptz default now()
);
create table public.site_notices (
  id text primary key, notice_date date default current_date, title text not null, content text not null,
  priority text default 'normal', is_active boolean default true, created_at timestamptz default now(),
  updated_at timestamptz default now(), target_roles text[] default array[]::text[], target_emails text[] default array[]::text[]
);
create table public.user_permissions (
  id text primary key, email text not null unique, role text not null default 'field',
  permissions jsonb default '{}'::jsonb, created_at timestamptz default now(), updated_at timestamptz default now()
);
create table public.activity_logs (
  id text primary key, module text not null, action text not null, target_id text, target_title text,
  detail text, user_email text, user_role text, created_at timestamptz default now()
);
create table public.deleted_records (
  id text primary key, source_table text not null, module text not null, record_id text not null,
  title text, detail text, data jsonb not null, deleted_by text, deleted_at timestamptz default now()
);
create table public.fuel_master_options (
  id uuid primary key default gen_random_uuid(),
  category text not null check (category = any(array['vehicle','station','product','site'])),
  name text not null,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (category, name)
);
create table public.fuel_records (
  id uuid primary key default gen_random_uuid(),
  fuel_date date not null,
  site_name text not null default '',
  product_name text not null default '',
  vehicle_number text not null,
  usage_count integer not null default 1 check (usage_count > 0),
  quantity numeric(14,3) not null default 0 check (quantity >= 0),
  line_amount numeric(16,2) not null default 0,
  unit_price numeric(16,3) not null default 0,
  supply_amount numeric(16,2) not null default 0,
  vat_amount numeric(16,2) not null default 0,
  total_amount numeric(16,2) not null default 0,
  station_name text not null default '',
  source_file text,
  source_fingerprint text unique,
  memo text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  receipt_path text, receipt_name text, receipt_mime_type text, receipt_uploaded_at timestamptz
);
create table public.dispatch_customers (
  id text primary key, name text not null check (btrim(name) <> ''), active boolean not null default true,
  memo text not null default '', created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);
create unique index dispatch_customers_norm_name_uidx on public.dispatch_customers (regexp_replace(lower(btrim(name)), '\s+', ' ', 'g'));

create table public.dispatch_locations (
  id text primary key, name text not null check (btrim(name) <> ''),
  location_type text not null default '공용' check (location_type = any(array['상차지','하차지','공용'])),
  active boolean not null default true, memo text not null default '',
  created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);
create unique index dispatch_locations_norm_name_uidx on public.dispatch_locations (regexp_replace(lower(btrim(name)), '\s+', ' ', 'g'));

create table public.dispatch_items (
  id text primary key, name text not null check (btrim(name) <> ''), active boolean not null default true,
  memo text not null default '', created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);
create unique index dispatch_items_norm_name_uidx on public.dispatch_items (lower(regexp_replace(btrim(name), '\s+', ' ', 'g')));

create table public.dispatch_vehicles (
  id text primary key, vehicle_number text not null check (btrim(vehicle_number) <> ''), active boolean not null default true,
  memo text not null default '', created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  company_name text not null default ''
);
create unique index dispatch_vehicles_norm_no_uidx on public.dispatch_vehicles (regexp_replace(lower(vehicle_number), '\s', '', 'g'));

create table public.dispatch_drivers (
  id text primary key, name text not null check (btrim(name) <> ''), phone text not null default '',
  assigned_vehicle_id text references public.dispatch_vehicles(id) on delete set null,
  active boolean not null default true, memo text not null default '',
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  auth_user_id uuid references auth.users(id) on delete set null,
  company_name text not null default ''
);
create unique index dispatch_drivers_auth_uidx on public.dispatch_drivers (auth_user_id) where auth_user_id is not null;
create unique index dispatch_drivers_active_veh_uidx on public.dispatch_drivers (assigned_vehicle_id) where active = true and assigned_vehicle_id is not null;

create table public.dispatch_orders (
  id text primary key, dispatch_date date not null, vendor_id text, vendor_name text not null,
  loading_location text not null, unloading_location text not null, item_id text, item_name text not null,
  total_volume numeric(12,2) not null check (total_volume > 0),
  volume_per_trip numeric(12,2) not null default 15 check (volume_per_trip > 0),
  estimated_trip_count integer not null check (estimated_trip_count > 0),
  status text not null default '대기' check (status = any(array['대기','진행중','완료','취소'])),
  memo text not null default '', created_by uuid, created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(), deleted_at timestamptz,
  deleted_by uuid references auth.users(id) on delete set null, deleted_previous_status text
);
create table public.dispatch_order_vehicles (
  id text primary key default gen_random_uuid()::text,
  order_id text not null references public.dispatch_orders(id) on delete cascade,
  vehicle_id text not null references public.dispatch_vehicles(id) on delete restrict,
  created_at timestamptz not null default now(),
  driver_id text references public.dispatch_drivers(id) on delete set null,
  unique (order_id, vehicle_id)
);
create table public.dispatch_trips (
  id uuid primary key default gen_random_uuid(),
  dispatch_order_id text not null references public.dispatch_orders(id) on delete restrict,
  vehicle_id text not null references public.dispatch_vehicles(id) on delete restrict,
  driver_id text not null references public.dispatch_drivers(id) on delete restrict,
  trip_no integer not null check (trip_no > 0),
  actual_volume numeric(12,2) not null check (actual_volume > 0),
  status text not null default '상차대기' check (status = any(array['상차대기','진행중','완료','취소'])),
  loading_completed_at timestamptz, unloading_completed_at timestamptz,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  unique (dispatch_order_id, vehicle_id, trip_no),
  check (unloading_completed_at is null or (loading_completed_at is not null and unloading_completed_at >= loading_completed_at))
);
create table public.dispatch_trip_locations (
  id uuid primary key default gen_random_uuid(),
  trip_id uuid not null references public.dispatch_trips(id) on delete cascade,
  event_type text not null check (event_type = any(array['loading','unloading'])),
  latitude double precision not null check (latitude >= -90 and latitude <= 90),
  longitude double precision not null check (longitude >= -180 and longitude <= 180),
  accuracy_m double precision, address text, captured_at timestamptz not null default now(),
  unique (trip_id, event_type)
);
create table public.dispatch_trip_corrections (
  id uuid primary key default gen_random_uuid(),
  trip_id uuid not null references public.dispatch_trips(id) on delete cascade,
  action text not null check (action = any(array['운행시작 취소','상차완료 취소','하차완료 취소'])),
  reason text not null default '', before_status text not null, after_status text not null,
  corrected_by uuid references auth.users(id) on delete set null,
  corrected_by_email text not null default '',
  corrected_at timestamptz not null default now()
);

-- 4. Mock private.erp_is_approved() & legacy save_dispatch_order(jsonb, text[]) (initially granted to anon like prod)
create or replace function private.erp_is_approved() returns boolean
language sql stable security definer set search_path = '' as $$
  select auth.uid() is not null and exists (
    select 1 from public.user_permissions up
    where lower(trim(up.email)) = lower(trim(coalesce(auth.jwt() ->> 'email', '')))
  );
$$;

create or replace function public.save_dispatch_order(p_order jsonb, p_vehicle_ids text[] default array[]::text[])
returns text language plpgsql security definer set search_path = public as $$
begin
  return coalesce(p_order ->> 'id', 'legacy-order');
end;
$$;
grant execute on function public.save_dispatch_order(jsonb, text[]) to anon, authenticated;

-- 5. Initial push triggers (to be updated by phase3_03)
create or replace function dispatch_push_private.capture_order() returns trigger language plpgsql as $$ begin return null; end; $$;
create or replace function dispatch_push_private.capture_trip() returns trigger language plpgsql as $$ begin return null; end; $$;

create constraint trigger dispatch_push_capture_order
  after insert or update on public.dispatch_orders
  deferrable initially deferred
  for each row execute function dispatch_push_private.capture_order();

create trigger dispatch_push_capture_trip
  after insert or update on public.dispatch_trips
  for each row execute function dispatch_push_private.capture_trip();

-- Grant table privileges to authenticated for INVOKER RPC tests
grant select, insert, update, delete on all tables in schema public to authenticated;
grant usage, select on all sequences in schema public to authenticated;
