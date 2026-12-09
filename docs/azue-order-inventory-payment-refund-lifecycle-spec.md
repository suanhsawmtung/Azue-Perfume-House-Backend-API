# AZUE --- Order, Inventory, Payment & Refund Lifecycle

**Document type:** Feature specification and technical design\
**Status:** Proposed design based on the backend code and requirements
reviewed so far\
**Applies to:** AZUE backend and frontend repositories\
**Purpose:** Shared implementation reference for the Order, Inventory
Reservation, Payment, Refund, and Admin workflows.

> **Important:** This document describes the intended behavior. Existing
> endpoints and payloads that have not been inspected are marked
> **PROPOSED**. Replace those names/contracts with the actual project
> routes when they are confirmed. Do not treat proposed paths as
> existing APIs.

------------------------------------------------------------------------

## 1. Goals

Implement a reliable order and financial lifecycle that:

1.  Reserves inventory safely when an order is created.
2.  Prevents overselling, including concurrent checkout requests and
    duplicate cart variant IDs.
3.  Separates order creation from payment screenshot submission.
4.  Supports customer-submitted payment proofs and admin-created
    cash/manual payments.
5.  Automatically cancels eligible customer orders when no payment
    record is submitted before the deadline.
6.  Releases reservations exactly once, even when BullMQ, the
    reconciliation Cron, and Admin actions overlap.
7.  Supports partial payments, payment approval/rejection, refunds, and
    financial audit records.
8.  Shows clear order/payment/refund information to customers and
    admins.
9.  Keeps PostgreSQL as the source of truth. Redis/BullMQ is used for
    scheduling, not as the authoritative order or inventory database.

## 2. Existing domain model and terminology

The current Prisma schema already contains these relevant concepts:

-   `Order`: customer/admin order, fulfillment status, source, total
    price, payment status.
-   `OrderItem`: product variant and quantity ordered.
-   `ProductVariant`: `stock`, `reserved`, price, discount, and cost
    values.
-   `Reservation`: product variant, optional order, quantity, and
    status.
-   `Payment`: order, method, amount, status, reference/note,
    timestamps, soft deletion.
-   `Refund`: order, amount, reason, status, timestamps, soft deletion.
-   `Inventory`: stock movement history.
-   `Transaction`: financial ledger history.

Current enum values observed in the code include
`PaymentStatus.PENDING`, `SUCCESS`, `FAILED`, `VOIDED`, and refund
statuses including `PENDING`, `SUCCESS`, and `VOIDED`. In user-facing
language, these correspond approximately to:

  Existing enum   User-facing meaning
  --------------- ------------------------------------
  `PENDING`       Pending review / not yet finalized
  `SUCCESS`       Approved / successful
  `FAILED`        Rejected
  `VOIDED`        Voided / reversed

Prefer retaining existing enum names unless a deliberate migration is
approved. The UI should display understandable labels rather than
exposing internal enum names.

### 2.1 Inventory definitions

-   `stock`: physical sellable stock currently recorded in the database.
-   `reserved`: quantity held by active reservations.
-   `available`: `stock - reserved`.
-   An order reservation increases `reserved`, not `stock`.
-   Completing an order (`DONE`) consumes its active reservation:
    decrease both `stock` and `reserved`.
-   Cancelling/rejecting an order releases its active reservation:
    decrease `reserved` only.

Invariant:

``` text
0 <= reserved <= stock
available = stock - reserved
```

Every inventory-changing path must preserve this invariant.

## 3. Order checkout --- one UI flow, two API operations

The customer should experience checkout as one multi-step flow, while
the backend performs two separate operations.

### Step 1 --- Cart review

-   Display cart items, quantities, unit prices, discounts, and totals.
-   Frontend may perform an early availability check for user
    experience.
-   Frontend validation is not authoritative; backend must validate
    stock again during order creation.

### Step 2 --- Customer and delivery information

Collect the required customer/contact/delivery fields and notes.

When the customer submits Step 1 and Step 2, call **API Request 1:
Create Order**.

### API Request 1 --- Create order and reserve stock

**PROPOSED**

``` http
POST /api/orders
Idempotency-Key: <UUID>
Content-Type: application/json
```

Example body (adapt field names to the existing validators and DTOs):

``` json
{
  "items": [
    { "productVariantId": 12, "quantity": 2 },
    { "productVariantId": 18, "quantity": 1 }
  ],
  "customerName": "Customer Name",
  "customerPhone": "09xxxxxxxxx",
  "customerAddress": "Delivery address",
  "customerNotes": "Delivery note"
}
```

The customer must not submit authoritative product prices or a payment
screenshot in this request.

Backend responsibilities:

1.  Authenticate the customer and verify that the account is allowed to
    place an order.
2.  Validate required delivery/contact fields.
3.  Validate that `items` is non-empty.
4.  Validate each quantity as a positive integer within the database
    column's supported range.
5.  Aggregate duplicate `productVariantId` entries before stock
    validation and reservation. For example, two entries for variant 12
    with quantities 2 and 3 must reserve 5, not be validated
    independently as 2 and 3.
6.  Fetch active, non-deleted variants and their trusted current
    prices/discounts.
7.  Calculate prices and `Order.totalPrice` on the server. Never trust a
    client-submitted total or unit price.
8.  Atomically reserve every requested variant.
9.  If any item is unavailable, roll back the entire transaction. Do not
    create a partial order or partial reservations.
10. Create the Order, OrderItems, and ACTIVE Reservation records in the
    same database transaction.
11. Persist a payment-submission deadline on the Order (recommended
    field: `paymentSubmissionDeadline` or `paymentDueAt`).
12. Return the created order, order code, total, deadline, and enough
    information for the frontend to proceed to Step 3.

The order should normally be created with:

-   `source = CUSTOMER`
-   `status = PENDING`
-   `paymentStatus = UNPAID`

The precise allowed initial status should match the existing order
workflow.

### Atomic stock reservation

Do not use a read-then-increment sequence that checks only
`stock >= quantity`. It ignores stock already reserved by other orders.

Use a conditional database write equivalent to:

