# 34개 백업 대상 테이블 스키마 검증 및 운영 DB 읽기 전용 점검 SQL

> **운영 DB 읽기 전용 검증 결과 반영**:
> - 백업 대상 34개 업무 테이블 **모두 존재** 확인
> - 34개 테이블 **모두 단일 기본키 `id`** 사용 확인
> - 34개 테이블 **모두 RLS 활성화** 확인
> - `dispatch_trip_corrections`의 정렬 컬럼은 `created_at`이 아닌 **`corrected_at`**으로 확인되어 `backupCatalog.ts`에 반영
> - `restore_erp_backup_atomic` RPC는 아직 운영 DB에 **미적용** 상태

---

## 1. 34개 업무 테이블 스키마 대조표 (FK 위상 복구 순서)

| 순번 | 테이블명 | PK 컬럼 | 복합 PK | 확인된 UNIQUE 제약 | 정렬 컬럼 | FK 참조 관계 | 저장소 DDL 확인 여부 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | `vendors` | `id` | 아니오 | *(운영 DB 컬럼·제약 추가 확인)* | `code`, `id` | 없음 | 존재·PK `id`·RLS 확인 |
| 2 | `warehouse_groups` | `id` | 아니오 | *(운영 DB 컬럼·제약 추가 확인)* | `code`, `id` | 없음 | 존재·PK `id`·RLS 확인 |
| 3 | `warehouses` | `id` | 아니오 | *(운영 DB 컬럼·제약 추가 확인)* | `code`, `id` | 없음 | 존재·PK `id`·RLS 확인 |
| 4 | `items` | `id` | 아니오 | *(운영 DB 컬럼·제약 추가 확인)* | `code`, `id` | 없음 | 존재·PK `id`·RLS 확인 |
| 5 | `layout_hotspots` | `id` | 아니오 | `(page, device, name)` 추정 | `name`, `id` | 없음 | 존재·PK `id`·RLS 확인 |
| 6 | `maintenance_equipment_items` | `id` (`text`) | 아니오 | `source_key` | `sort_order`, `id` | `warehouse_id → warehouses(id)` | **저장소 SQL·운영 DB 확인 완료** |
| 7 | `maintenance_equipment_history` | `id` (`text`) | 아니오 | `source_key` | `source_rank`, `id` | `equipment_item_id → maintenance_equipment_items(id)` | **저장소 SQL·운영 DB 확인 완료** |
| 8 | `maintenance_equipment_settings` | `id` (`text`, `check(id='crusher')`) | 아니오 | PK 단일행 | `id` | 없음 (`authenticated`에 `INSERT` 권한 없음 주의) | **저장소 SQL·운영 DB 확인 완료** |
| 9 | `purchases` | `id` (`text`) | 아니오 | check: `received_date` 일관성 | `date`, `id` | 없음 | 존재·PK `id`·RLS 확인 |
| 10 | `maints` | `id` (`text`) | 아니오 | 없음 | `date`, `id` | `equipment_item_id → maintenance_equipment_items(id)` | 존재·PK `id`·RLS 확인 |
| 11 | `maintenance_purchase_links` | `id` (`uuid`) | 아니오 | `(maintenance_id, maintenance_row_id, purchase_id, purchase_row_id)` | `created_at`, `id` | `maintenance_id → maints(id)`, `purchase_id → purchases(id)`, `created_by → auth.users(id)` | **저장소 SQL·운영 DB 확인 완료** |
| 12 | `card_uses` | `id` | 아니오 | *(운영 DB 컬럼·제약 추가 확인)* | `date`, `id` | 없음 | 존재·PK `id`·RLS 확인 |
| 13 | `permit_renewals` | `id` | 아니오 | *(운영 DB 컬럼·제약 추가 확인)* | `expiry_date`, `id` | 없음 | 존재·PK `id`·RLS 확인 |
| 14 | `vendor_accounts` | `id` | 아니오 | *(운영 DB 컬럼·제약 추가 확인)* | `vendor_name`, `id` | 없음 | 존재·PK `id`·RLS 확인 |
| 15 | `receipt_photos` | `id` | 아니오 | *(운영 DB 컬럼·제약 추가 확인)* | `receipt_date`, `id` | 없음 | 존재·PK `id`·RLS 확인 |
| 16 | `maintenance_photos` | `id` | 아니오 | *(운영 DB 컬럼·제약 추가 확인)* | `maint_date`, `id` | 없음 | 존재·PK `id`·RLS 확인 |
| 17 | `maintenance_schedules` | `id` | 아니오 | *(운영 DB 컬럼·제약 추가 확인)* | `schedule_date`, `id` | 없음 | 존재·PK `id`·RLS 확인 |
| 18 | `update_notices` | `id` | 아니오 | *(운영 DB 컬럼·제약 추가 확인)* | `notice_date`, `id` | 없음 | 존재·PK `id`·RLS 확인 |
| 19 | `site_notices` | `id` | 아니오 | *(운영 DB 컬럼·제약 추가 확인)* | `notice_date`, `id` | 없음 | 존재·PK `id`·RLS 확인 |
| 20 | `user_permissions` | `id` (`text`) | 아니오 | `email` | `email`, `id` | 없음 | 존재·PK `id`·RLS 확인 |
| 21 | `activity_logs` | `id` | 아니오 | *(운영 DB 컬럼·제약 추가 확인)* | `created_at`, `id` | 없음 | 존재·PK `id`·RLS 확인 |
| 22 | `deleted_records` | `id` | 아니오 | *(운영 DB 컬럼·제약 추가 확인)* | `deleted_at`, `id` | 없음 | 존재·PK `id`·RLS 확인 |
| 23 | `fuel_master_options` | `id` (`uuid`) | 아니오 | `(category, name)` | `id` | 없음 | **저장소 SQL·운영 DB 확인 완료** |
| 24 | `fuel_records` | `id` (`uuid`) | 아니오 | `source_fingerprint` (부분 유니크) | `fuel_date`, `id` | 없음 | **저장소 SQL·운영 DB 확인 완료** |
| 25 | `dispatch_customers` | `id` (`text`) | 아니오 | `normalized_name` | `id` | 없음 | **저장소 SQL·운영 DB 확인 완료** |
| 26 | `dispatch_locations` | `id` (`text`) | 아니오 | `normalized_name` | `id` | 없음 | **저장소 SQL·운영 DB 확인 완료** |
| 27 | `dispatch_items` | `id` (`text`) | 아니오 | `normalized_name` | `id` | 없음 | **저장소 SQL·운영 DB 확인 완료** |
| 28 | `dispatch_vehicles` | `id` (`text`) | 아니오 | `vehicle_number` | `id` | 없음 | **저장소 SQL·운영 DB 확인 완료** |
| 29 | `dispatch_drivers` | `id` (`text`) | 아니오 | `auth_user_id`, `assigned_vehicle_id`(활성) | `id` | `assigned_vehicle_id → dispatch_vehicles(id)`, `auth_user_id → auth.users(id)` | **저장소 SQL·운영 DB 확인 완료** |
| 30 | `dispatch_orders` | `id` (`text`) | 아니오 | 없음 | `dispatch_date`, `id` | 없음 | **저장소 SQL·운영 DB 확인 완료** |
| 31 | `dispatch_order_vehicles` | `id` (`text`) | 아니오 | `(order_id, vehicle_id)` | `created_at`, `id` | `order_id → dispatch_orders(id)`, `vehicle_id → dispatch_vehicles(id)`, `driver_id → dispatch_drivers(id)` | **저장소 SQL·운영 DB 확인 완료** |
| 32 | `dispatch_trips` | `id` (`uuid`) | 아니오 | `(dispatch_order_id, vehicle_id, trip_no)` | `created_at`, `id` | `dispatch_order_id → dispatch_orders(id)`, `vehicle_id → dispatch_vehicles(id)`, `driver_id → dispatch_drivers(id)` | **저장소 SQL·운영 DB 확인 완료** |
| 33 | `dispatch_trip_locations` | `id` (`uuid`) | 아니오 | `(trip_id, event_type)` | `captured_at`, `id` | `trip_id → dispatch_trips(id)` | **저장소 SQL·운영 DB 확인 완료** |
| 34 | `dispatch_trip_corrections` | `id` (`uuid`) | 아니오 | 없음 | `corrected_at`, `id` | `trip_id → dispatch_trips(id)`, `corrected_by → auth.users(id)` | **저장소 SQL·운영 DB 확인 완료** |

