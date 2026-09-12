# Database Design

Status: Phase 0 design — **remediated 2026-08-30 — not a migration**  
ORM: Prisma in **`apps/api`** (not `packages/database`)  
Database: PostgreSQL 16+

The following is the logical model. Do **not** apply it as a migration in Phase 0. SQL fragments are documentation examples only.

Related: [ADR 0003](./adr/0003-prisma-postgresql.md), [ADR 0006](./adr/0006-money-as-integer-paise.md)

## 1. Cross-cutting rules

| Rule | Decision |
|---|---|
| Primary keys | UUID v7 (time-ordered) preferred; UUID v4 acceptable in V1 |
| Tenant column | Every tenant-owned table has `organization_id` |
| Location column | Every operational table has `location_id` |
| Money | `BIGINT` paise, never `NUMERIC` float or JS `number` money |
| Timestamps | `timestamptz` UTC; names `created_at`, `updated_at` |
| Soft delete | `discarded_at` only where history must remain (menu items, users). Orders and payments are not deleted. |
| Optimistic concurrency | `version` integer on `orders`, `payments`, `menu_items`, `kitchen_tasks` |
| Locale of "today" | Derived from `locations.timezone` |
| Correlation | `correlation_id` TEXT on orders, payments, kitchen_tasks, print_jobs, outbox_events, notifications |
| RLS | `SET LOCAL app.organization_id` on every tenant transaction |

### Timezone strategy

- Database session stays UTC.
- Application converts using `locations.timezone` (IANA).
- Token period and menu "now" use location local date/time.
- Reports group by location local date.

### Prisma notes

- Use `BigInt` for paise. Serialize to string on JSON boundaries if needed.
- Use Prisma interactive transactions for confirm-payment + token + `OrderConfirmed` outbox. **Superseded by Phase 4/5:** kitchen tasks are inserted later by `KitchenProvisioningService`, not in the finalize transaction. See [ADR 0018](./adr/0018-kitchen-provisioning-downstream.md).
- Enable `referentialIntegrity`. Always add `organization_id` to `WHERE` **and** set RLS (`SET LOCAL app.organization_id`). Do not rely on Prisma alone.

## 2. Entity list (adopted)

Kept, changed, or dropped from the brief:

| Proposed | Decision |
|---|---|
| organizations, restaurants, locations | Keep. Hierarchy is Org → Restaurant → Location. |
| users, roles, permissions, user_roles | Keep. Add `role_permissions`. |
| devices | Keep. Signing key stored **encrypted** (`credential_key_ciphertext`), not hashed. |
| menus, menu_schedules, categories, menu_items, item_variants, modifier_groups, modifiers, item_availability | Keep. Add `location_item_prices`, `tax_rates`, `menu_item_modifier_groups`. |
| kitchen_stations, item_station_routes | Keep. |
| orders, order_items, order_item_modifiers, order_status_history | Keep. |
| payments, payment_events, refunds | Keep. |
| tokens | Keep. Add `token_sequences`. |
| kitchen_tasks | Keep. |
| printers, print_jobs | Keep. |
| customers | Keep, optional. |
| notifications | Keep. |
| audit_logs | Keep. |
| outbox_events | Keep. Add `inbox_events` for provider webhook de-dupe. |
| — | Add `location_settings`, `idempotency_keys`, **`provider_accounts`**, **`order_access_tokens`**. |

Dropped as standalone tables:

- `customer_display` — query/projection, not a table
- separate `carts` — drafts live in `orders`

## 3. ER overview

```mermaid
erDiagram
  organizations ||--o{ restaurants : has
  restaurants ||--o{ locations : has
  organizations ||--o{ users : has
  locations ||--o{ devices : has
  locations ||--o{ menus : has
  locations ||--o{ orders : has
  orders ||--o{ order_items : has
  orders ||--o{ payments : has
  orders ||--o| tokens : has
  orders ||--o{ kitchen_tasks : has
  orders ||--o{ print_jobs : has
  locations ||--o{ kitchen_stations : has
  locations ||--o{ token_sequences : has
```

## 4. Table specifications

Convention: `id UUID PK` unless noted.

Tenant ownership is **organization** (and **location** where listed). Isolation queries always include both when present.

---

### 4.1 organizations

**Purpose:** SaaS tenant root.

| Field | Type | Notes |
|---|---|---|
| id | UUID PK | |
| name | TEXT | |
| slug | TEXT | Unique |
| status | TEXT | `ACTIVE`, `SUSPENDED` |
| created_at, updated_at | timestamptz | |

**FKs:** none  
**Indexes:** unique `slug`  
**Uniques:** `slug`

---

### 4.2 restaurants

**Purpose:** Brand under a tenant.

| Field | Type | Notes |
|---|---|---|
| id | UUID PK | |
| organization_id | UUID NN | Tenant |
| name | TEXT | |
| slug | TEXT | Unique per org |
| status | TEXT | |
| created_at, updated_at | timestamptz | |