``` ts
const result = await tx.productVariant.updateMany({
  where: {
    id: variantId,
    isActive: true,
    deletedAt: null,
    stock: { gte: requestedQuantity },
    reserved: { lte: /* stock - requestedQuantity */ }
  },
  data: {
    reserved: { increment: requestedQuantity }
  }
});
```

The actual Prisma filter must express
`reserved + requestedQuantity <= stock`. Prisma filters cannot always
compare one column to another in the required way; if so, use a
parameterized raw SQL conditional update:

``` sql
UPDATE "ProductVariant"
SET "reserved" = "reserved" + $1
WHERE id = $2
  AND "isActive" = TRUE
  AND "deletedAt" IS NULL
  AND "stock" - "reserved" >= $1;
```

Check that exactly one row was updated. If not, treat the variant as
unavailable and abort the whole transaction.

For multiple variants, process variant IDs in a stable ascending order
to reduce deadlock risk. If any reservation fails, throw and roll back
all earlier increments and created rows.

Create the corresponding `Reservation` records in the same transaction
as the increments and Order/OrderItem creation.

### Insufficient-stock response

**PROPOSED response contract:**

``` json
{
  "code": "INSUFFICIENT_STOCK",
  "message": "Some items no longer have enough available stock.",
  "items": [
    {
      "productVariantId": 12,
      "requestedQuantity": 4,
      "availableQuantity": 2
    },
    {
      "productVariantId": 18,
      "requestedQuantity": 1,
      "availableQuantity": 0
    }
  ]
}
```

Frontend behavior:

-   Show a clear message/toast that stock changed and the order was not
    created.
-   Update each affected cart line to the available quantity.
-   Remove a line if available quantity is zero.
-   Ask the customer to review the cart and submit again.
-   Do not proceed to payment screenshot upload.
-   Do not assume an order was created when the response is a stock
    conflict.

### Step 3 --- Payment screenshot

Only after Request 1 succeeds, display the payment instructions and
screenshot attachment step.

Call **API Request 2: Submit Payment Proof**.

**PROPOSED**

``` http
POST /api/orders/:orderCode/payments
Idempotency-Key: <UUID>
Content-Type: multipart/form-data
```

Suggested multipart fields:

-   `image`: required screenshot file.
-   `note`: optional customer note.
-   Do not accept `amount` from the customer for proof submission.

Backend responsibilities:

1.  Verify the authenticated customer owns the order.
2.  Verify the order is eligible for a customer payment submission.
3.  Verify the payment-submission deadline has not passed.
4.  Verify the order has not been cancelled, rejected, completed, or
    otherwise made ineligible.
5.  Validate the uploaded file type and size.
6.  Create a `Payment` record in `PENDING` state, with the appropriate
    transfer method and screenshot metadata.
7.  Store the image on the Payment, not on the Order.
8.  Make the payment record and its image metadata consistent; handle
    upload failure/orphan cleanup safely.
9.  Return the created payment and current order/payment summary.

**Important:** Creating a Payment record means the customer submitted
proof. It does not mean the payment is approved. A pending payment must
prevent automatic no-payment cancellation.

If the screenshot submission fails, the frontend must retry Request 2
only. It must not create another Order.

## 4. Idempotency

Idempotency is required for both order creation and payment submission.

### 4.1 Checkout/order key

-   Generate a UUID when a genuinely new checkout submission session
    begins.
-   Send it in the `Idempotency-Key` header for Request 1.
-   Reuse exactly the same key if the request times out, the connection
    drops, or the client retries.
-   Do not generate a new key merely because the client did not receive
    the response.
-   After a confirmed successful order creation, discard that checkout
    key. A genuinely new checkout uses a new key.
-   Do not generate this key in a global Axios interceptor. The checkout
    workflow owns its lifecycle.

### 4.2 Payment submission key

Use a separate UUID for the payment submission operation. Reuse it when
retrying the same screenshot submission after a network failure.

A payment key must not be reused as an order key.

### 4.3 Persistence

PostgreSQL is the source of truth for idempotency. A durable idempotency
record or unique key column/table should be used. Suggested conceptual
fields:

-   `key` (unique)
-   `scope` or operation type
-   authenticated `userId`
-   request fingerprint/hash
-   response resource reference (e.g. `orderId` or `paymentId`)
-   status (in progress/completed, if needed)
-   created/updated timestamps

A duplicate request with the same key and same logical payload returns
the original resource/result. Reusing a key with a different payload
should return a conflict response.

Do not rely on Redis-only idempotency for order/payment creation.

## 5. Reservation lifecycle

Existing Reservation statuses:

-   `ACTIVE`
-   `CONSUMED`
-   `RELEASED`

Allowed transitions:

``` text
ACTIVE -> CONSUMED
ACTIVE -> RELEASED
CONSUMED -> (terminal)
RELEASED -> (terminal)
```

A released reservation must not be reactivated by silently changing a
terminal row. If an order is legitimately reopened, create a new
reservation record after rechecking and reserving available stock, or
define an explicit audited re-reservation operation.

### 5.1 Consume reservation when order becomes DONE

Within one database transaction:

1.  Lock/re-read the Order and confirm its current status permits
    transition to `DONE`.
2.  Find its ACTIVE reservations.
3.  For each reservation, atomically decrement both `stock` and
    `reserved`, guarded so neither can become negative.
4.  Create the corresponding `Inventory` record with type `SALE`.
5.  Mark the reservation `CONSUMED`.
6.  Update order status and related customer points/business data as
    appropriate.
7.  Commit all changes together.

If any step fails, roll back the whole transaction.

### 5.2 Release reservation on cancellation/rejection

Within one database transaction:

1.  Lock/re-read the Order.
2.  Confirm the requested state transition is still valid.
3.  Find ACTIVE reservations only.
4.  For each reservation, decrement `ProductVariant.reserved` by the
    reservation quantity with a non-negative guard.
5.  Mark that reservation `RELEASED`.
6.  Update the Order status and cancellation/rejection reason.
7.  Commit all changes together.

Never delete reservation history as part of normal cancellation or order
item editing.

### 5.3 Idempotent release

A release operation must be safe to execute more than once.

The reservation status transition is the guard. Only a reservation
successfully changed from `ACTIVE` to `RELEASED` may cause its quantity
to be subtracted from `ProductVariant.reserved`.

For example, use a conditional update:

``` ts
const changed = await tx.reservation.updateMany({
  where: { id: reservation.id, status: "ACTIVE" },
  data: { status: "RELEASED" }
});

if (changed.count === 1) {
  // Decrement ProductVariant.reserved exactly once,
  // in this same transaction, with a non-negative guard.
}
```

The status update and variant decrement must be in the same transaction.
If the decrement fails, the status update must roll back too.

------------------------------------------------------------------------

## 6. Automatic cancellation --- BullMQ primary + Cron reconciliation

### 6.1 Business rule

When a customer Order is created, persist its payment submission
deadline.

If no Payment record is submitted by that deadline, the system should
automatically cancel the eligible order and release its ACTIVE
reservations.

If at least one valid Payment record was submitted before the deadline:

-   Do not automatically cancel the order.
-   Leave the order in the appropriate pending review state.
-   Keep its ACTIVE reservations until an authorized Admin action
    changes the order lifecycle.
-   Admin review delays must not cause automatic cancellation.

The worker must check PostgreSQL. A BullMQ job existing or missing is
not proof of the order's state.

### 6.2 BullMQ delayed job --- primary mechanism

After the order is committed, schedule a delayed job containing the
`orderId` (and optionally an expected deadline/version).

Conceptual job:

``` ts
{
  name: "expire-unpaid-customer-order",
  data: {
    orderId: 123,
    expectedDeadline: "..."
  },
  delay: millisecondsUntilDeadline
}
```

The worker must not trust the job payload as the latest order state. It
must fetch and validate the current database state inside the
cancellation transaction.

### 6.3 Node Cron --- backup/reconciliation

Run a periodic reconciliation task (for example, hourly):

-   Query for customer orders whose persisted payment-submission
    deadline has passed.
-   Include only statuses eligible for this automatic cancellation.
-   Exclude orders that have a valid Payment record submitted by the
    deadline.
-   Process candidates through the exact same cancellation/release
    service used by the BullMQ worker.

Cron is a recovery mechanism for delayed jobs that were lost, Redis
downtime, worker downtime, or enqueue failures. It must not implement a
second independent cancellation algorithm.

### 6.4 One shared service

Both BullMQ and Cron call one backend domain service, conceptually:

``` ts
expireCustomerOrderIfUnpaid(orderId, source)
```

`source` may be `BULLMQ` or `CRON` for logs/audit metadata. It must not
change the business rules.

This service must:

1.  Start a database transaction.
2.  Lock the Order row (or perform an equivalent serialization-safe
    conditional transition).
3.  Re-read current order fields.
4.  Confirm `source = CUSTOMER`.
5.  Confirm the order is still in an eligible status (for example,
    `PENDING` or `ACCEPTED`, according to the approved state machine).
6.  Confirm the persisted payment deadline has passed.
7.  Check for a qualifying Payment record in PostgreSQL.
8.  If a qualifying Payment exists, do nothing and return a result such
    as `PAYMENT_ALREADY_SUBMITTED`.
9.  If the order is already cancelled/rejected/completed or otherwise
    ineligible, do nothing and return `ORDER_NOT_ELIGIBLE`.
10. Otherwise transition the Order to `CANCELLED`, store a clear
    `cancelledReason`, and release ACTIVE reservations atomically.
11. Commit.
12. Log the outcome and metrics.

Suggested cancellation reason:

``` text
Automatically cancelled because no payment proof was submitted before the payment deadline.
```

Do not create a second cancellation event or release stock again if the
order was already processed.

### 6.5 Critical concurrency: Queue vs Cron vs Admin update

These operations can happen at almost exactly the same time:

-   BullMQ worker tries to expire an unpaid order.
-   Cron reconciliation finds the same order and tries to expire it.
-   Admin accepts, rejects, cancels, or otherwise updates the order.
-   Customer submits payment proof near the deadline.

A simple `findUnique()` followed by `update()` is not sufficient if the
read happens before another process changes the order.

**Required protection: serialize state-changing operations per Order in
PostgreSQL.**

Recommended practical strategy:

-   Every operation that changes order status or payment eligibility
    must lock the Order row first inside a transaction.
-   Use PostgreSQL row locking (`SELECT ... FOR UPDATE`) through
    parameterized raw SQL where Prisma does not expose the required lock
    operation.
-   Alternatively use a carefully designed conditional `updateMany`
    compare-and-set operation and check the affected row count. For the
    full payment/reservation workflow, explicit row locking is easier to
    reason about.
-   All paths must acquire locks in the same order: **Order first →
    Reservation rows → ProductVariant rows in ascending ID order →
    Payment/Refund/ledger rows as required**.
-   Keep transactions short. Do not perform external image uploads,
    network calls, email sending, or Redis operations while holding
    database row locks.

#### Race A --- BullMQ and Cron process the same order

1.  Both may discover the same expired order.
2.  BullMQ obtains the Order row lock first.
3.  It confirms no Payment exists, cancels the order, and releases
    ACTIVE reservations.
4.  It commits.
5.  Cron then obtains the lock and re-reads the order.
6.  Cron sees it is already cancelled/ineligible and exits without
    changing stock.

If Cron wins first, BullMQ follows the same logic and exits. The
reservation status guard ensures no second decrement.

#### Race B --- Worker/Cron and Admin update order at the same time

1.  Both operations must lock the Order row before validating the
    current status.
2.  Whichever transaction obtains the lock first performs its transition
    and commits.
3.  The second transaction then re-reads the latest status and validates
    its requested transition against the current state.
4.  If the transition is no longer allowed, return a conflict or a clear
    "order has already changed" result. Do not apply stale Admin input.
5.  Do not allow Admin update code to overwrite an automatic
    cancellation merely because it fetched the old order before the
    worker ran.

Admin order updates must use the same lock-first discipline. The
existing status flow should be validated again inside the transaction,
not only against a record fetched before the transaction.

#### Race C --- Customer submits payment while worker is expiring the order

Payment submission and expiration must serialize on the same Order row.

-   Payment submission transaction locks the Order row first.
-   It checks the current deadline and status.
-   If submitted before or at the allowed deadline boundary, it creates
    the PENDING Payment record and commits.
-   The expiration transaction then sees the Payment record and does not
    cancel.
