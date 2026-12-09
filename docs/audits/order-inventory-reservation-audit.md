# Order, Inventory, and Reservation Architecture Audit

Audit scope: repository inspection only. No application code, schema, migration, test, configuration, database, or Redis data was changed. Findings marked “verified” are supported directly by the inspected implementation; runtime-only items are called out explicitly.

## 1. Executive Summary

### Overall assessment

The backend has a PostgreSQL-backed, order-associated reservation mechanism, but it is not a complete time-bound reservation system. `ProductVariant.stock` is the physical stock counter and `ProductVariant.reserved` is a denormalized reservation counter. `Reservation` rows record active, consumed, or released quantities.

The implementation is **not safe against overselling**. Both customer and admin order creation use a conditional update requiring `stock >= quantity`, then increment `reserved`; they do not require `stock - reserved >= quantity`. Consequently, multiple orders can reserve more units than the available stock, including sequential reservations after earlier reservations have consumed the available quantity.

There is no reservation expiration timestamp, Redis reservation key, expiration index, release worker, queue, or timeout handling. Unpaid orders can retain `ACTIVE` reservations indefinitely unless an administrator or customer cancellation path releases them. Payment success, failure, void, and refund operations do not consume or release reservations; consumption is tied to the admin order transition to `DONE`.

The strongest consistency boundary is the PostgreSQL transaction around each individual order/status/inventory operation. However, stale reads, non-conditional status updates, missing idempotency constraints, and the stock/reserved predicate defect leave important race conditions unresolved.

### Principal findings

| Severity | Finding | Status |
|---|---|---|
| Critical | Reservation capacity checks ignore existing `reserved` quantity | Verified |
| High | No reservation expiration or automatic release lifecycle | Verified |
| High | Payment lifecycle is disconnected from reservation lifecycle | Verified |
| High | Payment/refund operations lack durable idempotency protection | Verified |
| High | Reservation counter and reservation rows can drift under concurrent/repeated state changes | Verified risk; runtime race frequency needs load testing |
| Medium | Database has no check constraints for non-negative stock, reserved, or quantities | Verified |
| Medium | Customer cancellation lookup does not scope the order to the authenticated user | Verified from service call chain |
| Low | Cart availability can expose zero/negative effective availability when `reserved >= stock` | Verified |

## 2. Current Architecture Overview

```text
Client cart payload
    -> common cart route/controller
    -> CartService.listCartItems()
    -> PostgreSQL ProductVariant.stock/reserved (read only)

Customer/admin order request
    -> order controller/route
    -> OrderService.placeOrder() or AdminOrderService.createOrder()
    -> PostgreSQL transaction:
         Order + OrderItem rows
         ProductVariant.reserved increment
         Reservation(ACTIVE) rows

Admin status change
    -> AdminOrderService.updateOrder()
    -> PostgreSQL transaction:
         DONE: stock decrement + reserved decrement + Inventory(SALE)
         REJECTED/CANCELLED: reservation RELEASED + reserved decrement

Admin payment/refund
    -> payment/refund service
    -> Payment/Refund/Transaction + Order.paymentStatus only
    -> no reservation or stock transition

Redis
    -> auth/session and OTP/cache concerns only
    -> no inventory or reservation keys observed
```

Relevant entry points are `src/routes/v1/common/order/index.ts`, `src/routes/v1/admin/order/index.ts`, `src/routes/v1/admin/payment/index.ts`, `src/routes/v1/admin/refund/index.ts`, and their controllers under `src/controllers/common` and `src/controllers/admin`.

The application starts cron jobs from `src/app.ts` through `src/jobs/index.ts`. The registered jobs are maintenance mode handling and a daily seeder; neither is an inventory reservation worker.

## 3. Inventory Management Implementation

### Source of truth and representation

**Severity: Medium — verified.**

Evidence: `prisma/schema.prisma:31-54`, model `ProductVariant`.

- `ProductVariant.stock` is the current physical stock quantity.
- `ProductVariant.reserved` is the current denormalized quantity held by active reservations.
- Effective sellable stock is intended to be `stock - reserved`, as shown by `src/services/cart/cart.service.ts:53-84`, but this relation is not enforced by a database constraint.
- Inventory history is stored in `Inventory` rows (`prisma/schema.prisma:56-78`) with type, quantity, and cost fields. The ledger is not itself used as the live stock source.
- Inventory is managed at the product-variant level, not only at the parent product level. `ProductVariant.productId` links the variant to `Product`.