**FKs:** `organization_id → organizations.id`  
**Indexes:** `(organization_id)`  
**Uniques:** `(organization_id, slug)`

---

### 4.3 locations

**Purpose:** Operating outlet. Token clock, devices, and day's commerce.

| Field | Type | Notes |
|---|---|---|
| id | UUID PK | |
| organization_id | UUID NN | |
| restaurant_id | UUID NN | |
| name | TEXT | |
| slug | TEXT | Unique per restaurant |
| timezone | TEXT | IANA, e.g. `Asia/Kolkata` |
| currency | CHAR(3) | `INR` |
| status | TEXT | `ACTIVE`, `INACTIVE` |
| address_line, city, state, phone | TEXT nullable | Operational, not customer identity |
| created_at, updated_at | timestamptz | |

**FKs:** org, restaurant  
**Indexes:** `(organization_id)`, `(restaurant_id)`  
**Uniques:** `(restaurant_id, slug)`

---

### 4.4 location_settings

**Purpose:** Capabilities and operational config. One row per location.

| Field | Type | Notes |
|---|---|---|
| location_id | UUID PK, FK | |
| organization_id | UUID NN | |
| capabilities | JSONB NN | See capability schema |
| token_reset_policy | TEXT | `DAILY` default |
| token_prefix | TEXT nullable | Usually unused; customer token is numeric |
| order_number_prefix | TEXT | Default `ORD` |
| tax_inclusive | BOOLEAN | Default true |
| draft_order_ttl_seconds | INT | |
| cash_unpaid_ttl_seconds | INT | Auto-cancel unpaid cash |
| voice_locale | TEXT | Default `en-IN` |
| provider_account_id | UUID nullable | FK → `provider_accounts`. Location UPI merchant. Null = inherit org default. |
| updated_at | timestamptz | |

**Uniques:** PK is location  
**Indexes:** GIN on `capabilities` only if querying flags in SQL; usually read whole row.

Capability document (normative keys):

```text
cashEnabled, upiEnabled, receiptPrintingEnabled, kitchenPrintingEnabled,
digitalReceiptEnabled, customerPhoneEnabled, tokenDisplayEnabled,
voiceAnnouncementEnabled, dineInEnabled, takeawayEnabled,
mobileOrderingEnabled, kitchenStationRoutingEnabled
```

Unknown keys are ignored. New keys are additive. The API validates with Zod.

Do **not** store `upiProvider` as a loose string. Provider choice is `provider_account_id` → `provider_accounts.provider`.

---

### 4.4a provider_accounts

**Purpose:** Merchant / PSP configuration per organization (optional per-location override). First-class webhook routing target.

| Field | Type | Notes |
|---|---|---|
| id | UUID PK | Internal |
| public_id | TEXT NN | Opaque URL id for `/webhooks/payments/{public_id}` — not `organization_id` |
| organization_id | UUID NN | Tenant |
| location_id | UUID nullable | Null = org default; set = location override |
| provider | TEXT NN | `MOCK`, `RAZORPAY`, `CASHFREE` |
| external_merchant_id | TEXT NN | PSP merchant / account id |
| secret_ref | TEXT NN | Pointer to vault/env (`vault:…` / `env:RAZORPAY_WHSEC_ABC`). **Not** the secret. |
| status | TEXT | `ACTIVE`, `DISABLED` |
| created_at, updated_at | timestamptz | |

**Uniques:** `public_id`; `(provider, external_merchant_id)`; at most one org-default per `(organization_id, provider)` where `location_id IS NULL`.  
**Indexes:** `(organization_id)`, `(location_id)`  
**RLS:** tenant-owned (`organization_id`).

If both org default and location override exist, Checkout uses the location’s `provider_account_id` when set.

---

### 4.5 users

**Purpose:** Staff and owners. Not kiosk customers.

| Field | Type | Notes |
|---|---|---|
| id | UUID PK | |
| organization_id | UUID NN | |
| email | CITEXT | |
| password_hash | TEXT | |
| name | TEXT | |
| status | TEXT | `ACTIVE`, `DISABLED` |
| discarded_at | timestamptz nullable | |
| created_at, updated_at | timestamptz | |

**Uniques:** `(organization_id, email)`  
**Indexes:** `(organization_id, status)`

---

### 4.6 roles, permissions, role_permissions, user_roles

**roles:** `id`, `organization_id` nullable (null = system role), `code` (`OWNER`, `MANAGER`, `CASHIER`, `KITCHEN`, `VIEWER`), `name`

**permissions:** `id`, `code` (`menu.write`, `payment.cash_confirm`, `order.refund`, …)

**role_permissions:** `(role_id, permission_id)` PK

**user_roles**