-   If expiration locks first after the deadline, it cancels and
    commits; the payment submission then sees the cancelled order and
    must be rejected.

Define the boundary explicitly. Recommended rule: payment proof is
accepted only when the database submission time is
`<= paymentSubmissionDeadline`; expiration is allowed only when database
time is `> paymentSubmissionDeadline`.

Use a consistent database time source for the comparison where
practical. Do not trust a client-provided timestamp.

#### Race D --- Admin cancels/rejects while worker expires

Both must lock the Order and release only ACTIVE reservations. The first
valid transition wins. The second re-reads the final state and exits or
returns a conflict. No duplicate stock release.

#### Race E --- Two Admins edit order items simultaneously

-   Lock the Order row.
-   Re-read status and current items/reservations.
-   Validate that item editing is still allowed.
-   Release existing ACTIVE reservations and reserve the new item
    quantities atomically.
-   Preserve old Reservation rows as `RELEASED`; create new Reservation
    rows for the replacement quantities.
-   If any new item cannot be reserved, roll back the entire edit,
    including releases and item changes.
-   Consider an `updatedAt`/version precondition in the Admin API to
    detect stale screens and return `409 Conflict`.

### 6.6 Queue scheduling reliability and the database/Redis gap

There is a gap if the database order commits successfully but Redis
enqueue fails, or the process crashes between the commit and enqueue.

For the initial practical implementation:

-   Commit the Order and its deadline in PostgreSQL first.
-   Attempt to enqueue the delayed BullMQ job after commit.
-   If enqueue fails, log the failure; the Cron reconciliation must
    still find and expire the order.
-   Do not roll back a successfully created order solely because Redis
    is temporarily unavailable.
-   Make the Cron reconciliation reliable enough to cover missed jobs.

A Transactional Outbox can later close this gap more rigorously: write
an outbox event in the same PostgreSQL transaction as the Order, then a
dispatcher publishes it to BullMQ and marks it delivered. This is a
recommended future hardening step, not a prerequisite for the first
implementation if the reconciliation job is in place.

### 6.7 Queue operational behavior

-   Use a stable job ID per order/deadline so duplicate scheduling can
    be reduced.
-   Configure bounded retries and backoff for transient failures.
-   Make the worker idempotent; retries are expected.
-   Log order ID, job ID, source, outcome, and error details.
-   Do not put customer personal data or payment image data in the job
    payload.
-   Redis/BullMQ downtime must not make PostgreSQL order data
    inconsistent.
-   A delayed job that runs early should re-check the deadline and
    reschedule or safely exit; never cancel before the deadline.

------------------------------------------------------------------------

## 7. Admin pending-order alert

This is separate from automatic payment-deadline cancellation.

-   Show a prominent red/banner alert in the Admin panel when customer
    orders remain pending Admin action for more than 24 hours.
-   Display the number of qualifying orders and link to the relevant
    filtered order list.
-   Provide a backend count endpoint or include the count in an existing
    Admin dashboard response.
-   Frontend may refresh the count periodically (for example, every
    30--60 seconds) and on page focus.
-   The alert does not cancel orders and does not release reservations.
-   Orders with a submitted PENDING Payment remain reserved while
    waiting for Admin review.
-   Do not use this alert as the payment submission deadline mechanism.

**PROPOSED endpoint:**

``` http
GET /api/admin/orders/alerts
```

Example:

``` json
{
  "pendingReviewOver24Hours": 3
}
```

Use the actual Admin route prefix and response conventions in the
repository.

------------------------------------------------------------------------

## 8. Payment lifecycle

### 8.1 Customer-submitted payment proof

Customer:

-   Can submit a screenshot for an order they own.
-   Must upload an image.
-   Must not set the amount.
-   May include an optional note.
-   Can edit or delete only their own `PENDING` payment submission,
    subject to order eligibility.
-   Cannot edit or delete an `SUCCESS`/approved, `FAILED`/rejected, or
    `VOIDED` payment.
-   After rejection, the customer submits a new payment proof record
    rather than editing the rejected record.

Admin:

-   Reviews the proof.
-   Sets the verified amount when approving it.
-   Approves or rejects it.
-   Adds a note/rejection explanation where appropriate.

### 8.2 Admin-created payment

Admin may create a payment for a manually created/walk-in order.

-   Admin chooses the method (including CASH where supported).
-   Admin enters the amount.
-   Image is optional.
-   The operation must enforce the remaining payable balance inside a
    transaction.
-   A cash payment may be created as approved immediately if that is the
    intended Admin workflow; if so, create its ledger Transaction in the
    same transaction.
-   Do not require a customer screenshot for cash/in-store payments.

### 8.3 Payment states and immutability

  -----------------------------------------------------------------------
  State                   Meaning                 Edit/delete policy
  ----------------------- ----------------------- -----------------------
  `PENDING`               Submitted, awaiting     Creator may edit/delete
                          review                  own pending submission;
                                                  Admin may manage it

  `SUCCESS`               Approved                Immutable; no hard
                                                  delete or normal edit

  `FAILED`                Rejected                Immutable; new proof
                                                  must be submitted as a
                                                  new record

  `VOIDED`                Previously approved     Immutable audit record
                          record reversed         
  -----------------------------------------------------------------------

If an approved payment was entered incorrectly, Admin uses a
void/reversal action. Preserve the original record and ledger history.
If a replacement is needed, create a new payment record and link it to
the original where practical.

A voided payment is not the same as a rejected payment:

-   Rejected: the submitted proof was not accepted.
-   Voided: a previously approved financial record was reversed due to
    an error or correction.

### 8.4 Amount validation and overpayment prevention

Only `SUCCESS` payments count toward paid total. Exclude soft-deleted
records.

Only successful refunds count toward refunded total. Exclude
soft-deleted records.

At approval time, validate the amount again inside a transaction. Do not
rely on an aggregate calculated before entering the transaction.

Conceptually:

``` text
remainingPayable = order.totalPrice - approvedPaymentsTotal
```

The amount being approved must not exceed the remaining payable amount,
unless the business explicitly supports overpayment as a separate
workflow.

To prevent two Admins approving payments concurrently:

1.  Lock the Order row first.
2.  Recalculate approved payment totals from current database records.
3.  Validate the candidate amount.
4.  Change the Payment status to `SUCCESS`.
5.  Create the corresponding ledger Transaction.
6.  Recalculate `Order.paymentStatus`.
7.  Commit.

If approval fails, no ledger Transaction should be created.

### 8.5 Payment submission deadline interaction

The payment-submission deadline is about the existence of a valid
submitted Payment record, not Admin approval.

-   A customer Payment created before the deadline in `PENDING` status
    prevents automatic no-payment cancellation.
-   Admin may approve/reject it later.
-   If Admin rejects it, the order should not be silently auto-cancelled
    by an already-completed expiration job. Define a separate policy for
    rejected proof (e.g. allow another submission until a new deadline
    or let Admin decide). The initial implementation should not invent a
    second automatic deadline without an explicit product decision.
-   Payment creation after an order has been auto-cancelled must be
    rejected.

### 8.6 Payment image storage

Move screenshot ownership from Order to Payment.

Suggested schema fields (adapt to the existing storage abstraction):

-   `image` or `imageFilename`
-   `imagePublicId` (or the provider-specific object key)
-   optionally image metadata if the existing storage layer requires it

Use nullable image fields because Admin-created cash/manual payments do
not require a screenshot.

On payment replacement/deletion, handle storage cleanup carefully. Do
not delete an image still referenced by another record. Prefer deleting
the old object after the database change commits, with retryable cleanup
if storage deletion fails.

------------------------------------------------------------------------

## 9. Refund lifecycle

### 9.1 Admin-only creation

-   Customers cannot create refunds.
-   Admin creates a refund with an amount and reason/note.
-   Refund proof/image is optional if the business needs to attach
    evidence.
-   Validate amount against refundable balance inside a transaction.

Conceptually:

``` text
refundableBalance = approvedPaymentsTotal - successfulRefundsTotal
```

A refund amount must be positive and must not exceed the refundable
balance.

### 9.2 Refund state

Recommended semantics:

-   `PENDING`: created but not yet finalized, if an approval workflow is
    required.
-   `SUCCESS`: refund completed/approved; count it in refunded total and
    create the ledger expense.
-   `VOIDED`: previously successful refund reversed; preserve audit
    history and create a ledger reversal.

If the current Admin flow intentionally creates refunds as `SUCCESS`
immediately, retain that behavior for the first release but enforce all
balance checks transactionally. Do not imply a pending approval workflow
exists unless it is implemented.

### 9.3 Refund amount and ledger

-   Only successful refunds count in refunded total.
-   A successful refund creates one `Transaction` entry (REFUND / OUT)
    in the same database transaction.
-   Voiding a successful refund creates the corresponding reversal (IN)
    entry and changes the refund status to `VOIDED` in the same
    transaction.
-   Do not create a ledger entry for a pending refund until it becomes
    successful.
-   Prevent duplicate ledger entries on retries using transaction
    boundaries and a unique business reference/constraint where
    feasible.

### 9.4 Payment status after payment/refund changes

Recalculate order payment status from current non-deleted financial
records:

-   `UNPAID`: approved payment total is zero.
-   `PARTIALLY_PAID`: approved payments are greater than zero but below
    order total.
-   `PAID`: approved payments equal order total and there are no
    successful refunds.
-   `PARTIALLY_REFUNDED`: successful refunds are greater than zero but
    below the total approved payment amount.
-   `REFUNDED`: successful refunds equal the total approved payment
    amount.

If the existing enum or helper uses different names/semantics, map to
the existing contract or propose a migration explicitly. Never derive
payment status from PENDING or rejected payments.

Clarify how an overpayment is handled before release; the recommended
initial rule is to reject approval that would exceed the outstanding
order balance.

### 9.5 Refund/payment audit history

Do not hard-delete approved financial records.

For corrections, use void/reversal semantics and preserve:

-   original record
-   original amount/method/reason
-   void status
-   who performed the action
-   timestamp
-   reason for void/reversal
-   ledger reversal entry

Consider adding `voidedAt`, `voidedById`, and `voidReason` to Payment
and Refund if the current audit model does not capture this information
elsewhere.

------------------------------------------------------------------------

## 10. Order payment history and frontend behavior

### Customer Order History

For each order, show:

-   order code, created date, fulfillment status
-   total price
-   payment status
-   payment submission deadline while applicable
-   warning when payment proof has not been submitted and the deadline
    is approaching
-   clear expired/cancelled message when the deadline passes and the
    order is cancelled
-   payment and refund records associated with the order

For each Payment record, show:

-   amount (if known/verified)
-   method
-   status label
-   note/rejection reason
-   screenshot preview when available
-   submitted/updated/approved date as available

For each Refund record, show:

-   amount
-   status
-   reason/note
-   optional image if implemented
-   date

Actions:

-   Show **Add Payment** only when the order is eligible for payment
    submission.