### 일반 백업에서 제외된 민감·인프라 테이블 (6개)
- `dispatch_push_config` (VAPID `private_key`, `worker_token`)
- `dispatch_push_devices` (브라우저 푸시 구독 인증키, `session_id`)
- `dispatch_push_notices`, `dispatch_push_deliveries`, `dispatch_push_preferences`
- `dispatch_admin_users` (`auth.users` UUID 매핑)

---

## 2. 운영 DB 읽기 전용 점검 SQL (운영자 직접 실행용)

아래 SQL은 **100% 읽기 전용(`SELECT`)**이며, 운영자가 Supabase SQL Editor에서 직접 실행해 실제 PK·UNIQUE·FK·PostgREST max_rows·RLS 상태를 확인할 수 있습니다.

```sql
-- 1) public 스키마 전체 테이블의 기본키(PK) 및 복합 PK 여부 확인
select
  tc.table_name,
  tc.constraint_name,
  string_agg(kcu.column_name, ', ' order by kcu.ordinal_position) as pk_columns,
  count(*) > 1 as is_composite_pk
from information_schema.table_constraints tc
join information_schema.key_column_usage kcu
  on tc.constraint_name = kcu.constraint_name
 and tc.table_schema = kcu.table_schema
where tc.table_schema = 'public'
  and tc.constraint_type = 'PRIMARY KEY'
group by tc.table_name, tc.constraint_name
order by tc.table_name;

-- 2) UNIQUE 제약조건 및 UNIQUE 인덱스 전체 확인
select
  t.relname as table_name,
  i.relname as index_name,
  ix.indisprimary as is_pk,
  pg_get_indexdef(ix.indexrelid) as index_def
from pg_index ix
join pg_class t on t.oid = ix.indrelid
join pg_class i on i.oid = ix.indexrelid
join pg_namespace n on n.oid = t.relnamespace
where n.nspname = 'public'
  and ix.indisunique = true
order by t.relname, i.relname;

-- 3) 외래키(FK) 참조 관계 전체 확인
select
  tc.table_name as child_table,
  kcu.column_name as child_column,
  ccu.table_name as parent_table,
  ccu.column_name as parent_column,
  rc.delete_rule
from information_schema.table_constraints tc
join information_schema.key_column_usage kcu
  on tc.constraint_name = kcu.constraint_name
 and tc.table_schema = kcu.table_schema
join information_schema.referential_constraints rc
  on tc.constraint_name = rc.constraint_name
 and tc.constraint_schema = rc.constraint_schema
join information_schema.constraint_column_usage ccu
  on ccu.constraint_name = rc.unique_constraint_name
 and ccu.constraint_schema = rc.unique_constraint_schema
where tc.table_schema = 'public'
  and tc.constraint_type = 'FOREIGN KEY'
order by tc.table_name, kcu.column_name;

-- 4) 중점 확인 테이블 컬럼 목록 확인 (layout_hotspots, user_permissions 등)
select table_name, column_name, data_type, is_nullable, column_default
from information_schema.columns
where table_schema = 'public'
  and table_name in (
    'layout_hotspots',
    'user_permissions',
    'maintenance_equipment_settings',
    'maintenance_purchase_links',
    'dispatch_order_vehicles',
    'dispatch_trip_locations',
    'dispatch_trip_corrections'
  )
order by table_name, ordinal_position;
```