| Field | Type | Notes |
|---|---|---|
| id | UUID PK | |
| organization_id | UUID NN | |
| user_id | UUID NN | |
| role_id | UUID NN | |
| scope_type | TEXT | `ORGANIZATION`, `RESTAURANT`, `LOCATION` |
| scope_id | UUID NN | Matches scope_type |

**Uniques:** `(user_id, role_id, scope_type, scope_id)`  
**Indexes:** `(organization_id, user_id)`

---

### 4.7 devices

**Purpose:** Registered kiosk, KDS, TV, cashier browser, printer agent.

| Field | Type | Notes |
|---|---|---|
| id | UUID PK | Public device id |
| organization_id | UUID NN | |
| location_id | UUID NN | |
| type | TEXT | `KIOSK`, `KITCHEN_DISPLAY`, `TOKEN_DISPLAY`, `CASHIER`, `PRINTER_AGENT`, `ADMIN` |
| name | TEXT | |
| status | TEXT | `PENDING`, `ACTIVE`, `REVOKED`, `OFFLINE` |
| credential_key_ciphertext | BYTEA / TEXT NN | AES-GCM (or equivalent) ciphertext of the HMAC signing key. **Not** a password hash. |
| credential_key_version | TEXT NN | Platform KEK version used to encrypt |
| credential_key_id | TEXT NN | Device-key generation; increments on rotate |
| config | JSONB | Station filter, printer binding, orientation |
| app_version | TEXT nullable | |
| last_seen_at | timestamptz nullable | |
| created_at, updated_at | timestamptz | |

**Indexes:** `(location_id, type)`, `(organization_id)`  
**Uniques:** none required beyond PK. Pairing codes are ephemeral and not stored after activation.

There is **no** `credential_hash`. Staff passwords use Argon2 on `users.password_hash`. Device HMAC keys are reversible only via KEK unwrap.

---

### 4.8 customers

**Purpose:** Optional identity. Never required.

| Field | Type | Notes |
|---|---|---|
| id | UUID PK | |
| organization_id | UUID NN | |
| location_id | UUID nullable | First-seen location |
| phone | TEXT nullable | E.164 if present |
| name | TEXT nullable | |
| created_at | timestamptz | |

**Uniques:** `(organization_id, phone)` where phone is not null  
**Indexes:** `(organization_id, phone)`

---

### 4.9 tax_rates

**Purpose:** Location tax definitions for snapshots and reports.

| Field | Type | Notes |
|---|---|---|
| id | UUID PK | |
| organization_id, location_id | UUID NN | |
| code | TEXT | `GST_5`, `GST_12`, … |
| name | TEXT | |
| rate_bps | INT | Basis points, 500 = 5% |
| inclusive | BOOLEAN | |

**Uniques:** `(location_id, code)`

---

### 4.10 menus

**Purpose:** A published catalog for a location (V1: one active menu per location is enough; multiple allowed).

| Field | Type | Notes |
|---|---|---|
| id | UUID PK | |
| organization_id, location_id | UUID NN | |
| name | TEXT | |
| status | TEXT | `DRAFT`, `PUBLISHED`, `ARCHIVED` |
| published_at | timestamptz nullable | |
| version | INT | Increment on publish |

**Indexes:** `(location_id, status)`

---

### 4.11 menu_schedules

**Purpose:** When a menu or category is sellable.

| Field | Type | Notes |
|---|---|---|
| id | UUID PK | |
| organization_id, location_id | UUID NN | |
| menu_id | UUID NN | |
| category_id | UUID nullable | Null = whole menu |
| name | TEXT | Breakfast, Lunch, … |
| days_of_week | INT[] | 0–6, location-local |
| start_time | TIME | Local clock |
| end_time | TIME | Local clock; may wrap midnight with `wraps_next_day` |
| wraps_next_day | BOOLEAN | |
| is_active | BOOLEAN | |

**Indexes:** `(menu_id)`, `(location_id)`

---

### 4.12 categories

| Field | Type | Notes |
|---|---|---|
| id | UUID PK | |
| organization_id, location_id, menu_id | UUID NN | |
| name | TEXT | |
| sort_order | INT | |
| is_hidden | BOOLEAN | |

**Indexes:** `(menu_id, sort_order)`

---

### 4.13 menu_items

| Field | Type | Notes |
|---|---|---|
| id | UUID PK | |
| organization_id, location_id, menu_id, category_id | UUID NN | |
| name | TEXT | |
| description | TEXT nullable | |
| image_url | TEXT nullable | |
| base_price_paise | BIGINT NN | |
| tax_rate_id | UUID nullable | |
| is_hidden | BOOLEAN | |
| is_sold_out | BOOLEAN | Fast path; also mirrored in item_availability |
| has_variants | BOOLEAN | |
| sort_order | INT | |
| discarded_at | timestamptz nullable | |
| version | INT | |

**Indexes:** `(menu_id, discarded_at)`, `(location_id, is_sold_out)`