-   Show **Edit**/**Delete** only for the customer's own PENDING payment
    record.
-   Do not show edit/delete controls for approved, rejected, or voided
    records.
-   After a failed screenshot upload, allow retrying payment submission
    for the same order without recreating the order.
-   Explain rejection in text. Do not rely only on color or icons.

### Admin Order Detail

Show payment and refund records under the relevant order, including:

-   amount
-   method
-   status
-   screenshot/image if present
-   note/reason
-   creator and timestamps where available
-   approve/reject/void actions allowed by role and current state

Admin must be able to distinguish:

-   no payment submitted
-   proof submitted and awaiting review
-   proof rejected
-   payment approved
-   payment voided
-   refund issued
-   refund voided

------------------------------------------------------------------------

## 11. Admin order creation and order editing

### 11.1 Admin-created orders

Admin can create an order for a walk-in customer.

-   `source = ADMIN`.
-   Admin-selected initial status must follow the existing supported
    workflow (currently PENDING/ACCEPTED were observed).
-   Validate the user/customer and item data.
-   Recalculate product prices from trusted backend variant data; do not
    trust client-provided item prices.
-   Reserve inventory using the same atomic reservation service as
    customer checkout.
-   For cash payment, Admin can create the order and its cash payment
    through the approved Admin flow. Decide whether this is one atomic
    API operation or two explicit operations; either way,
    order/payment/ledger consistency must be guaranteed.
-   A cash/manual payment does not require a screenshot.
-   Do not apply the customer no-payment auto-cancellation rule to
    `source = ADMIN` orders unless explicitly required.

### 11.2 Admin order status updates

Retain the existing state flow unless the product explicitly changes it:

``` ts
const ORDER_STATUS_FLOW = {
  PENDING:   [ACCEPTED, REJECTED, CANCELLED],
  ACCEPTED:  [SHIPPED, CANCELLED, PENDING],
  SHIPPED:   [DELIVERED, CANCELLED, ACCEPTED],
  DELIVERED: [DONE, SHIPPED],
  REJECTED:  [PENDING],
  DONE:      [],
  CANCELLED: []
};
```

Validate the transition against the latest locked Order state inside the
transaction.

-   Require a rejection reason for `REJECTED`.
-   Require a cancellation reason for manual `CANCELLED`.
-   Customer-source cancellation should use the customer cancellation
    flow or a clearly authorized Admin cancellation flow; do not let one
    path bypass the shared reservation-release service.
-   Do not allow updates from stale Admin screens to overwrite newer
    state.
-   For `DONE`, consume active reservations exactly once.
-   For cancellation/rejection, release active reservations exactly
    once.
-   If reopening `REJECTED -> PENDING` remains supported, re-reserve
    stock with the atomic reservation service and create new Reservation
    rows. Do not reactivate old RELEASED rows.

### 11.3 Editing order items

When Admin changes editable order items:

1.  Lock Order.
2.  Confirm status still allows item edits.
3.  Validate all requested variants and quantities.
4.  Calculate trusted prices.
5.  Release old ACTIVE reservations in the same transaction.
6.  Reserve new item quantities atomically.
7.  Replace OrderItems.
8.  Create new ACTIVE Reservation rows.
9.  Recalculate total price.
10. Commit.

If any new reservation fails, roll back everything. Do not delete
reservation history.

------------------------------------------------------------------------

## 12. Inventory adjustments and stock invariant

All inventory operations must preserve `0 <= reserved <= stock`.

For stock decrements (manual adjustment, damage/loss, etc.), check
whether the new physical stock would fall below the reserved quantity.

Example:

``` text
newStock = currentStock - adjustmentQuantity
if newStock < currentReserved:
    reject the adjustment
```

Do not allow an Admin inventory decrement to reduce stock below
already-reserved units. For any operation that intentionally invalidates
reservations, require a separate explicit audited workflow to resolve
affected orders first.

For stock increments, update stock and inventory history atomically.

For `DONE` sales, stock decrement, reserved decrement, Inventory(SALE)
creation, and Reservation consumption must be one transaction.

For every inventory movement:

-   validate positive integer quantity
-   validate unit cost when required
-   calculate cost consistently
-   create the Inventory row
-   update ProductVariant stock/cost
-   create related financial Transaction where appropriate
-   commit all database effects together

Review average-cost calculations and concurrent inventory changes under
the same transaction/locking discipline.

------------------------------------------------------------------------

## 13. Suggested schema changes

These are proposals, not assertions that the fields already exist.

### Order

-   Remove `image` and `imagePublicId` from Order after all
    callers/frontend references are migrated.
-   Add `paymentSubmissionDeadline DateTime?` (or a required DateTime if
    every customer order has a deadline).
-   Consider `version Int @default(0)` for optimistic concurrency/stale
    Admin update detection.
-   Consider idempotency relation/record if not implemented as a
    separate table.

### Payment

-   Add nullable image storage fields (e.g. `image`, `imagePublicId`).
-   Consider `createdById`/`submittedById` if creator identity cannot be
    reliably inferred.
-   Consider `voidedAt`, `voidedById`, `voidReason`.
-   Consider a relation to the original Payment for replacement/reversal
    history if useful.
-   Revisit `amount`: current schema is non-null. Customer proof
    submissions do not know a verified amount until Admin approval.
    Choose one of:
    1.  Make `amount Decimal?` nullable while PENDING and require a
        value on approval; or
    2.  Keep non-null and use a clearly defined placeholder only if the
        domain accepts that semantics.

    **Preferred:** nullable amount for customer-submitted PENDING proof,
    with validation requiring amount when status becomes SUCCESS.
    Admin-created cash payments provide amount at creation. This
    requires migration and careful updates to aggregate helpers/DTOs.

### Refund

-   Add optional image storage fields if refund evidence is needed.
-   Consider `voidedAt`, `voidedById`, `voidReason`.
-   Consider optional relation to a Payment if refunds need to be
    attributed to a specific payment. Current model associates refunds
    only with Order; keep that unless the business requires
    payment-level allocation.

### Reservation

The existing model already supports `ACTIVE`, `CONSUMED`, and
`RELEASED`. Preserve terminal reservation rows for audit history.

### Idempotency

Add a durable idempotency model/table or unique key fields with scope,
user, request fingerprint, result resource, and timestamps.

### Indexes

Review/add indexes for common worker queries:

-   Order: `(source, status, paymentSubmissionDeadline)` plus
    `deletedAt` as appropriate.
-   Payment: `(orderId, status, deletedAt, createdAt)`.
-   Reservation: existing `(orderId, status)` and
    `(productVariantId, status)` patterns.
-   Ensure idempotency key is unique in its scope.

Use actual PostgreSQL naming and migration conventions in the
repository.

------------------------------------------------------------------------

## 14. Proposed API surface (names are placeholders)

These are simple proposed contracts to make frontend/backend
responsibilities clear. Match them to existing route conventions before
implementation.

  -----------------------------------------------------------------------------------------
  Operation               Proposed endpoint                         Notes
  ----------------------- ----------------------------------------- -----------------------
  Customer creates order  `POST /api/orders`                        Idempotency-Key;
                                                                    creates order +
                                                                    reservations

  Customer submits proof  `POST /api/orders/:orderCode/payments`    Multipart image; own
                                                                    order only

  Customer lists own      Existing customer order list route        Include payment/refund
  orders                                                            history and deadline

  Customer edits pending  `PATCH /api/payments/:paymentId`          Own PENDING record only
  proof                                                             

  Customer deletes        `DELETE /api/payments/:paymentId`         Own PENDING record only
  pending proof                                                     

  Admin lists payments    Existing Admin payment list route         Include filters

  Admin approves payment  Existing/proposed                         Verified amount
                          `PATCH /api/admin/payments/:id/approve`   required

  Admin rejects payment   Existing/proposed                         Reason/note
                          `PATCH /api/admin/payments/:id/reject`    

  Admin voids payment     Existing/proposed                         Void reason required
                          `PATCH /api/admin/payments/:id/void`      

  Admin creates           Existing Admin payment create route       Image optional; amount
  cash/manual payment                                               required

  Admin creates refund    Existing Admin refund create route        Amount + reason; image
                                                                    optional

  Admin voids refund      Existing/proposed                         Preserve audit history
                          `PATCH /api/admin/refunds/:id/void`       

  Admin pending alert     `GET /api/admin/orders/alerts`            Count \>24h pending
                                                                    review
  -----------------------------------------------------------------------------------------

### Common API rules

-   Use the project's existing response envelope and error conventions.
-   Use `401` for unauthenticated requests, `403` for forbidden
    ownership/role, `404` for missing resources, `409` for
    state/idempotency/stock conflicts, and `422` (or the existing
    validation convention) for invalid fields.
-   Do not leak whether another customer's order exists when checking
    ownership.
-   Return structured stock conflict details.
-   Return the current resource state on state conflict where safe and
    useful.
-   Do not expose storage secrets or internal provider credentials.

------------------------------------------------------------------------

## 15. Error and edge-case checklist

Implementation must account for these cases:

### Checkout and stock

-   Two customers attempt to reserve the last available unit
    simultaneously.
-   Cart contains the same variant more than once.
-   Variant was deleted/deactivated between cart display and checkout.
-   Requested quantity is zero, negative, fractional, or too large.
-   One item is unavailable among several: entire order transaction
    rolls back.
-   Client sends a forged price or total.
-   Network timeout occurs after backend successfully creates the order;
    retry with the same idempotency key returns the original order.
-   Same idempotency key is reused with a different payload; return
    conflict.
-   Database transaction fails after some variants were reserved; all
    increments and rows roll back.
-   Inventory adjustment tries to reduce stock below reserved quantity.

### Payment submission

-   Customer double-clicks submit.
-   Payment API succeeds but client times out; retry returns the same
    Payment.
-   Screenshot upload succeeds but database write fails; clean up
    orphaned image.
-   Database record succeeds but image storage cleanup/processing fails;
    provide retryable cleanup or a safe compensating action.
-   Customer tries to submit payment for another user's order.
-   Customer tries to submit after deadline.
-   Customer submits at the exact deadline boundary; use the defined
    database-time rule.
-   Customer submits while worker is expiring the order; Order row lock
    decides the winner.
-   Payment proof is PENDING at deadline; worker must not cancel.
-   Customer attempts to edit/delete an approved/rejected/voided
    payment; reject.
-   Customer tries to provide an amount; ignore/reject it according to
    validation contract.

### Queue/Cron/Admin concurrency

-   BullMQ and Cron select the same order simultaneously.
-   BullMQ retries after successful cancellation.
-   Cron runs while a worker transaction is still processing.
-   Redis is down when order creation commits.
-   Process crashes after order commit but before enqueue.
-   Delayed job runs early.
-   Worker runs late.
-   Admin accepts/rejects/cancels while worker is expiring.
-   Admin edits order items while worker is expiring.
-   Two Admins update the same order from stale screens.
-   Customer payment submission races with expiration.
-   Worker releases one reservation while another process tries to
    consume/release it.
-   A reservation is already `RELEASED` or `CONSUMED`; never decrement
    reserved again.
-   One variant update fails during multi-item release/consume; roll
    back the entire transaction.

### Payments and refunds

-   Two Admins approve payments concurrently and would otherwise overpay
    the order.
-   Payment amount is missing/invalid at approval.
-   Payment amount exceeds outstanding balance.
-   Refund exceeds approved payments less prior successful refunds.
-   Two refunds are created concurrently.
-   Pending payment is rejected; rejected proof remains immutable.
-   Approved payment is voided; original ledger entry remains and
    reversal is created once.
-   Pending payment is not allowed to create a void reversal.
-   Pending refund is not allowed to create a successful-refund
    reversal.
-   Repeated approve/reject/void calls are handled safely.
-   Soft-deleted payments/refunds are excluded from totals.
-   Ledger record and financial status change must commit or roll back
    together.
-   Payment status recalculation must be based on current database
    aggregates, not stale in-memory values.

### Admin and customer views

-   Customer sees only their own orders/payments/refunds.
-   Admin sees enough information to review proof and reasons.
-   A rejected payment is visually and textually distinct from a voided
    payment.
-   A submitted PENDING proof prevents the no-payment expiry job.
-   Admin pending-review alert does not cancel the order.
-   An order with no payment past deadline is clearly shown as cancelled
    with the reason.
-   Customer can retry proof submission without accidentally creating a
    second order.

------------------------------------------------------------------------

## 16. Transaction and locking conventions

To keep concurrency behavior understandable, use shared domain services
rather than duplicating logic across controllers/workers.

Recommended shared services:

-   `reserveOrderInventory(tx, orderItems)`
-   `releaseActiveReservations(tx, orderId, reason)`
-   `consumeActiveReservations(tx, orderId)`
-   `cancelCustomerOrderIfUnpaid(orderId, source)`
-   `createCustomerPaymentProof(...)`
-   `approvePayment(...)`
-   `voidPayment(...)`
-   `createRefund(...)`
-   `voidRefund(...)`
-   `recalculateOrderPaymentStatus(tx, orderId)`

Rules:

1.  Controllers validate transport-level input and call services.
2.  BullMQ and Cron call the same domain service as Admin/customer
    flows.
3.  All state transitions re-read and validate current database state
    inside the transaction.
4.  Acquire locks in a consistent order to reduce deadlocks.
5.  Do not perform network/storage/email/Redis calls while holding
    database locks.
6.  Use conditional updates and affected-row counts as guards.
7.  Keep reservation/ledger writes in the same transaction as the state
    change they represent.
8.  Use retry handling for PostgreSQL serialization/deadlock errors only
    where the operation is safe and idempotent.
9.  Never swallow transaction errors and continue with partial work.
10. Log conflicts as expected outcomes when appropriate; do not report
    them as successful changes.

### Transaction isolation

For this application's expected scale, PostgreSQL transactions with
row-level locks and conditional updates should be sufficient for the
core workflows. `SERIALIZABLE` isolation may be used selectively if a
workflow requires it, but do not apply it everywhere without testing
retry behavior.

Prisma's normal transaction wrapper does not automatically solve
stale-read races. Use parameterized raw SQL for `SELECT ... FOR UPDATE`
when necessary, or a correct compare-and-set update strategy.

------------------------------------------------------------------------

## 17. Suggested implementation order

Implement in small reviewable stages:

1.  **Schema and shared types**
    -   Add payment deadline and payment image fields.
    -   Decide nullable Payment amount.
    -   Add idempotency persistence.
    -   Add audit/void fields only if needed.
    -   Create and verify migrations.
2.  **Inventory reservation core**
    -   Implement atomic availability update.
    -   Aggregate duplicate variant IDs.
    -   Add shared reserve/release/consume services.
    -   Preserve reservation history.
    -   Fix inventory decrement invariant.
3.  **Order creation**
    -   Add order idempotency.
    -   Create order/items/reservations in one transaction.
    -   Persist payment deadline.
    -   Return structured insufficient-stock response.
4.  **Customer payment submission**
    -   Add separate payment proof endpoint.
    -   Move screenshot storage to Payment.
    -   Add payment idempotency.
    -   Add ownership/deadline/state validation.
    -   Update customer order history.
5.  **Expiration pipeline**
    -   Add BullMQ delayed job.
    -   Add shared idempotent expiration service.
    -   Add Cron reconciliation.
    -   Add lock-first Admin order update and payment submission
        behavior.
    -   Test all race scenarios.
6.  **Admin payment and refund safety**
    -   Enforce balance checks inside transactions.
    -   Make approve/reject/void transitions guarded and idempotent.
    -   Ensure ledger writes and status changes are atomic.
    -   Add refund balance validation and void/reversal semantics.
7.  **Frontend**
    -   Implement three-step checkout UI.
    -   Implement payment/refund history.
    -   Implement pending proof edit/delete rules.
    -   Implement Admin pending-review alert.
    -   Add clear conflict and deadline messages.
8.  **Tests**
    -   Unit-test calculation and transition helpers.
    -   Integration-test database transactions and idempotency.
    -   Run concurrent integration tests against PostgreSQL for stock,
        payment approval, cancellation, and reservation release.
    -   Test worker and Cron invoking the same expiration service.
    -   Test Admin update racing with expiration.
    -   Test payment submission racing with expiration.

------------------------------------------------------------------------

## 18. Required test scenarios

At minimum, add tests for:

1.  Two concurrent orders competing for the last unit: only one
    succeeds.
2.  Duplicate variant IDs are aggregated before reservation.
3.  One unavailable item rolls back all order/reservation changes.
4.  Same order idempotency key returns the same order.
5.  Same key with different payload returns conflict.
6.  Payment submission retry returns the same Payment.
7.  Customer cannot submit payment for another customer's order.
8.  Customer cannot submit after the deadline.
9.  PENDING payment submitted before deadline prevents expiration.
10. BullMQ and Cron process the same order concurrently: one
    cancellation/release only.
11. Admin update and expiration race: only one valid state transition
    wins.
12. Payment submission and expiration race: either payment is accepted
    before deadline and order remains, or expiration wins and payment is
    rejected; never both.
13. Releasing an already released reservation does not decrement
    reserved again.
14. Consuming an already consumed/released reservation does not
    decrement stock again.
15. Admin inventory decrement cannot make stock lower than reserved.
16. Two Admin payment approvals cannot overpay the order.
17. Two refund creations cannot exceed refundable balance.
18. Voiding payment/refund creates one reversal only.
19. Ledger entries and payment/refund state changes roll back together.
20. Admin pending-review alert counts orders but never mutates them.

------------------------------------------------------------------------

## 19. Decisions to confirm before implementation

These points should be confirmed against the actual project conventions
and business rules:

1.  Exact existing route names and response envelope for customer
    orders, Admin payments, and Admin refunds.
2.  Exact payment methods and which one is used for customer
    bank-transfer proof.
3.  Whether a customer-submitted PENDING Payment has `amount = null`
    until Admin approval (recommended) or another explicit
    representation.
4.  Whether Admin cash payment is created as SUCCESS immediately.
5.  Whether refunds are immediately SUCCESS or require a PENDING
    approval step.
6.  Exact payment submission deadline duration and whether it is
    configurable by environment/database setting.
7.  Which order statuses are eligible for automatic no-payment
    cancellation (recommended: customer-source PENDING/ACCEPTED only).
8.  What should happen after a submitted proof is rejected: customer
    resubmission window or Admin decision.
9.  Whether overpayment is always rejected or excess payment is allowed
    and refunded.
10. Whether refunds need to reference a specific Payment or only the
    Order.
11. Whether Admin order creation and cash payment creation must be one
    atomic operation.
12. Whether `REJECTED -> PENDING` reopening remains supported and, if
    so, the exact re-reservation behavior.

------------------------------------------------------------------------

## 20. Definition of done

The feature is complete when:

-   Checkout creates one Order and all reservations atomically.
-   Stock cannot be oversold through concurrent requests.
-   Customer screenshot submission is a separate idempotent operation.
-   A pending submitted payment prevents no-payment auto-cancellation.
-   BullMQ delayed jobs and Cron reconciliation share one safe
    cancellation service.
-   Queue, Cron, Admin updates, and customer payment submissions cannot
    double-release reservations or overwrite each other's state based on
    stale reads.
-   Reservations are consumed/released exactly once and retained for
    audit.
-   Payment and refund totals are derived only from eligible successful
    records.
-   Concurrent approvals/refunds cannot exceed the allowed financial
    balances.
-   Ledger entries remain consistent with payment/refund state changes.
-   Customer and Admin UIs show payment/refund history and meaningful
    status/reason text.
-   Admin pending-review alerts are informational only.
-   The required concurrency and failure-path tests pass.

------------------------------------------------------------------------

**End of specification.**