### Stock increases and decreases

**Severity: Medium — verified.**

Evidence: `src/services/inventory/admin.service.ts:159-249`.

- Purchases, incoming adjustments, and customer returns increase `ProductVariant.stock`.
- Outgoing inventory operations decrease stock after an explicit available-stock check in the admin inventory service.
- Admin order completion (`AdminOrderService.updateOrder`, `src/services/order/admin.service.ts:612-683`) decrements both `stock` and `reserved` and creates an `InventoryType.SALE` ledger row.
- Creating an order does not reduce physical stock; it increments `reserved` and creates an active `Reservation`.
- Customer/admin cancellation or rejection decrements `reserved`, but does not increase stock because stock was not deducted at reservation time.
- Refund and payment void operations do not restore stock or reservation quantities (`src/services/refund/admin.service.ts`, `src/services/payment/admin.service.ts`).

### Transactions and atomicity

**Severity: Medium — partially protected.**

Evidence: `src/services/order/order.service.ts:268-355`, `src/services/order/admin.service.ts:268-355`, `src/services/order/admin.service.ts:506-753`, and `src/services/inventory/admin.service.ts:140-250`.

- Order creation, reservation creation, and the reservation counter increment are in one PostgreSQL transaction. Failure in the loop rolls back the order and earlier reservation changes in that transaction.
- Admin status transitions and their stock/reservation changes are in one PostgreSQL transaction.
- Manual inventory adjustment and its ledger/financial transaction are in one PostgreSQL transaction.
- The transaction boundaries do not make the business predicates correct. In particular, the reservation predicate checks `stock`, not `stock - reserved`.
- Manual inventory adjustment calculates `newStock` and `newTotalCost` from a prior read and writes absolute values (`src/services/inventory/admin.service.ts:168-249`), rather than using a conditional atomic update. Concurrent adjustments can therefore produce lost updates or stale cost calculations.

### Overselling and negative values

**Severity: Critical — verified design defect.**

Evidence: `src/services/order/order.service.ts:301-317` and `src/services/order/admin.service.ts:325-351`.

Both paths execute a predicate equivalent to:

```text
WHERE id = variantId AND stock >= requestedQuantity
SET reserved = reserved + requestedQuantity
```

They do not include `reserved + requestedQuantity <= stock`, nor do they calculate availability under a row lock. If stock is 1 and an earlier active reservation already has `reserved = 1`, another order for quantity 1 can still pass `stock >= 1` and raise `reserved` to 2. Two concurrent requests can also both pass the same physical-stock predicate.

There are no PostgreSQL check constraints in `prisma/schema.prisma` requiring `stock >= 0`, `reserved >= 0`, or `quantity > 0`. The normal admin inventory path checks before decrementing, but other update paths and race conditions are not database-protected.

## 4. Current Reservation Implementation

### What exists

**Severity: Medium — verified.**

`Reservation` is a PostgreSQL model (`prisma/schema.prisma:90-107`) with `productVariantId`, optional `orderId`, `quantity`, and `ReservationStatus` (`ACTIVE`, `CONSUMED`, `RELEASED`). There is no `expiresAt`, timeout state, owner token, idempotency key, or unique active-reservation constraint.

Customer and admin order creation create `ACTIVE` rows and increment `ProductVariant.reserved`. Admin order completion consumes reservations; rejection/cancellation releases them. Admin order-item edits delete active reservation rows and decrement the counter before creating replacement rows (`src/services/order/admin.service.ts:525-610`).

### What is missing

**Severity: High — verified.**

There is no automatic reservation expiration. A complete reservation system would require at least an expiration policy and a reliable release mechanism. The current schema has no expiration field, and the codebase has no reservation worker, queue, sorted-set index, or scheduled cleanup.

Unpaid or payment-failed orders therefore continue holding `ACTIVE` reservations until an explicit status operation releases them. This can permanently reduce effective availability if no operator or user cancellation occurs.

## 5. Complete Order Lifecycle