---

### 4.14 item_variants

| Field | Type | Notes |
|---|---|---|
| id | UUID PK | |
| organization_id, menu_item_id | UUID NN | |
| name | TEXT | Regular / Jumbo |
| price_paise | BIGINT NN | Absolute price, not a delta (clearer for tiffin) |
| is_available | BOOLEAN | |
| sort_order | INT | |

**Uniques:** `(menu_item_id, name)`

---

### 4.15 modifier_groups, modifiers, menu_item_modifier_groups

**modifier_groups:** location/org, name, `min_select`, `max_select`, `required`

**modifiers:** group_id, name, `price_delta_paise` (can be 0 or extra), `is_available`

**menu_item_modifier_groups:** `(menu_item_id, modifier_group_id)`, sort_order

---

### 4.16 item_availability

**Purpose:** Explicit availability events and overrides (sold out until time, 86'd for the day).

| Field | Type | Notes |
|---|---|---|
| id | UUID PK | |
| organization_id, location_id | UUID NN | |
| menu_item_id | UUID NN | |
| variant_id | UUID nullable | |
| state | TEXT | `AVAILABLE`, `SOLD_OUT`, `HIDDEN` |
| starts_at, ends_at | timestamptz nullable | |
| reason | TEXT nullable | |
| changed_by_user_id | UUID nullable | |

**Indexes:** `(location_id, menu_item_id, starts_at)`

Prefer this table for history; `menu_items.is_sold_out` is a denormalized current flag updated in the same transaction.

---

### 4.17 location_item_prices

**Purpose:** Location-specific price override if a brand catalog is shared later. Useful even in V1 for happy-hour style overrides.

| Field | Type | Notes |
|---|---|---|
| id | UUID PK | |
| organization_id, location_id, menu_item_id | UUID NN | |
| variant_id | UUID nullable | |
| price_paise | BIGINT NN | |
| starts_at, ends_at | timestamptz nullable | |

**Uniques:** `(location_id, menu_item_id, variant_id)` where variant may be null (use a sentinel unique index)

---

### 4.18 kitchen_stations

| Field | Type | Notes |
|---|---|---|
| id | UUID PK | |
| organization_id, location_id | UUID NN | |
| code | TEXT | `IDLI`, `DOSA`, `FRY`, `BEVERAGE`, `PACKING` |
| name | TEXT | |
| sort_order | INT | |
| is_active | BOOLEAN | |
| is_required_for_ready | BOOLEAN | PACKING often true |

**Uniques:** `(location_id, code)`

---

### 4.19 item_station_routes

| Field | Type | Notes |
|---|---|---|
| id | UUID PK | |
| organization_id, location_id | UUID NN | |
| menu_item_id | UUID NN | |
| kitchen_station_id | UUID NN | |
| priority | INT | |

**Uniques:** `(menu_item_id, kitchen_station_id)`

An item may route to multiple stations. If routing capability is off, all items go to a default `MAIN` station.

---

### 4.20 orders

**Purpose:** Commercial document and lifecycle root.

| Field | Type | Notes |
|---|---|---|
| id | UUID PK | Internal |
| organization_id, location_id | UUID NN | |
| order_number | TEXT NN | Public |
| channel | TEXT NN | `KIOSK`, `CUSTOMER_MOBILE`, `CASHIER`, … |
| fulfillment_type | TEXT | `DINE_IN`, `TAKEAWAY` |
| status | TEXT NN | See order-lifecycle |
| customer_id | UUID nullable | |
| device_id | UUID nullable | Origin device |
| placed_by_user_id | UUID nullable | Cashier-placed |
| guest_phone | TEXT nullable | Optional, denormalized |
| subtotal_paise, tax_paise, total_paise | BIGINT NN | Snapshots; see money rounding |
| notes | TEXT nullable | |
| version | INT NN | |
| ordering_session_id | UUID NN | Correlation for kiosk/mobile session; not a secret |
| correlation_id | TEXT nullable | Threaded from place / webhook |
| placed_at, confirmed_at, ready_at, completed_at, cancelled_at | timestamptz nullable | `confirmed_at` set once; used to forbid recook after paid cancel |
| cancel_reason | TEXT nullable | |
| created_at, updated_at | timestamptz | |

**FKs:** org, location, customer, device, user  
**Uniques:** `(location_id, order_number)`  
**Indexes:** `(location_id, status, created_at DESC)`, `(location_id, placed_at DESC)`, `(organization_id, created_at DESC)`, `(ordering_session_id)`  
**Partial:** `(location_id, created_at DESC) WHERE status IN ('READY','COMPLETED')` for token board  

HTTP place-order idempotency lives in `idempotency_keys`, **not** a second unique on `orders`.

`order_number` format: `{prefix}-{yyyyMMdd}-{seq}` using location-local date. Sequence is independent of token sequence.

---

### 4.21 order_items

| Field | Type | Notes |
|---|---|---|
| id | UUID PK | |
| organization_id, location_id, order_id | UUID NN | |
| menu_item_id | UUID NN | Historical reference |
| variant_id | UUID nullable | |
| name_snapshot | TEXT NN | |
| variant_name_snapshot | TEXT nullable | |
| quantity | INT NN | > 0 |
| unit_price_paise | BIGINT NN | After variant, before modifiers |
| tax_paise | BIGINT NN | |
| line_total_paise | BIGINT NN | |
| kitchen_station_ids_snapshot | UUID[] | Routing at confirm time |

**Indexes:** `(order_id)`

---

### 4.22 order_item_modifiers

| Field | Type | Notes |
|---|---|---|
| id | UUID PK | |
| organization_id, order_item_id | UUID NN | |
| modifier_id | UUID nullable | |
| name_snapshot | TEXT | |
| price_delta_paise | BIGINT | |
| quantity | INT | Default 1 |

**Indexes:** `(order_item_id)`

---

### 4.23 order_status_history

| Field | Type | Notes |
|---|---|---|
| id | UUID PK | |
| organization_id, location_id, order_id | UUID NN | |
| from_status | TEXT nullable | |
| to_status | TEXT NN | |
| actor_type | TEXT | `CUSTOMER`, `STAFF`, `DEVICE`, `SYSTEM`, `PROVIDER` |
| actor_id | UUID nullable | |
| reason | TEXT nullable | |
| created_at | timestamptz | |

**Indexes:** `(order_id, created_at)`

---

### 4.24 payments

**Purpose:** One payment attempt.

| Field | Type | Notes |
|---|---|---|
| id | UUID PK | |
| organization_id, location_id, order_id | UUID NN | |
| method | TEXT | `UPI`, `CASH`, `OTHER` |
| provider | TEXT | `MOCK`, `RAZORPAY`, `CASHFREE`, `MANUAL` |
| status | TEXT | Includes `SUCCEEDED_DUPLICATE` — see payment-architecture |
| amount_paise | BIGINT NN | |
| currency | CHAR(3) | |
| provider_account_id | UUID nullable | FK; required for UPI |
| provider_payment_id | TEXT nullable | |
| provider_order_id | TEXT nullable | |
| idempotency_key | TEXT NN | Server-generated per attempt (same as provider create idempotency) |
| correlation_id | TEXT nullable | |
| failure_code, failure_message | TEXT nullable | |
| confirmed_at | timestamptz nullable | |
| confirmed_by_user_id | UUID nullable | Cash |
| version | INT | |
| created_at, updated_at | timestamptz | |

**Uniques:** `idempotency_key`  
**Partial unique (PSP identity — account-scoped):**  
`(provider_account_id, provider_payment_id) WHERE provider_payment_id IS NOT NULL`  
Do **not** unique on `(provider, provider_payment_id)` alone. Two merchant accounts may receive the same PSP payment id string.  
Optional: `(provider_account_id, provider_order_id) WHERE provider_order_id IS NOT NULL`.  
**Partial uniques (required):**  
- `(order_id) WHERE status = 'SUCCEEDED'` — one winning capture  
- `(order_id) WHERE status IN ('CREATED','PENDING')` — one live attempt  
**Indexes:** `(order_id)`, `(location_id, status, created_at)`, `(provider_account_id)`

Webhook and reconcile **lookup** is `(provider_account_id, provider_payment_id)`, never payment id globally.

---

### 4.25 payment_events

**Purpose:** Immutable provider/cashier observations.

| Field | Type | Notes |
|---|---|---|
| id | UUID PK | |
| organization_id, payment_id | UUID NN | |
| source | TEXT | `WEBHOOK`, `POLL`, `CASHIER`, `SYSTEM` |
| provider_event_id | TEXT nullable | |
| type | TEXT | |
| payload_hash | TEXT | Do not store raw card/UPI secrets; store sanitized JSON |
| raw_sanitized_json | JSONB | |
| created_at | timestamptz | |

No unique on `provider_event_id` here. Dedup is `inbox_events` only.

---

### 4.26 refunds

| Field | Type | Notes |
|---|---|---|
| id | UUID PK | |
| organization_id, location_id, payment_id, order_id | UUID NN | |
| provider_account_id | UUID nullable | Required when `provider` is a PSP (`RAZORPAY`, `CASHFREE`); null for `MANUAL` cash refunds |
| provider | TEXT NN | Same family as payments (`RAZORPAY`, `CASHFREE`, `MANUAL`) |
| amount_paise | BIGINT NN | |
| status | TEXT | `PENDING`, `SUCCEEDED`, `FAILED` |
| provider_refund_id | TEXT nullable | |
| reason | TEXT | |
| created_by_user_id | UUID NN | |
| created_at | timestamptz | |

**Uniques:** `(provider_account_id, provider_refund_id) WHERE provider_refund_id IS NOT NULL`  
**Indexes:** `(order_id)`, `(payment_id)`

---

### 4.27 token_sequences

**Purpose:** Concurrency-safe counter.

| Field | Type | Notes |
|---|---|---|
| location_id | UUID | Part of PK |
| organization_id | UUID NN | |
| period_key | TEXT | e.g. `2026-08-30` local date |
| last_value | INT NN | |
| updated_at | timestamptz | |

**PK:** `(location_id, period_key)`  

Allocation (documentation SQL, not a migration):

```sql
-- DOCUMENTATION EXAMPLE ONLY — NOT A PHASE 0 MIGRATION
INSERT INTO token_sequences (location_id, organization_id, period_key, last_value)
VALUES ($1, $2, $3, 1)
ON CONFLICT (location_id, period_key)
DO UPDATE SET last_value = token_sequences.last_value + 1, updated_at = now()
RETURNING last_value;
```

---

### 4.28 tokens

**Purpose:** Customer-facing number bound to one order.

| Field | Type | Notes |
|---|---|---|
| id | UUID PK | |
| organization_id, location_id, order_id | UUID NN | |
| token_number | INT NN | |
| period_key | TEXT NN | |
| allocated_at | timestamptz | |

**Uniques:** `(location_id, period_key, token_number)`  
**Uniques:** `(order_id)` — one token per order  
**Indexes:** `(location_id, period_key, token_number)`

---

### 4.29 kitchen_tasks

| Field | Type | Notes |
|---|---|---|
| id | UUID PK | |
| organization_id, location_id, order_id | UUID NN | |
| kitchen_station_id | UUID NN | |
| status | TEXT | `NEW`, `ACCEPTED`, `PREPARING`, `READY`, `COMPLETED`, `CANCELLED` |
| close_reason | TEXT nullable | `FULFILLED` only when COMPLETED; null on CANCELLED |
| item_summary | JSONB | Names + qty for that station |
| version | INT NN | Optimistic concurrency |
| correlation_id | TEXT nullable | |
| accepted_at, ready_at, completed_at | timestamptz nullable | |
| bumped_by_user_id | UUID nullable | |

**Uniques:** `(order_id, kitchen_station_id)` — idempotent task creation  
**Indexes:** `(location_id, kitchen_station_id, status)`, `(order_id)`

---

### 4.30 printers

| Field | Type | Notes |
|---|---|---|
| id | UUID PK | |
| organization_id, location_id | UUID NN | |
| name | TEXT | |
| role | TEXT | `RECEIPT`, `KOT`, `BOTH` |
| adapter_type | TEXT | `ESC_POS_LAN`, `ESC_POS_USB`, `BLUETOOTH`, `LOCAL_AGENT`, `MOCK` |
| connection_config | JSONB | Host/port/agent device id — no secrets in logs |
| is_active | BOOLEAN | |
| kitchen_station_id | UUID nullable | KOT routing |

**Indexes:** `(location_id, role)`

---

### 4.31 print_jobs

| Field | Type | Notes |
|---|---|---|
| id | UUID PK | |
| organization_id, location_id | UUID NN | |
| printer_id | UUID nullable | May assign later |
| order_id | UUID nullable | |
| job_type | TEXT | `CUSTOMER_RECEIPT`, `KITCHEN_KOT`, `REPRINT_RECEIPT`, `REPRINT_KOT` |
| status | TEXT | `QUEUED`, `CLAIMED`, `PRINTING`, `COMPLETED`, `FAILED`, `CANCELLED` |
| idempotency_key | TEXT NN | e.g. `receipt:{orderId}` or `reprint:{orderId}:{n}` |
| payload | JSONB | Rendered lines / template data |
| attempt_count | INT | |
| next_attempt_at | timestamptz | |
| last_error | TEXT nullable | |
| claimed_by_device_id | UUID nullable | |
| reprint_of_job_id | UUID nullable | |
| correlation_id | TEXT nullable | |
| created_at, updated_at, completed_at | timestamptz | |

**Uniques:** `idempotency_key`  
**Indexes:** `(location_id, status, next_attempt_at)`, `(order_id)`

Print **row** insert is durable intent inside finalize. Device I/O is after commit.

---

### 4.32 notifications

| Field | Type | Notes |
|---|---|---|
| id | UUID PK | |
| organization_id, location_id | UUID NN | |
| order_id | UUID nullable | |
| channel | TEXT | `SMS`, `WHATSAPP`, `PUSH`, `EMAIL` |
| destination | TEXT | Phone/email tokenized if needed |
| template | TEXT | `ORDER_TOKEN`, `ORDER_READY` |
| status | TEXT | `QUEUED`, `SENT`, `FAILED`, `SKIPPED` |
| provider | TEXT | |
| idempotency_key | TEXT NN | Required for user-visible sends (`ORDER_TOKEN`, `ORDER_READY`) |
| correlation_id | TEXT nullable | |
| last_error | TEXT nullable | |
| created_at | timestamptz | |

**Uniques:** `idempotency_key`  
**Indexes:** `(order_id, template)`

---

### 4.33 outbox_events

**Purpose:** Reliable publication after commit.

| Field | Type | Notes |
|---|---|---|
| id | UUID PK | Also used as eventId |
| organization_id | UUID NN | |
| location_id | UUID nullable | |
| aggregate_type | TEXT | |
| aggregate_id | UUID | |
| event_type | TEXT | |
| payload | JSONB | |
| correlation_id | TEXT nullable | |
| created_at | timestamptz | |
| available_at | timestamptz | |
| claimed_at | timestamptz nullable | |
| claimed_by | TEXT nullable | Worker instance id |
| claim_until | timestamptz nullable | Heartbeat / timeout |
| processed_at | timestamptz nullable | |
| attempt_count | INT NN default 0 | |
| last_error | TEXT nullable | |

**Indexes:** partial `(available_at) WHERE processed_at IS NULL`  
**Claim:** `SELECT … WHERE processed_at IS NULL AND (claim_until IS NULL OR claim_until < now()) AND available_at <= now() ORDER BY available_at FOR UPDATE SKIP LOCKED LIMIT n` then set `claimed_at`, `claim_until`, `claimed_by`. Crash: `claim_until` expires, another worker takes it. At-least-once; handlers idempotent.

---

### 4.34 inbox_events

**Purpose:** Provider webhook / external message de-duplication.

| Field | Type | Notes |
|---|---|---|
| id | UUID PK | |
| organization_id | UUID NN | Set once payment/account resolved; RLS |
| provider_account_id | UUID NN | |
| provider | TEXT NN | |
| provider_event_id | TEXT NN | Deterministic `NormalizedPaymentEvent.eventId` |
| received_at | timestamptz | |
| payload_hash | TEXT | |

**Uniques:** `(provider_account_id, provider_event_id)`  
**Indexes:** `(organization_id)`, `(provider_account_id)`

Do **not** unique on `(provider, provider_event_id)` alone. Account A and account B may both see event `123`. Native provider event ids are stored as `provider_event_id` as received; uniqueness is always account-scoped.

Inbox insert is **in the finalize transaction**. Unique violation does not imply HTTP 200 until payment/order finalized state is verified.

---

### 4.35 idempotency_keys

**Purpose:** Client retries for POST /place, /pay, cashier confirm.

| Field | Type | Notes |
|---|---|---|
| id | UUID PK | |
| organization_id, location_id | UUID NN | |
| actor_key | TEXT | device or user id |
| key | TEXT | Client header |
| request_hash | TEXT | |
| response_status | INT | |
| response_body | JSONB | |
| created_at, expires_at | timestamptz | |

**Uniques:** `(location_id, actor_key, key)`

This is the **only** HTTP idempotency store (place, pay-retry, cashier confirm). Do not also unique `orders` on a client key.

---

### 4.35a order_access_tokens

**Purpose:** Opaque customer capability for one order (shared-kiosk safe).

| Field | Type | Notes |
|---|---|---|
| id | UUID PK | |
| organization_id, location_id, order_id | UUID NN | |
| token_hash | TEXT NN | Store hash only |
| ordering_session_id | UUID NN | |
| expires_at | timestamptz NN | |
| revoked_at | timestamptz nullable | |
| created_at | timestamptz | |

**Uniques:** `token_hash`  
**Indexes:** `(order_id)`, `(expires_at)`

---

### 4.36 audit_logs

| Field | Type | Notes |
|---|---|---|
| id | UUID PK | |
| organization_id | UUID NN | |
| location_id | UUID nullable | |
| actor_type, actor_id | TEXT / UUID | |
| action | TEXT | `PRICE_CHANGE`, `AVAILABILITY_CHANGE`, `CASH_CONFIRM`, `REFUND`, `CANCEL`, `REPRINT`, `MANUAL_OVERRIDE`, `CONFIG_CHANGE`, … |
| entity_type, entity_id | TEXT / UUID | |
| before_json, after_json | JSONB nullable | Redact secrets |
| request_id | TEXT nullable | |
| created_at | timestamptz | |

**Indexes:** `(organization_id, created_at DESC)`, `(entity_type, entity_id)`, `(location_id, action, created_at)`

Never update or delete audit rows from application code.

---

### 4.37 order_number_sequences

Same pattern as `token_sequences`:

**PK:** `(location_id, period_key)`  
**Fields:** `last_value`, `organization_id`

Used only for `ORD-YYYYMMDD-#####`. Independent of tokens so cancelled drafts do not burn customer tokens.

## 5. Important constraints and concurrency guarantees

These are **database** invariants. Application code must still check them; do not rely on app-only guards for money.

| Constraint | Protects |
|---|---|
| `tokens.order_id` unique | One token per order |
| `tokens (location_id, period_key, token_number)` unique | Unique customer number per location reset period |
| `payments (order_id) WHERE status = 'SUCCEEDED'` unique | One winning capture per order |
| `payments (order_id) WHERE status IN ('CREATED','PENDING')` unique | One live payment attempt per order |
| `payments (provider_account_id, provider_payment_id) WHERE provider_payment_id IS NOT NULL` unique | One row per **merchant account** payment reference |
| `inbox_events (provider_account_id, provider_event_id)` unique | One processed event per **merchant account** |
| `refunds (provider_account_id, provider_refund_id) WHERE provider_refund_id IS NOT NULL` unique | One refund ref per account |
| `print_jobs.idempotency_key` unique | One initial receipt/KOT intent; reprints use new keys |
| `kitchen_tasks (order_id, kitchen_station_id)` unique | One task per station per order |
| `idempotency_keys (location_id, actor_key, key)` unique | Place / confirm HTTP retries |
| `orders (location_id, order_number)` unique | Staff search |
| `provider_accounts.public_id` unique | Webhook routing |
| `provider_accounts (provider, external_merchant_id)` unique | Merchant identity |
| `order_access_tokens.token_hash` unique | Customer capability |
| Money as `BIGINT` paise | Float rounding |
| `notifications.idempotency_key` unique + NOT NULL | Exactly-once *intent* for user-visible sends |

Token allocation concurrency: `token_sequences` upsert row lock (see [token-design.md](./token-design.md)).  
Finalize vs expiry: `SELECT … FOR UPDATE` on the same order and payment rows.  
Outbox: `FOR UPDATE SKIP LOCKED` + `claim_until`.

## 5a. Row Level Security (H9)

**Boundary:** RLS is **organization-level**. Location isolation is application `canAccessLocation` + `WHERE location_id = ctx.locationId` for operational queries. Location-level RLS is not used in V1 (staff often need multi-location org reports).

```sql
-- DOCUMENTATION EXAMPLE ONLY — NOT A PHASE 0 MIGRATION
ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders FORCE ROW LEVEL SECURITY;

CREATE POLICY orders_tenant ON orders
  USING (organization_id = current_setting('app.organization_id')::uuid)
  WITH CHECK (organization_id = current_setting('app.organization_id')::uuid);
```

Every request/worker transaction that touches tenant data:

```sql
SELECT set_config('app.organization_id', $orgId, true); -- SET LOCAL
```

**Tenant-owned (RLS on):** organizations’ children — restaurants, locations, location_settings, users, user_roles, devices, customers, menus and catalog, stations, routes, orders and children, payments, refunds, tokens, sequences, kitchen_tasks, printers, print_jobs, notifications, outbox_events, inbox_events, idempotency_keys, order_access_tokens, audit_logs, provider_accounts, tax_rates.

**Global / no org RLS:** `permissions` and system `roles` (null org), platform-admin break-glass role that `SET LOCAL` to the target org or uses a documented bypass role after audit.

**Webhook:** resolve `provider_accounts` by `public_id` (the lookup of public_id may use a narrow security definer function or SET LOCAL after the account row is read in a bootstrap query). Then `SET LOCAL` to `account.organization_id` before payment/order access.

**Break-glass:** platform operator role, audited, still sets a single `app.organization_id` per query — never “all tenants” in app queries except explicit internal ops tables.

**Tests:** Postgres-level — session with org A cannot `SELECT` org B orders even with raw SQL. API-level isolation tests remain mandatory.

**Phase 1:** ship RLS with the first tenant tables, not as a later retrofit.

## 5b. Money / GST rounding (M2)

- All money is `BIGINT` paise. Never JS `number` for money.
- V1 default: **tax inclusive** display.
- Per line: allocate tax with **half-up to paise**.
- `order.tax_paise` = sum of line `tax_paise`.
- `order.total_paise` = sum of line `line_total_paise` (which already include tax when inclusive).
- Do not recompute tax on the order total and force-adjust a random line except a documented remainder-on-last-line rule if inclusive split requires it. Prefer remainder on the last line.
- Currency `INR` only.

## 5c. Retention (M15)

Deferred. When row counts hurt (many locations × years): partition `orders`, `audit_logs`, `outbox_events` by time. Do not shard by location in V1. Outbox processed rows may be archived after N days.

## 6. What not to store

- Provider webhook secrets or raw card data
- Device HMAC signing-key **plaintext** (only `credential_key_ciphertext` at rest)
- Customer passwords (customers have none)
- Floating-point prices
- Frontend-only "payment success"

## 7. Migrations

Phase 0 does **not** add Prisma schema or SQL migrations. Phase 1 introduces the Prisma schema **inside `apps/api`** and versioned migrations after architecture approval. There is no `packages/database`.