| Stage | Trigger and implementation | Storage/effect | Assessment |
|---|---|---|---|
| Add to cart | `CartService.listCartItems()` reads the client payload and fetches active variants | PostgreSQL read; no cart/reservation write | Implemented as a read-only cart projection; no reservation |
| Start checkout | No distinct checkout/session service was found | No reservation/session record | Missing |
| Create order | `OrderService.placeOrder()` or `AdminOrderService.createOrder()` | Transaction creates order/items, increments `reserved`, creates `Reservation(ACTIVE)` | Implemented, but capacity predicate is unsafe |
| Reserve inventory | Same order-creation transaction | PostgreSQL `reserved` counter + reservation row | Implemented partially; no expiry |
| Initiate payment | Admin payment APIs in `src/services/payment/admin.service.ts`; no reservation handoff | Payment/Transaction rows and order payment status | Implemented separately; not linked to reservation state |
| Payment success | `createPayment()` or `verifyPaymentInternal()` | Payment and order `paymentStatus` update | No stock/reservation consumption |
| Payment failure/rejection | `verifyPaymentInternal()` with a non-success status | Payment status update; rejected path does not release reservations | Reservation remains active |
| Order cancellation | Customer `OrderService.cancelMyOrder()` or admin status transition | Releases active reservations and decrements `reserved` in transaction | Implemented, but stale/non-conditional state handling is risky |
| Reservation expiration | No function, field, job, or queue found | No automatic action | Missing |
| Release after timeout | No timeout release path found | No automatic stock availability restoration | Missing |
| Fulfillment completion | Admin transition to `DONE` | Decrements stock/reserved, writes `Inventory(SALE)`, marks reservation `CONSUMED` | Implemented only through this admin status transition |
| Refund/void | Refund/payment services update financial records | No stock/reservation restoration | Missing if business policy requires returned goods to restore inventory |

Failure halfway through a transaction generally rolls back that transaction. Failure after a successful order transaction but before a payment/status action leaves a valid order with active reservations and no timeout cleanup.

## 6. Redis Usage and Expiration Handling

### Observed Redis usage

**Severity: Informational — verified.**

Evidence: `src/config/redis.ts`, `src/utils/cache.ts`, auth/OTP services, and repository-wide searches for reservation/inventory key construction.

- A single node-redis client is configured in `src/config/redis.ts`.
- `src/utils/cache.ts` provides generic `set`, `get`, `exists`, and `del` operations without TTL handling.
- Redis is used for generic cache/maintenance flags and authentication/OTP functionality.
- No inventory or reservation Redis key prefix, hash, list, queue, ZSET, Lua script, or reservation TTL was found.

### Expiration and consistency

**Severity: High — verified.**

Expiration is neither automatic nor worker-driven because reservations have no Redis TTL or PostgreSQL expiration timestamp. Redis restart/data loss does not directly erase reservation rows, but there is no Redis reservation state to reconcile. PostgreSQL remains the reservation source of truth. If a future design adds Redis reservations without an atomic database integration, Redis/PostgreSQL divergence would become a deployment and recovery risk.

The scheduled jobs in `src/jobs/maintenance.job.ts`, `src/jobs/seeder.job.ts`, and `src/jobs/index.ts` do not process reservations. `src/index.ts` only connects Redis at server startup and does not start a reservation consumer.

## 7. Payment and Order Consistency

### Payment success/failure

**Severity: High — verified.**

Evidence: `src/services/payment/admin.service.ts:100-217` and `350-428`.

`createPayment()` creates a successful payment, a financial transaction, and updates `Order.paymentStatus`. `verifyPaymentInternal()` changes a pending payment status and, for success, creates the financial transaction and recalculates payment status. Neither path changes reservation status, decrements stock, or releases reservations.

Payment rejection/failure similarly does not release the active reservation. There is no provider callback adapter or callback idempotency flow visible in the inspected source; the exposed flow is admin payment creation/approval/rejection.

### Cancellation, rejection, and completion

**Severity: High — partially protected.**

Evidence: `src/services/order/order.service.ts:124-191` and `src/services/order/admin.service.ts:612-749`.

- Admin `DONE` is the point at which physical stock is deducted and reservations become `CONSUMED`.
- Admin `REJECTED` and `CANCELLED` release active reservations and decrement the counter.
- Customer cancellation uses a transaction, but the initial order read is outside it and the order update is not conditional on the original status.
- `cancelMyOrder()` finds by order code without adding `userId` to the lookup. The route is authenticated, but the service call chain shown does not prove ownership enforcement. A user who obtains another order code may be able to cancel it; this requires endpoint-level runtime confirmation and should be treated as a security risk.
- Refund creation and payment voiding only recalculate payment status (`src/services/refund/admin.service.ts` and `src/services/payment/admin.service.ts`); they do not restore inventory.

### Duplicate callbacks and idempotency

**Severity: High — verified risk.**

`Payment.reference` is nullable and not unique (`prisma/schema.prisma:192-207`). `createPayment()` checks existing aggregate totals before opening its transaction (`src/services/payment/admin.service.ts:113-173`). Two requests can read the same remaining balance and both create successful payments. `verifyPaymentInternal()` reads that the payment is pending before a transaction, then updates by `id` without a `status = PENDING` predicate (`src/services/payment/admin.service.ts:350-375`). The database schema has no external-event idempotency key. Duplicate provider/admin requests can therefore create duplicate financial effects or race on status changes.

Refund aggregate validation has the same outside-transaction pattern in `src/services/refund/admin.service.ts:100-200`, and refund references/idempotency constraints were not found.

## 8. Concurrency and Overselling Analysis

| Scenario | Current code behavior | Assessment |
|---|---|---|
| Two customers buy the last unit simultaneously | Both order transactions can satisfy `stock >= quantity`; both increment `reserved` because the predicate ignores current reserved quantity | Overselling possible; not prevented |
| Multiple checkout requests target one variant | There is no checkout idempotency key. Each request can create a new order and reservation | Duplicate reservations/orders possible on retry |
| Payment success races reservation expiration | No expiration worker exists, so the exact race is absent today; if expiration is added independently, no shared state transition currently coordinates payment and release | Future race requires explicit state-machine protection |
| Two workers process one expired reservation | No expiration workers exist today. If introduced, current `ACTIVE` read then update/decrement pattern would need compare-and-set/idempotency | Missing functionality; not safe by inspection for a future worker |
| User retries after network timeout | A successful order transaction may be followed by a second request because no idempotency key exists | Duplicate orders/reservations possible |
| Crash between inventory update and order creation | In current order creation, order, reservation, and reserved increment are one transaction, so a crash during the transaction should roll back atomically | Partially protected; database/runtime failure behavior should still be tested |
| Admin cancels/rejects while another status request runs | Status is read outside the transaction and updates are generally by id without expected-status predicates | Stale transitions and duplicate release/decrement risks; load test required |
| Admin edits active order items concurrently with cancellation | Both paths manipulate active reservations and the denormalized counter inside separate transactions | Potential drift or serialization failures; no explicit state/version guard |
| Two payment requests run concurrently | Aggregate checks happen before the write transaction and no unique reference/idempotency key exists | Overpayment or duplicate financial records possible |
| Two refunds run concurrently | Refundable amount is aggregated before the write transaction | Refund total can exceed the paid amount under concurrency |

The transaction use is a meaningful protection against partial writes, but it is not sufficient to prove serializable business behavior. The code does not set or demonstrate a serializable isolation level, row-lock protocol, or conditional state transition for the critical order/payment operations.

## 9. Database Schema and Constraints

### Relevant models and relations

Evidence: `prisma/schema.prisma:31-219`.

- `ProductVariant` owns live `stock` and `reserved` counters.
- `Inventory` records variant-level stock/cost events and has indexes on `productVariantId` and `type`.
- `Reservation` references a variant and optionally an order; indexes exist on variant, order, and status.
- `Order` has unique `code`, user relation, order items, payments, refunds, and reservations.
- `OrderItem` references order and variant; it has an index on `productVariantId` but no positive-quantity check or uniqueness rule for duplicate variant lines.
- `Payment` references order and indexes `orderId`; `reference` is nullable and non-unique.
- `Refund` references order but has no order index visible in the model.

### Missing protections

**Severity: Medium/High — verified.**

- No check constraints for non-negative `stock`, `reserved`, `Inventory.quantity`, `Reservation.quantity`, or `OrderItem.quantity`.
- No constraint ensuring `reserved <= stock`.
- No uniqueness or idempotency constraint for an active reservation per order/variant or for an external payment event.
- No reservation expiry field/index.
- No version column or explicit concurrency token for orders or variants.
- `ProductVariant.reserved` duplicates the sum of active reservation rows without a database-maintained invariant or reconciliation job.
- `InventoryType.SALE` is created only at admin `DONE`; a normal order/payment event does not automatically create a sale ledger entry.

The migration directory is committed and includes the current schema migrations through `20261201000000_remove_otp_from_postgres`. This audit did not execute migrations or connect to a database. Migration application status and production drift therefore require deployment/database inspection.

## 10. Existing Test Coverage

The repository contains tests under `tests/`, including:

- `tests/integration/app.test.ts`
- `tests/unit/auth/auth.helpers.test.ts`
- `tests/unit/auth/auth.redis.test.ts`
- `tests/unit/common.test.ts`
- `tests/unit/email/email.service.test.ts`
- `tests/unit/storage/...`
- `tests/unit/vitest-config.test.ts`

The inspected test file inventory did not contain dedicated inventory, order, checkout, payment, refund, reservation, stock-concurrency, expiration, or idempotency tests. Therefore:

| Area | Coverage assessment |
|---|---|
| Inventory adjustment behavior | No dedicated tests found |
| Order creation and reservation rows | No dedicated tests found |
| Stock deduction on `DONE` | No dedicated tests found |
| Stock restoration/release on cancellation/rejection | No dedicated tests found |
| Reservation expiration | Not implemented and not tested |
| Concurrent reservations | No tests found |
| Duplicate payment callbacks/idempotency | No tests found |
| Refund/void inventory behavior | No dedicated tests found |
| Redis reservation behavior | No tests found; Redis reservation feature is absent |

Jest is configured in `jest.config.cjs` with `ts-jest`, Node environment, and discovery under `<rootDir>/tests/**/*.test.ts` or `*.spec.ts`. This supports running the existing suite, but the current suite does not provide evidence for the critical inventory/order invariants. Runtime verification should add isolated database integration tests and concurrency tests before declaring the system safe.

## 11. Identified Bugs and Risks

### Critical: reservation check can oversell

- **Evidence:** `src/services/order/order.service.ts:301-317`; `src/services/order/admin.service.ts:325-351`.
- **Current behavior:** Checks total stock but increments reserved without subtracting existing reservations.
- **Impact:** Active reservations can exceed physical stock; multiple customers may receive orders for unavailable units.
- **Recommended improvement:** Make reservation acquisition an atomic conditional operation based on available quantity, ideally `reserved + quantity <= stock`, with a consistent lock/isolation strategy and aggregation of duplicate variant lines.

### High: reservations never expire automatically

- **Evidence:** `prisma/schema.prisma:90-107`; `src/jobs/index.ts`; `src/jobs/maintenance.job.ts`; `src/jobs/seeder.job.ts`.
- **Current behavior:** Reservation has no expiry and no release worker.
- **Impact:** Abandoned or failed-payment orders can hold stock indefinitely.
- **Recommended improvement:** Add an explicit expiration policy and an idempotent release worker/queue, backed by PostgreSQL state transitions and observability.

### High: payment state does not drive reservation state

- **Evidence:** `src/services/payment/admin.service.ts:173-207`, `350-417`; `src/services/refund/admin.service.ts:100-200`.
- **Current behavior:** Payment/refund records update financial status only. Reservation consumption occurs only at admin `DONE`.
- **Impact:** Paid orders may retain active reservations; failed payments may block stock; refunds do not restore stock when policy expects return-to-stock.
- **Recommended improvement:** Define and enforce an order/reservation/payment state machine with idempotent transitions and explicit business rules for paid, failed, cancelled, and refunded states.

### High: missing payment/refund idempotency

- **Evidence:** `prisma/schema.prisma:192-218`; `src/services/payment/admin.service.ts:113-210`; `src/services/refund/admin.service.ts:100-200`.
- **Current behavior:** Aggregate checks occur before the write transaction; no unique event/reference key is enforced.
- **Impact:** Retries or duplicate callbacks can create duplicate payments/refunds.
- **Recommended improvement:** Persist provider event/idempotency keys with unique constraints and perform conditional state transitions in one transaction.

### Medium: denormalized reservation counter can drift

- **Evidence:** `ProductVariant.reserved` and `Reservation` model in `prisma/schema.prisma:40-52,90-107`; mutation paths in `src/services/order/order.service.ts` and `src/services/order/admin.service.ts`.
- **Current behavior:** Code separately updates reservation status/rows and the counter.
- **Impact:** A race, retry, or future maintenance script can make `reserved` differ from active reservation totals.
- **Recommended improvement:** Use a single transactional mutation protocol, conditional status transitions, reconciliation checks, and constraints/alerts.

### Medium: no database invariant against invalid quantities

- **Evidence:** `prisma/schema.prisma:40-42,62,94,183`; no check constraints found.
- **Current behavior:** Application validation covers normal HTTP requests, but direct/service/database paths are not protected by database constraints.
- **Impact:** Negative counters or invalid quantities can corrupt availability.
- **Recommended improvement:** Add database checks and validate quantities at the service boundary.

### Medium: ownership check is not proven for customer cancellation

- **Evidence:** `src/services/order/order.service.ts:124-191` calls `findOrderRecordByCode(code)` without user ID; `src/controllers/common/order.controller.ts:32-48` passes only code/body.
- **Current behavior:** Authentication is present at the route, but the service lookup shown is not user-scoped.
- **Impact:** Potential unauthorized cancellation if an order code is known.
- **Recommended improvement:** Include authenticated user ID in the lookup/update predicate and add an authorization test.

### Low: cart can report invalid effective quantity

- **Evidence:** `src/services/cart/cart.service.ts:49-84` filters `stock > 0` but clamps against `stock - reserved`.
- **Current behavior:** A variant with positive stock but `reserved >= stock` can be returned with zero or negative calculated quantity.
- **Impact:** Confusing cart responses and possible downstream validation issues.
- **Recommended improvement:** Filter or clamp by positive available stock and revalidate at order placement.

## 12. Missing Features

The following were not found in the inspected implementation:

1. A distinct checkout/session model or checkout idempotency key.
2. A reservation expiration timestamp and configurable reservation duration.
3. An automatic reservation release worker, queue, or scheduled cleanup.
4. Redis-backed reservation records or reservation TTLs.
5. Atomic reservation acquisition based on available stock.
6. Payment-provider callback/event idempotency storage.
7. Automatic reservation transitions on payment success/failure.
8. Inventory restoration policy and implementation for refunds/returns.
9. Dedicated concurrency, overselling, expiration, duplicate callback, and retry tests.
10. Database checks/constraints enforcing non-negative inventory and counter invariants.

These are code-level findings. Whether a separate external payment provider or operational process exists outside this repository requires runtime/infrastructure verification.

## 13. Recommendations and Prioritized Improvements

### Priority 0 — prevent overselling before production sales

1. Define available stock as `stock - reserved` and enforce acquisition atomically in PostgreSQL.
2. Aggregate duplicate variant lines before reservation.
3. Add concurrency tests that race two requests for the last unit and assert one succeeds.
4. Add non-negative/invariant checks and a reconciliation query for `reserved` versus active reservation totals.

### Priority 1 — complete reservation lifecycle

1. Add `expiresAt` (or an equivalent durable expiration mechanism) to reservations.
2. Implement an idempotent release worker/queue that changes only `ACTIVE` reservations and decrements the counter once.
3. Define what payment success, payment failure, cancellation, rejection, `DONE`, refund, and return mean for reservation and physical stock state.
4. Coordinate expiration and payment/status transitions with conditional database updates so only one transition wins.

### Priority 1 — make payment/refund handling retry-safe

1. Persist provider event IDs or request idempotency keys with unique constraints.
2. Move remaining-balance/refundable-balance checks into the same transaction as the write, with appropriate row locking or serializable retry behavior.
3. Add tests for duplicate callbacks, concurrent payment/refund requests, and retry-after-timeout behavior.

### Priority 2 — harden authorization and status transitions

1. Scope customer order reads/cancellation to the authenticated user.
2. Make status updates conditional on the expected current status and reject stale transitions.
3. Treat reservation-row status changes and counter updates as one reusable, audited operation.

### Priority 2 — improve operational verification

1. Add metrics/alerts for `reserved > stock`, stale active reservations, and counter/row mismatches.
2. Add integration tests using a real isolated PostgreSQL test database for transaction and concurrency behavior.
3. Document whether refunds return goods to stock and ensure inventory ledger and physical counters follow that policy.
4. Verify production migration state and payment-provider behavior separately; this audit did not connect to production or execute migrations.

### Final assessment

The current implementation has useful PostgreSQL transactions and a recognizable reservation data model, but it does **not** provide a complete reservation lifecycle and cannot currently be considered safe against overselling. The two highest-risk gaps are the incorrect reservation-capacity predicate and the absence of automatic expiration/release. Payment/refund idempotency and state coordination should be addressed before relying on the system for concurrent production checkout traffic.
