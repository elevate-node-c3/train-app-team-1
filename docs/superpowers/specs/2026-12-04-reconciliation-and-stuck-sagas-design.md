# Design: Reconciliation, Stuck-Saga Sweeper, Audit Report & Dead-Letter Tools (PLAT-4)

**Date:** 2026-12-04
**Branch:** `feat/TA-115-Reconciliation-and-stuck-sagas`
**Status:** Approved

---

## 1. Intent & Why

ENR passengers must never end up charged without a ticket (Requirements §6.5) or holding an active ticket without a valid charge (BR-35). When webhooks drop, services crash mid-saga, or background RabbitMQ consumers exhaust their retries, the system must detect and reconcile the gap automatically—before a traveller phones support—and give operators an auditable, role-protected toolbox to inspect findings, manually sweep stuck sagas, and safely replay dead-lettered events.

---

## 2. Goals, Non-Goals & Anti-Goals

### Goals
1. **Scheduled & On-Demand Stripe Reconciliation (`RECONCILE`):**
   - Run frequently over a recent window (default every 5 minutes over the last 2 hours) and daily over a longer window (default every 24 hours over the last 48 hours), plus an operator-triggered manual run.
   - Page Stripe's API directly (`paymentIntents.list` and `refunds.list`), never trusting local state alone (D13).
   - Compare Stripe charges/PaymentIntents and refunds against `payment` (`payment_charge`, `refund`, `refund_attempt`) and `booking` (`booking_draft`, `ticket`).
   - Honour a grace period (default 60 seconds) so in-flight payments/webhooks are never raced.
   - Repair safely & idempotently under a distributed DB lock:
     - **Stripe succeeded, ENR has no tickets:** finish the booking under BR-36 (`SettleHold` → same seats, new seats in same class + traveller notice, or full refund including fee + traveller notice).
     - **ENR has pending refund, missing at Stripe:** issue the refund using the original attempt's `stripeIdempotencyKey` (so at most one refund is ever created at Stripe).
     - **Stripe refund succeeded, matches pending/lost-webhook ENR refund:** mark `refund` as `refunded` with **Stripe's refund date** (`created` converted to `Africa/Cairo` civil date, BR-46), update `payment_charge` if full booking refund, and emit `payment.refund.completed` (`reconciled: true`).
   - Flag-only (never auto-fix) discrepancies that require human investigation:
     - **Tickets exist with no successful charge at Stripe:** flag & raise alert; **never** auto-void a ticket.
     - **Stripe refund matches no ENR refund (e.g., manual Stripe dashboard refund):** flag & raise alert.
     - **Charge amount or currency differs from booking's locked `totalPiastres` / `'EGP'`:** flag; never auto-adjust.
   - **Half data repairs nothing:** if Stripe or `booking` becomes unreachable while gathering verification snapshots or mid-run, stop immediately, record the failure reason on the run, and repair nothing unverified.
2. **Stuck-Saga Sweeper (`SWEEP`):**
   - Automatic sweeper (integrated with `BookingFlowWorker` & `TripDisruptionWorker`) **plus** an operator-triggered manual sweep API (`POST /api/v1/operations/sagas/sweep`).
   - Define overdue thresholds for every non-final `booking_draft` state and OPS-2 `trip_cancellation_run` state.
   - For each overdue saga, **either** resume forward **or** compensate backward—never both—using the same idempotent operations and DB-guarded transitions so a simultaneous sweep and late webhook resolve to a single outcome.
   - **Give up loudly (parking):** stop retrying forever after a bounded number of failed attempts (`MAX_SAGA_ATTEMPTS`, default 12), park the saga in an operator-visible parked state with its reason, and let operators manually unpark/retry it after fixing the cause.
3. **Audit Report (`REPORT`):**
   - Record every reconciliation run, every discrepancy found, and every repair/sweep/replay action (what, why, state before & after, and whether a `job` or an `operator` acted).
   - Expose a unified operator-only report endpoint (`GET /api/v1/operations/reconciliation/report`).
4. **Dead-Letter Queue Inspection & Replay (`DEAD LETTERS`):**
   - Across every event-consuming service (`gateway`, `catalog`, `inventory`, `booking`, `payment`, `notification`; `identity` returns an empty list uniformly), persist dead-letter metadata alongside RabbitMQ `<queue>.dlq`.
   - Operators can list dead letters (event type, failure reason, attempts, correlation ID, first & last failure timestamps, with personal data masked via `redactPii`) and replay either a single message or all messages in one queue.
   - Replayed messages traverse the normal `EventConsumerService` + `processed_event` inbox deduplication (replaying an already-handled/skipped message changes nothing), and if a replayed message fails again it routes immediately back to the DLQ without looping.
   - Guard `BookingConfirmedConsumer` in `notification` so replaying a dead-lettered `booking.confirmed` after the trip was cancelled skips sending active-ticket emails/reminders.
5. **Domain Events:** Publish audit/notification domain events via transactional outbox:
   - `payment.reconciliation.discrepancy-found`
   - `payment.reconciliation.discrepancy-repaired`
   - `booking.saga.swept`
   - `platform.dead-letter.replayed`
6. **Strict Access Control:** All report, manual reconcile, manual sweep, unpark, and dead-letter endpoints require `@RequireRole('operator')`; any traveller token receives `403 Forbidden`.

### Non-Goals
- Automatic adjustment of Stripe fees, payouts, or currency conversion rates.
- Automatic voiding of tickets when Stripe has no matching charge (explicitly forbidden).
- Replacing existing `PaymentRecoveryWorker` fast webhook/intent/refund loops (they continue running every 2 seconds as the fast path; scheduled reconciliation is the safety net comparing Stripe's ledger with both `payment` and `booking`).

### Anti-Goals
- Modifying or repairing records after partial Stripe pagination failure.
- Exposing raw unmasked PII (emails, names, National IDs, client secrets) in dead-letter listings or audit logs.
- Allowing a traveller token to query reconciliation reports, trigger sweeps, or inspect/replay dead letters.
- Violating `architecture-boundaries.spec.ts` (cross-app TypeScript imports) or `test/skeleton/apps.spec.ts` (standalone module compilation).

---

## 3. Existing Constraints & Decisions

1. **Monorepo Boundaries (`test/unit/architecture-boundaries.spec.ts`):** Apps never import one another; shared code flows one-way (`contracts <- common <- messaging`). Cross-service calls use gRPC (`@app/contracts` proto files) and RabbitMQ (`@app/messaging`).
2. **Feature Layout (`test/unit/feature-module-boundaries.spec.ts`):** Controllers end in `.controller.ts` or `.grpc.controller.ts` and never import TypeORM/repositories directly; entities live in `entities/` and import only `typeorm`, `@app/contracts`, and relative entity/config files; single-file groups live at the module root while 2+ files of a kind live in `controllers/`, `services/`, `repositories/`, `consumers/`, etc.; `process.env` reads live only in `config/`, `main.ts`, and `*.module.ts`.
3. **Standalone Compilation (`test/skeleton/apps.spec.ts`):** Every root app module (`GatewayModule`, `CatalogModule`, `IdentityModule`, `InventoryModule`, `BookingModule`, `PaymentModule`, `NotificationModule`) must compile in isolation with `Test.createTestingModule`.
4. **Route Security (`test/unit/route-access-levels.spec.ts`):** Every HTTP route on `gateway` must declare `@Public()`, `@RequireAccess(...)`, or `@RequireRole(...)`. All new operator routes live under `OperationsController` with `@RequireRole('operator')`.
5. **Multiple Consumer Modules per App:** `booking`, `notification`, `catalog`, and `inventory` register `EventConsumerService` + `EventFailureRouter` in multiple feature modules. Therefore, `DeadLetterStorePort` must use `DataSourceInitializer` (matching `TypeOrmProcessedEventStore` and `TypeOrmOutboxRepository`) and be `@Optional()` on `EventFailureRouter` so existing unit tests stay backwards-compatible while all production consumers write to that service's single `dead_letter_message` table.

---

## 4. Approaches Considered

- **Chosen — Approach 1: Service-Owned Coordinators + Shared `@app/messaging` DLQ Ledger.**
  - `payment` owns Stripe reconciliation (it already owns `StripeService` and `PaymentRecoveryWorker`) and talks to `booking` over gRPC for booking/ticket verification and BR-36 completion.
  - `booking` owns the stuck-saga sweeper (it already owns `BookingFlowWorker`, `BookingConfirmationService`, `TripDisruptionWorker`, and `SettleHold` / `CancelCharge` clients) and persists sweep audits & parked states.
  - `@app/messaging` owns `dead_letter_message` persistence + `DeadLetterGrpcController`, wired into every service's existing gRPC server alongside `HealthGrpcController`, while `gateway` aggregates `REPORT`, manual `RECONCILE`, manual `SWEEP`, `UnparkSaga`, and `DEAD LETTERS` under `@RequireRole('operator')`.
- **Rejected — Central Orchestrator in `gateway` + Stateless AMQP `basic.get` DLQ Inspection:** Would turn `gateway` from a stateless HTTP edge into a stateful Stripe batch coordinator transferring paged datasets over gRPC, and AMQP `basic.get` + `nack` lacks atomic pagination, durable first/last failure history, and concurrent safety.
- **Rejected — Pure Event Choreography for Reconciliation:** Cannot synchronously verify "tickets exist without a Stripe charge" or guarantee "half data repairs nothing" if `booking` is down mid-run.

---

## 5. Architecture & Component Design

### 5.1 Reconciliation (`RECONCILE` — `payment` ↔ `booking` ↔ `inventory` ↔ `notification`)

#### A. Scheduling, Distributed Lock & Config (`apps/payment`)
New config helpers in `apps/payment/src/config/reconciliation.settings.ts`:
- `RECONCILE_ENABLED`: default `true` (follows `PAYMENT_RECOVERY_ENABLED !== 'false'` or explicit `RECONCILE_ENABLED !== 'false'`).
- `RECONCILE_RECENT_INTERVAL_MS`: default `300_000` (5 min).
- `RECONCILE_RECENT_WINDOW_MINUTES`: default `120` (2 hours).
- `RECONCILE_DAILY_INTERVAL_MS`: default `86_400_000` (24 hours).
- `RECONCILE_DAILY_WINDOW_HOURS`: default `48` (48 hours).
- `RECONCILE_GRACE_PERIOD_SECONDS`: default `60` (any Stripe object or ENR record created inside `(runStartedAt - gracePeriodSeconds, runStartedAt]` is ignored).

`StripeReconciliationWorker` (`apps/payment/src/modules/charges/workers/stripe-reconciliation.worker.ts`) schedules recent and daily runs (stopping cleanly on shutdown) and delegates to `StripeReconciliationService.run({ windowType, actorType, actorAccountId, correlationId })`.

**Idempotency & Multi-Instance Concurrency:**
- Before starting work, `StripeReconciliationService` acquires a Postgres session advisory lock (`pg_try_advisory_lock(hashtext('enr:stripe-reconciliation'))`)—with an explicit in-process mutex as well—so two `payment` instances (or overlapping recent/daily/manual triggers) never execute reconciliation simultaneously. If another run holds the lock:
  - An automatic scheduled tick skips cleanly (`skipped_locked`).
  - A manual operator trigger (`POST /api/v1/operations/reconciliation/run`) waits briefly (up to 5s) for the lock and returns `409 Conflict` (`ErrorCode.CONFLICT`) if a run is still in progress rather than silently returning a stale/different-window summary.
- Every finding uses a deterministic `discrepancy_key` (e.g. `charged_without_tickets:{bookingReference}:{piId}`, `tickets_without_charge:{bookingReference}`, `refund_missing_at_stripe:{refundId}`, `refund_webhook_lost:{refundId}`, `unmatched_stripe_refund:{stripeRefundId}`, `unmatched_stripe_charge:{piId}`, `charge_amount_mismatch:{bookingReference}:{piId}`, `refund_amount_mismatch:{refundId}`, `refund_idempotency_expired:{refundId}`).
- Re-running the job twice in a row against the same window finds the same unresolved items or confirms previously repaired items are now clean—producing **zero duplicate repairs** and idempotent audit records (a finding already recorded with the same `discrepancy_key` and `status = 'flagged'` updates `last_seen_at` / `run_id` rather than multiplying open duplicate alerts, while each run links to the findings/repairs it observed or executed).

#### B. Stripe Paging (`StripeService`)
Add two paginated list helpers to `apps/payment/src/modules/cards/services/stripe.service.ts` (wrapped in `executeWithBreaker`):
- `listPaymentIntentsWindow({ createdGte, createdLte, startingAfter, limit })`: calls `stripeClient.paymentIntents.list({ created: { gte, lte }, limit: 100, ...(startingAfter ? { starting_after: startingAfter } : {}) })`, returning `{ data: PaymentIntentSnapshot[], hasMore: boolean }`.
- `listRefundsWindow({ createdGte, createdLte, startingAfter, limit })`: calls `stripeClient.refunds.list({ created: { gte, lte }, limit: 100, ...(startingAfter ? { starting_after: startingAfter } : {}) })`, returning `{ data: Stripe.Refund[], hasMore: boolean }`.
- Also add `StripeRefundSnapshot` carrying `id`, `amount`, `currency`, `status`, `created` (Unix seconds), `paymentIntentId`, `chargeId`, `metadata`, `failureReason`.

#### C. Cross-Service Booking Contract (`booking.proto` & `BookingReconciliationService`)
Add internal reconciliation RPCs to `libs/contracts/src/proto/booking.proto` (`BookingService`), callable by `payment` (which gets a `BOOKING_GRPC_URL` client in `ChargesModule`, defaulting to `booking:50051` and added to `docker-compose.yml` + `apps/payment/src/config/env.schema.ts`):
1. `GetReconciliationSnapshot(GetReconciliationSnapshotRequest { fromIso, toIso, bookingReferences[] })` → returns `bookings[]` where each item has:
   - `bookingReference`, `accountId`, `flowState`, `status`, `totalPiastres`, `currency`, `paymentReference`, `paymentSucceededAt`, `ticketCount`, `activeTicketCount`, `createdAt`, `updatedAt`.
   - Includes all `booking_draft` rows updated/created in `[fromIso, toIso]` OR with issued `ticket` rows created in `[fromIso, toIso]` OR explicitly matching `bookingReferences[]` extracted from Stripe PaymentIntent metadata.
2. `ReconcilePaidBooking(ReconcilePaidBookingRequest { bookingReference, paymentEventId, paymentReference, amountPiastres, currency, correlationId })` → triggers `beginConfirming` (if not yet started) and drives `BookingConfirmationService.run()` through `settle` → `confirm` / `beginRefunding` → `payRefund`, returning `{ outcome: 'CONFIRMED' | 'REALLOCATED' | 'REFUND_PENDING' | 'REFUNDED' | 'ALREADY_SETTLED' | 'PARKED' | 'MISMATCH', flowStateBefore, flowStateAfter, ticketCount, refundId }`.

*(Design Call — Internal Service Auth: Since `payment` and `booking` run on the private Compose gRPC mesh and `BookingService` already serves internal callers, `payment` passes `x-correlation-id` and optional `PAYMENT_BOOKING_SERVICE_KEY` header if configured; `booking` logs and propagates correlation IDs via `GrpcCorrelationInterceptor`.)*

#### D. Phase-1 Snapshot Gather & "Half Data Repairs Nothing"
At the start of `StripeReconciliationService.run()`:
1. Insert a `reconciliation_run` row (`status = 'running'`, `window_type`, `window_from`, `window_to`, `grace_cutoff`, `actor_type`, `actor_account_id`).
2. **Fetch all Stripe pages** (`paymentIntents` and `refunds` created in `[windowFrom, graceCutoff]`) completely into memory.
3. **Fetch `payment` local rows** (`payment_charge`, `refund`, `refund_attempt` in window + any `pending` refunds older than `graceCutoff`).
4. **Fetch `booking` snapshot** (`GetReconciliationSnapshot` for `[windowFrom, graceCutoff]` + all `bookingReference`s found in Stripe PI metadata).
5. **Failure rule:** If **any** Stripe page call or `GetReconciliationSnapshot` fails (network error, timeout, circuit open, gRPC unavailable), immediately abort before Phase 2, update `reconciliation_run` to `status = 'failed'`, `failure_reason = message`, `finished_at = now()`, and execute **zero** repairs.
6. **Mid-repair failure rule:** During Phase 2, if a Stripe or `booking` repair call fails due to dependency unavailability, immediately halt the remaining loop, record `status = 'failed'` with `failure_reason` and counts of items verified & repaired prior to the outage, and do not attempt unverified repairs; the next scheduled or manual run starts cleanly from scratch.

#### E. Phase-2 Comparison & Repair Matrix
Let `graceCutoffMs = runStartedAt - gracePeriodSeconds * 1000`. Skip any Stripe object whose `created * 1000 > graceCutoffMs`.

1. **Amount / Currency Mismatch (`CHARGE_AMOUNT_MISMATCH`):**
   - For each Stripe PaymentIntent matched to a `payment_charge` or `booking`: if `pi.status === 'succeeded'` and (`pi.amount !== expectedAmount` || `pi.amountReceived !== expectedAmount` || `pi.currency.toLowerCase() !== 'egp'`), **never** confirm or adjust. Record finding `FLAGGED`, log `ALERT`, and emit `payment.reconciliation.discrepancy-found`.

2. **Stripe Charge Succeeded, ENR Has No Tickets (`CHARGED_WITHOUT_TICKETS`) & Unmatched Charges (`UNMATCHED_STRIPE_CHARGE`):**
   - Triggered when a Stripe PaymentIntent (`created <= graceCutoff`) has `status === 'succeeded'`.
   - Lookup the booking via `pi.metadata.bookingReference` or `payment_charge.bookingReference`:
     - **If NO matching `booking_draft` and NO matching `payment_charge` exist:** flag `UNMATCHED_STRIPE_CHARGE` (`action: 'flagged'`, emit `payment.reconciliation.discrepancy-found`), never guessing or creating a phantom booking.
     - **If the booking is already `confirmed` (with tickets) or `refunded`:** healthy; no discrepancy.
     - **If `booking_draft` is `refunding` (`saga_step` in `refund_pending`, `refund_failed`):** already in BR-36 refund recovery; handled by the refund pass rather than re-triggering confirmation.
     - **If `booking_draft.parked_at IS NOT NULL`:** skip auto-retry; keep parked status & open flag visible to operators without re-driving.
     - **Otherwise (booking has `ticketCount === 0` and is in `awaiting_payment`, `seats_held`, `payment_starting`, `expired`, `abandoned`, `failed`, `confirming`, or `refunding`/`saga_step='refunding'`):**
       - First ensure `payment_charge` exists and reflects `succeeded` (binding `stripePaymentIntentId` even if `intent_creation_started_at` was null, or creating the missing `payment_charge` row from Stripe PI + `booking` snapshot so downstream BR-36 `RefundCharge`/cancellations always find a valid `payment_charge`), and record `reconciled:${pi.id}:succeeded` via `ChargeWebhookService`.
       - Then call `booking.ReconcilePaidBooking` over gRPC (`reconcileBeginConfirming` + `BookingConfirmationService.run()`). Unlike normal webhook `beginConfirming()` (which refuses `compensation_status = 'complete'`), explicit Stripe-verified `ReconcilePaidBooking` also accepts `flow_state = 'failed'` (e.g., trip cancelled pre-payment → goes straight to `refunding` with `REASON_TRIP_CANCELLED_BY_ENR`) and `charge_cancelled = true` (only when `tickets_issued_at IS NULL` and `flow_state !== 'refunded'`, clearing `charge_cancelled` because Stripe proved money was taken).
       - Under BR-36:
         - Same seats free or reallocated → `booking` issues tickets once, moves to `confirmed`, emits `booking.confirmed` (and `booking.seats-changed` if reallocated) → `notification` delivers tickets/seat-change notice.
         - `NO_SEATS` (or trip cancelled) → `booking` calls `RefundCharge` (`booking:{id}:refund`, full `totalPiastres` including booking fee) and `payment` creates/executes the refund (`payment.refund.completed` → `booking.refunded` → `notification` delivers full-refund notice).
       - Record finding + repair audit (`before: flowState`, `after: nextFlowState`, `action: 'repaired'`, `actorType`, `actorAccountId`) and emit `payment.reconciliation.discrepancy-found` + `payment.reconciliation.discrepancy-repaired`.

3. **Tickets Exist at ENR, No Successful Charge at Stripe (`TICKETS_WITHOUT_CHARGE`):**
   - For every booking in the snapshot with `activeTicketCount > 0` or `ticketCount > 0` (created `<= graceCutoff`) whose `bookingReference` did **not** match a `succeeded` PaymentIntent in the paged Stripe window:
   - Double-check directly against Stripe before flagging (in case the PaymentIntent was created prior to `windowFrom` or missed by window bounds): if `payment_charge.stripePaymentIntentId` exists, call `stripe.retrievePaymentIntent(id)`, else call `stripe.findPaymentIntentsForBooking(bookingReference)`. (If Stripe errors during this verification, halt the run as half-data failure!)
   - If Stripe truly has **no** `succeeded` PaymentIntent (or its status is `canceled`/`requires_payment_method`/missing):
     - **NEVER void or cancel the tickets.**
     - Record finding `TICKETS_WITHOUT_CHARGE` (`action: 'flagged'`, `severity: 'critical'`), log an `ERROR` alert, and emit `payment.reconciliation.discrepancy-found`.

4. **Refund Recorded `Pending` in ENR, Missing at Stripe (`REFUND_MISSING_AT_STRIPE`):**
   - For each `refund` row in `payment` with `status === 'pending'` and `created_at <= graceCutoff`:
   - Check Stripe's paged refunds (matching `metadata.refund_id === refund.id`, `stripeRefundId`, or `payment_intent` + `amount`).
   - **Older than `windowFrom` guard:** if `refund.created_at < windowFrom` and no match was in the paged window, perform a targeted unwindowed `stripe.listRefundsByPaymentIntent(charge.stripePaymentIntentId)` (or `retrieveRefund` if `stripeRefundId` exists) before concluding it is missing at Stripe! (If Stripe errors, halt the run.)
   - If still **absent** at Stripe:
     - Look up the refund's current `refund_attempt` (or create attempt #1 if somehow null) with its deterministic `stripeIdempotencyKey` (`${refund.requestKey}:${attempt.attemptNumber}`).
     - **24-hour idempotency key safety (`SAFE_WINDOW_MS`):** if `attempt.firstSubmittedAt !== null` AND `Date.now() - attempt.firstSubmittedAt >= 24 * 60 * 60 * 1000`, **do NOT call `stripe.createRefund`** (Stripe expires idempotency keys after 24h and re-calling risks a duplicate refund); instead flag `REFUND_IDEMPOTENCY_EXPIRED` (`action: 'flagged'`) for operator review.
     - Otherwise (`firstSubmittedAt === null` or within 24h), claim the attempt under lease (same guard as `RefundExecutionWorker`) and call `stripe.createRefund(...)` with **that exact same `stripeIdempotencyKey`**. (If the original call reached Stripe just outside our snapshot, Stripe's idempotency layer returns the existing refund and creates no duplicate.)
     - Update the `refund_attempt` (`submitted` or `succeeded`). If Stripe immediately returned `status === 'succeeded'`, mark the attempt `succeeded`, mark `refund` as `refunded` using Stripe's `created` timestamp (`cairoCivilDateOf(new Date(stripeRefund.created * 1000))`), mark charge fully refunded if `scope === 'booking'`, and emit `payment.refund.completed` (`reconciled: true`) in the same transaction.
     - Record finding + repair audit and emit `payment.reconciliation.discrepancy-found` + `payment.reconciliation.discrepancy-repaired`.

5. **Stripe Refund Succeeded, Not Recorded as `Refunded` in ENR (`REFUND_WEBHOOK_LOST` vs `UNMATCHED_STRIPE_REFUND`):**
   - For each Stripe refund with `status === 'succeeded'` (and `created <= graceCutoff`):
   - Match against ENR `refund` / `refund_attempt` by:
     1) `metadata.refund_id` / `metadata.attempt_id`
     2) `refund_attempt.stripe_refund_id`
     3) Fallback: `payment_charge.stripe_payment_intent_id === stripeRefund.payment_intent` where there is a single unambiguous `pending` refund matching `amountPiastres === stripeRefund.amount`.
   - **If matched to a `pending` (or `failed` unfinalized) ENR refund:**
     - Check amount & currency match (`stripeRefund.amount === refund.amountPiastres`, `currency === 'egp'`). If mismatch → flag `REFUND_AMOUNT_MISMATCH` (`action: 'flagged'`), never auto-adjust.
     - Otherwise, mark attempt `succeeded`, mark `refund` as `refunded` using **Stripe's refund date**: `cairoCivilDateOf(new Date(stripeRefund.created * 1000))` (BR-46), mark charge `refunded` if `scope === 'booking'`, and append `payment.refund.completed` (`reconciled: true`, `refundedAtCairoDate: stripeCairoDate`) to `outbox_event`!
     - Also update `RefundWebhookService.reconcile()` to use `cairoCivilDateOf(new Date(stripeRefund.created * 1000))` when `stripeRefund.created` is present rather than `new Date()`.
     - Note on notification:
       - `scope === 'booking'`: `booking`'s `RefundOutcomeConsumer` transitions `booking_draft` to `refunded` (storing `refundedAtCairoDate`) and appends `booking.refunded` → `BookingRefundedConsumer` emails the traveller.
       - `scope === 'ticket'` (`source = 'ticket_cancellation'`): `Notification`'s `RefundCompletedConsumer` sends the refund-completed email + inbox notification.
       - `scope === 'ticket'` (`source = 'trip_cancellation'`): `booking`'s `RefundOutcomeConsumer` updates `ticket.refundedAtCairoDate` and `trip_cancellation_run` progress. *(Design Call: if `payload.reconciled === true` and `source === 'trip_cancellation'`, keep existing `RefundCompletedConsumer` behavior or add a non-breaking note—keep existing `RefundCompletedConsumer` test expectations intact unless needed; `booking`'s `BookingRefundedConsumer` and `RefundCompletedConsumer` already cover money movement notifications!)*
     - Record finding + repair audit (`before: 'pending'`, `after: 'refunded'`, `stripeDate: stripeCairoDate`) and emit `payment.reconciliation.discrepancy-found` + `payment.reconciliation.discrepancy-repaired`.
   - **If matched to NOTHING in ENR (e.g., manual refund in Stripe dashboard):**
     - Record finding `UNMATCHED_STRIPE_REFUND` (`action: 'flagged'`), log `ALERT`, and emit `payment.reconciliation.discrepancy-found`. Never synthesize fake booking cancellations.

---

### 5.2 Audit Storage & Unified `REPORT` (`payment` + `booking` + `gateway`)

#### `payment` Audit Tables (Migration in `apps/payment`)
1. `reconciliation_run`:
   - `id uuid PRIMARY KEY`
   - `window_type varchar(16) NOT NULL` (`'recent' | 'daily' | 'manual'`)
   - `window_from timestamptz NOT NULL`
   - `window_to timestamptz NOT NULL`
   - `grace_cutoff timestamptz NOT NULL`
   - `status varchar(16) NOT NULL` (`'running' | 'completed' | 'failed'`)
   - `actor_type varchar(16) NOT NULL` (`'job' | 'operator'`)
   - `actor_account_id text NULL`
   - `correlation_id text NOT NULL`
   - `stripe_intents_scanned integer NOT NULL DEFAULT 0`
   - `stripe_refunds_scanned integer NOT NULL DEFAULT 0`
   - `findings_count integer NOT NULL DEFAULT 0`
   - `repairs_count integer NOT NULL DEFAULT 0`
   - `failure_reason text NULL`
   - `started_at timestamptz NOT NULL DEFAULT now()`
   - `finished_at timestamptz NULL`
2. `reconciliation_audit_entry`:
   - `id uuid PRIMARY KEY`
   - `run_id uuid NOT NULL REFERENCES reconciliation_run(id) ON DELETE CASCADE`
   - `discrepancy_key text NOT NULL`
   - `category varchar(48) NOT NULL` (`'CHARGED_WITHOUT_TICKETS' | 'TICKETS_WITHOUT_CHARGE' | 'REFUND_MISSING_AT_STRIPE' | 'REFUND_WEBHOOK_LOST' | 'UNMATCHED_STRIPE_REFUND' | 'UNMATCHED_STRIPE_CHARGE' | 'CHARGE_AMOUNT_MISMATCH' | 'REFUND_AMOUNT_MISMATCH' | 'REFUND_IDEMPOTENCY_EXPIRED'`)
   - `action varchar(24) NOT NULL` (`'repaired' | 'flagged'`)
   - `booking_reference uuid NULL`
   - `payment_reference uuid NULL`
   - `refund_id uuid NULL`
   - `stripe_object_id text NULL`
   - `reason text NOT NULL`
   - `before_state jsonb NOT NULL`
   - `after_state jsonb NOT NULL`
   - `actor_type varchar(16) NOT NULL` (`'job' | 'operator'`)
   - `actor_account_id text NULL`
   - `correlation_id text NOT NULL`
   - `occurred_at timestamptz NOT NULL DEFAULT now()`
   - Partial unique/dedup index or lookup on `(run_id, discrepancy_key)` plus open-flag deduplication across repeated runs (`reconciliation_flag` or checking active unresolved `discrepancy_key` so repeated identical runs record the exact same finding set without creating endless duplicate unresolved flags—see note below).

*(Design Call on Idempotent Repeat Reporting: To satisfy "Running a job twice, or on two instances at once, produces the same findings and one repair each", maintain a `reconciliation_finding` table keyed uniquely by `discrepancy_key` (`status: 'open' | 'repaired' | 'flagged'`, `last_run_id`, `before_state`, `after_state`, `reason`, `actor_type`, `actor_account_id`, `first_detected_at`, `last_detected_at`, `repaired_at`), PLUS per-run `reconciliation_audit_entry` rows with `UNIQUE (run_id, discrepancy_key)` and only recording a new repair audit when a state transition actually happened. That way, reading active/all findings after 1 run vs 2 runs returns identical findings and exactly 1 repair!)*

#### `booking` Saga Sweep Audit Table (`saga_sweep_audit`)
- `id uuid PRIMARY KEY`
- `sweep_run_id uuid NOT NULL`
- `target_type varchar(24) NOT NULL` (`'booking_draft' | 'trip_cancellation_run'`)
- `target_id uuid NOT NULL`
- `flow_state_before varchar(32) NOT NULL`
- `saga_step_before varchar(32) NULL`
- `flow_state_after varchar(32) NOT NULL`
- `saga_step_after varchar(32) NULL`
- `action varchar(24) NOT NULL` (`'resumed' | 'compensated' | 'parked' | 'unparked'`)
- `reason text NOT NULL`
- `attempts integer NOT NULL`
- `actor_type varchar(16) NOT NULL` (`'job' | 'operator'`)
- `actor_account_id text NULL`
- `correlation_id text NOT NULL`
- `occurred_at timestamptz NOT NULL DEFAULT now()`

#### Unified `REPORT` in `gateway` (`GET /api/v1/operations/reconciliation/report`)
`gateway`'s `OperationsController` queries:
- `payment` (`GetReconciliationReport` gRPC): recent `reconciliation_run`s, `reconciliation_finding` / `reconciliation_audit_entry` items (with filters: `from`, `to`, `category`, `action`, `actorType`, `limit`).
- `booking` (`GetSagaSweepReport` gRPC): `saga_sweep_audit` entries and currently `parked` sagas (`booking_draft` and `trip_cancellation_run`).
Returns a structured report containing `runs`, `findingsAndRepairs`, `sagaSweeps`, `parkedSagas`, and `summary` counts.

---

### 5.3 Stuck-Saga Sweeper (`SWEEP` — `apps/booking`)

#### A. Overdue Definitions for Every Non-Final State
Configure overdue thresholds in `apps/booking/src/config/saga-sweeper.settings.ts` (overridable by env vars for tests, e.g. `SAGA_OVERDUE_SECONDS`, `SAGA_MAX_ATTEMPTS`):

| Aggregate & State | Expected Max Duration / Overdue Condition | Sweeper Action (Resume or Compensate — Never Both) |
|---|---|---|
| `booking_draft`: `quote_pending`, `price_locked`, `hold_pending` | `updated_at <= now() - 60s` (default) with no active lease | **Resume** `BookingFlowService.advance(id)` (or `failBeforeHold` / `failAfterHold` + compensate if unrecoverable) |
| `booking_draft`: `seats_held` | `expires_at <= now()` (hold expired) | **Compensate**: transition `seats_held → expired` (`compensation_status = 'pending'`), release hold, emit `booking.expired-before-payment` |
| `booking_draft`: `payment_starting` | `expires_at <= now()` **or** `updated_at <= now() - 60s` | If `expires_at > now()`: **Resume** `startPayment(id)`. If `expires_at <= now()`: **Compensate** (`expireIfDue` → `releaseHold` + `startCharge`/`cancelCharge` at Stripe) |
| `booking_draft`: `awaiting_payment` | `expires_at + SAGA_AWAITING_PAYMENT_MARGIN_SECONDS <= now()` (default `30s`) and `payment_succeeded_at IS NULL` | **Compensate**: expire booking, `releaseHold`, `cancelPaymentIntent` at Stripe (`booking:{id}:cancel`) so it cannot succeed later. If `cancelCharge` returns `ALREADY_SUCCEEDED`, trigger late-payment verification (`beginConfirming` via `ChargeWebhookService` / `PaymentSucceeded` path) rather than cancelling |
| `booking_draft`: `expired`, `abandoned`, `failed` (`compensation_status = 'pending'`) | `compensation_next_attempt_at <= now()` or `updated_at <= now() - 60s`, and `payment_succeeded_at IS NULL` | **Compensate**: complete `releaseHold` + `cancelCharge` |
| `booking_draft`: `confirming` (`payment_recorded`, `settled`) | `payment_succeeded_at IS NOT NULL` and (`resume_next_attempt_at <= now()` or `updated_at <= now() - 60s`) | **Resume**: run `BookingConfirmationService.run(id)` (`SettleHold` → issue tickets + `confirmed` + outbox, or `beginRefunding`) |
| `booking_draft`: `refunding` (`refunding`, `refund_pending`, `refund_failed`) | `saga_step = 'refunding'` stalled (`updated_at <= now() - 60s`) or `saga_step = 'refund_pending'` overdue (`updated_at <= now() - 300s`) | **Resume**: if `refunding`, call `BookingConfirmationService.run(id)`; if `refund_pending`, call `payment.RefundCharge` / check refund status over gRPC (`GetRefundStatus` or `RefundCharge` idempotent query) and settle if `REFUNDED` |
| `trip_cancellation_run`: `discovering`, `voiding` | `updated_at <= now() - 120s` and lease expired | **Resume**: `TripDisruptionService.driveCancellationRun()` |
| `trip_cancellation_run`: `awaiting_refunds` | `updated_at <= now() - 900s` (15m) | **Resume**: inspect voided tickets with `refund_status = 'pending'`, query `payment` for their refund status (`GetRefundStatusesByTickets` or `RefundCharge`), sync progress, finish or escalate/park if stuck past max sweep attempts |

*(Sweeper Ownership of `awaiting_payment` Expiry: `BookingFlowRepository.expireAllDue()` narrows its `WHERE` clause to `flow_state IN ('seats_held', 'payment_starting')` so `BookingFlowWorker.expireDue()` only fast-expires pre-PI states at `expires_at <= now()`. `awaiting_payment` stays open during the `SAGA_AWAITING_PAYMENT_MARGIN_SECONDS` window (default `30s`, overridable to `0s` in tests) to avoid racing late 3DS/webhooks; once `expires_at + margin <= now()`, the stuck-saga sweeper owns expiring it, releasing the hold, cancelling the PaymentIntent, writing `saga_sweep_audit`, and publishing `booking.saga.swept`. Meanwhile, explicit `inventory.hold.expired` events (`expireByHoldId`) and synchronous traveller endpoints (`expireIfDue`) still expire `awaiting_payment` immediately at `expires_at <= now()`.)*

#### B. Concurrency Guard: Sweeper vs Late Webhook
When `BookingFlowWorker` (or manual `SWEEP`) acts on an `awaiting_payment` saga at the exact instant a late `payment.charge.succeeded` webhook (`PaymentSucceededConsumer.handle` → `beginConfirming`) arrives:
1. Both execute guarded single-statement SQL transitions on `booking_draft` (`WHERE id = $1 AND flow_state IN (...) AND payment_succeeded_at IS NULL`):
   - **If `beginConfirming` commits first:** `flow_state` becomes `'confirming'`, `payment_succeeded_at = now()`, `compensation_status = 'none'`. The sweeper's `expireIfDue` (`WHERE flow_state IN ('seats_held','payment_starting','awaiting_payment')`) matches 0 rows and skips compensation!
   - **If the sweeper's `expireIfDue` commits first:** `flow_state` becomes `'expired'` (`compensation_status = 'pending'`).
     - If `beginConfirming` arrives right after `expireIfDue`: `beginConfirming` matches `'expired'` (`WHERE payment_succeeded_at IS NULL AND compensation_status <> 'complete' AND NOT charge_cancelled`) and atomically sets `flow_state = 'confirming'`, `payment_succeeded_at = now()`, `compensation_status = 'none'`, `hold_released = false`, `charge_cancelled = false`. Any concurrent `compensate()` step immediately sees `!isTerminal(draft)` or fails `COMPENSATION_GUARD` (`AND payment_succeeded_at IS NULL AND compensation_status = 'pending'`) on every write.
     - Even inside `compensate()`, `PaymentIntentService.cancelFor()` checks Stripe's live PaymentIntent status: if the customer's payment already succeeded at Stripe, `cancelFor()` refuses to mark it cancelled, records the verified succeeded intent, and returns `'ALREADY_SUCCEEDED'`—never producing a split "cancelled + confirmed" or "cancelled + unrefunded" outcome.
     - And if `cancelCharge()` truly cancelled the PaymentIntent at Stripe first and marked `charge_cancelled = true`, `compensation_status = 'complete'`, then live-webhook `beginConfirming()` refuses to move a completed cancellation (`AND compensation_status <> 'complete' AND NOT charge_cancelled`), whereas Stripe-verified `ReconcilePaidBooking` overrides only if Stripe itself proves `status === 'succeeded'` and `tickets_issued_at IS NULL`.
2. **Result:** Exactly one outcome—either confirmed/refunded under BR-36, or seats released + PaymentIntent cancelled—verified by a concurrent `Promise.all` integration test.

#### C. Bounded Attempts & Parking ("Give Up Loudly")
Add columns to `booking_draft` and `trip_cancellation_run`:
- `parked_at timestamptz NULL`
- `parked_reason text NULL`
- `parked_attempts integer NOT NULL DEFAULT 0` (or reuse `saga_attempts` / `compensation_attempts` / `sweep_attempts`).
- Add partial index `WHERE parked_at IS NOT NULL` for fast operator listing.

Behavior:
- `MAX_SAGA_ATTEMPTS` (default `12`, configurable via `SAGA_MAX_ATTEMPTS`).
- Previously `BookingFlowWorker` and `BookingFlowService` logged `"DEAD LETTER ... retry continues"` and kept retrying forever.
- **New behavior:**
  1. When `saga_attempts >= MAX_SAGA_ATTEMPTS` (on `confirming`/`refunding`), or `compensation_attempts >= MAX_SAGA_ATTEMPTS` (on `expired`/`abandoned`/`failed`), or `resume_attempts >= MAX_SAGA_ATTEMPTS` (on pre-payment states), or `trip_cancellation_run.sweep_attempts >= MAX_SAGA_ATTEMPTS`:
     - Set `parked_at = now()`, `parked_reason = lastError`, clear `lease_until`/`lease_owner` and `resume_next_attempt_at = NULL` / `compensation_next_attempt_at = NULL`.
     - Upsert `booking_compensation_dead_letter` (for `booking_draft`).
     - Insert a `saga_sweep_audit` row (`action = 'parked'`), log an `ERROR` alert (`PARKED: ...`), and append `booking.saga.swept` (`action: 'parked'`) to `outbox_event`.
  2. All automatic queries (`claimResumable`, `claimCompensable`, `expireAllDue`, `claimDueCancellationRun`, and `sweepOverdue`) filter `AND parked_at IS NULL`. **A parked saga is never retried automatically again.**
  3. Operators can view all parked sagas (`GET /api/v1/operations/sagas/parked` and inside `REPORT`) and manually unpark/retry one (`POST /api/v1/operations/sagas/:id/unpark`), which resets `parked_at = NULL`, `parked_reason = NULL`, resets the attempt counter to `0`, sets `next_attempt_at = now()`, audits (`action: 'unparked'`, `actorType: 'operator'`), and triggers execution.

#### D. Manual Sweep API
`POST /api/v1/operations/sagas/sweep` (`@RequireRole('operator')`):
- Calls `BookingService.RunSagaSweep` over gRPC with caller operator metadata & correlation ID.
- Runs the same sweeper pass (`BookingFlowWorker.sweep({ actorType: 'operator', actorAccountId })` + `TripDisruptionWorker.sweep(...)`) under an in-process/DB guard, returning `{ sweepRunId, resumedCount, compensatedCount, parkedCount, skippedCount, items[] }`.

---

### 5.4 Dead-Letter Queues Across Every Service (`DEAD LETTERS` — `@app/messaging` + All Apps + `notification`)

#### A. Per-Service `dead_letter_message` Table
Create a migration in `gateway`, `catalog`, `inventory`, `booking`, `payment`, `notification` (and `identity` for uniformity) creating `dead_letter_message`:
- `id uuid PRIMARY KEY`
- `service text NOT NULL`
- `queue_name text NOT NULL`
- `event_id uuid NULL`
- `event_type text NOT NULL`
- `event_version integer NULL`
- `correlation_id text NOT NULL`
- `failure_reason text NOT NULL` (PII-redacted via `redactPii`)
- `death_reason text NOT NULL` (`'retries-exhausted' | 'invalid-payload' | 'unsupported-version' | 'replay-failed'`)
- `attempts integer NOT NULL DEFAULT 1`
- `first_failed_at timestamptz NOT NULL DEFAULT now()`
- `last_failed_at timestamptz NOT NULL DEFAULT now()`
- `raw_payload text NOT NULL` (original message body kept for faithful replay; never returned raw in list responses)
- `raw_headers jsonb NOT NULL DEFAULT '{}'::jsonb`
- `status text NOT NULL DEFAULT 'dead_lettered' CHECK (status IN ('dead_lettered', 'replayed'))`
- `replayed_at timestamptz NULL`
- `replayed_by text NULL`
- Unique partial index `uq_dead_letter_queue_event` on `(queue_name, event_id) WHERE event_id IS NOT NULL` so re-dead-lettering the same event updates `attempts`, `last_failed_at`, `failure_reason`, `status = 'dead_lettered'` while **preserving `first_failed_at`**.
- Index `idx_dead_letter_status_queue` on `(status, queue_name, last_failed_at DESC)`.

#### B. Recording, Listing (Masked), & Replaying (`libs/messaging`)
1. **Recording (`EventFailureRouter` + `TypeOrmDeadLetterStore`):**
   - `MessagingModule` provides `TypeOrmDeadLetterStore` (bound to `DEAD_LETTER_STORE` via `DataSourceInitializer`, matching `TypeOrmProcessedEventStore`).
   - `EventFailureRouter` takes `@Optional() @Inject(DEAD_LETTER_STORE)` so unit tests remain compatible.
   - Whenever `deadLetter` or `routeUnparsed` routes a message to `DEAD_LETTER_EXCHANGE`, it ALSO calls `deadLetters.record(...)` with `queueName`, `eventId`, `eventType`, `eventVersion`, `correlationId`, `failureReason = redactPii(reason)`, `deathReason`, `attempts`, `rawPayload`, `rawHeaders` (preserving `x-dlq-id` if present on replay).
2. **PII Masking on Read (`DeadLetterAdminService`):**
   - `list(filter)` queries `dead_letter_message`, parses `raw_payload` JSON (if valid JSON; otherwise redacts the string), passes the parsed payload and `failure_reason` and headers through `redactPii(...)`, and returns:
     - `id`, `service`, `queueName`, `eventId`, `eventType`, `correlationId`, `failureReason` (masked), `deathReason`, `attempts`, `firstFailedAt`, `lastFailedAt`, `status`, `replayedAt`, `replayedBy`, `maskedPayloadJson`.
   - Also check `libs/common/src/logging/pii-redactor.ts` to ensure all PII keys used across ENR events (e.g., `email`, `phone`, `nationalId`, `fullName`, `passengerName`, `displayName`, `clientSecret`) are thoroughly masked (and mask `email` inside free-text `failure_reason`).
3. **Replaying One or All (`replayOne` / `replayAll`):**
   - `replayOne(id, operatorAccountId, correlationId)`:
     - Atomically claims/marks the row `status = 'replayed'`, `replayed_at = now()`, `replayed_by = operatorAccountId`.
     - Consumes/acknowledges matching buffered copy from RabbitMQ `${queueName}.dlq` (best-effort drain of `<queue>.dlq` so AMQP DLQ does not grow stale; if not in AMQP because e.g. broker restarted or synthetic test, the DB `raw_payload` still replays cleanly).
     - Republishes `raw_payload` to `REQUEUE_EXCHANGE` with routing key `queueName` and headers carrying `x-dlq-replay: 'true'`, `x-dlq-id: row.id`, `x-correlation-id: row.correlationId`.
     - Appends `platform.dead-letter.replayed` to the service's `outbox_event`!
   - `replayQueue(queueName, operatorAccountId, correlationId)`:
     - Claims all `status = 'dead_lettered'` rows for `queueName` (ordered by `first_failed_at ASC`), replays each to `REQUEUE_EXCHANGE` → `queueName`, purges `<queueName>.dlq` cleanly, and appends `platform.dead-letter.replayed` per replayed message (or batch).
   - **Deduplication & No-Loop Guarantee (`EventConsumerService` + `EventFailureRouter`):**
     - Replayed message enters the **normal consumer** (`EventConsumerService.handleMessage`) on `queueName`.
     - If `processed_event` already has `status IN ('handled', 'skipped')`, `claim()` returns `null` → acked without running the handler → **replaying something already processed changes nothing**.
     - If `processed_event` is `'failed'`, `claim()` claims it (`attempt_count + 1`) and runs the handler once. If it succeeds, `markHandled` / `markSkipped` marks it final; a subsequent replay changes nothing.
     - **If it fails again during replay:** `EventFailureRouter.route()` checks `isDlqReplay(message)` (`headers['x-dlq-replay'] === 'true'`). When true, it **skips `RETRY_EXCHANGE` completely** (even if `retryIndefinitely` is true or retries remain) and immediately sends the message back to `DEAD_LETTER_EXCHANGE` (`deadLetter`), updating `dead_letter_message` back to `status = 'dead_lettered'`, `attempts = attempts + 1`, `last_failed_at = now()`, `failure_reason = ...`. No infinite loop!

#### C. `DeadLetterGrpcController` + `gateway` Aggregation
- Define `libs/contracts/src/proto/dead_letter.proto` (`train.deadletter.v1.DeadLetterService` with `ListDeadLetters`, `ReplayDeadLetter`, `ReplayDeadLetterQueue`).
- Export `DeadLetterAdminModule` (`DeadLetterAdminService` + `DeadLetterGrpcController`) from `@app/messaging` and import it in every app's root module (`CatalogModule`, `IdentityModule`, `InventoryModule`, `BookingModule`, `PaymentModule`, `NotificationModule`, plus `GatewayModule` in-process).
- Register `DEAD_LETTER_PACKAGE_NAME` + `getDeadLetterProtoPath()` alongside `HEALTH_PACKAGE_NAME` in each downstream service's `main.ts`.
- Add `outbox_event` migration (`1798100000001-create-gateway-outbox.ts`) and `OutboxModule` to `GatewayModule` so `gateway` also publishes `platform.dead-letter.replayed` durably when its own DLQ (`gateway.identity-session-revoked.dlq`) is replayed.
- Note for `notification`: alongside AMQP dead letters, `NotificationService` already records failed email/push deliveries in `notification_delivery_failure` (`NotificationInboxRepository.listDeliveryFailures`). Dead-letter listing for `notification` returns AMQP dead letters uniformly (and optionally exposes delivery failures separately or alongside if helpful without breaking the shared `DeadLetterEntry` shape).

#### D. Edge Case: Replaying `booking.confirmed` After Trip Cancellation (`apps/notification`)
- Add a lightweight `cancelled_trip` projection table in `notification` (`trip_id uuid PRIMARY KEY, cancelled_at timestamptz NOT NULL`) populated by a new subscription to `catalog.trip.cancelled` (`notification.catalog.trip.cancelled`).
- In `BookingConfirmedConsumer.handle(envelope)`:
  - Before generating QRs, recording `BOOKING_CONFIRMED`, seeding reminders, or sending email, check whether ANY `tripId` in `payload.tickets` exists in `cancelled_trip` OR `trip_reminder_leg_cancellation` (for `(payload.bookingReference, tripId)`).
  - If any leg's trip was cancelled, return `{ status: 'skipped', skipReason: 'trip_cancelled' }`! `EventConsumerService` marks `processed_event` as `'skipped'`, no confirmation email or reminders are sent, and the cancellation/refund notifications already handle the traveller.

---

### 5.5 Domain Events (`libs/contracts`)

Add to `EVENT_TYPES` in `libs/contracts/src/events/event-types.ts` and new contract files:
1. `reconciliationDiscrepancyFound`: `'payment.reconciliation.discrepancy-found'` (`v1`)
   - `{ runId, discrepancyKey, category, severity, bookingReference?, paymentReference?, refundId?, stripeObjectId?, reason, beforeStateJson, occurredAt }`
2. `reconciliationDiscrepancyRepaired`: `'payment.reconciliation.discrepancy-repaired'` (`v1`)
   - `{ runId, discrepancyKey, category, bookingReference?, paymentReference?, refundId?, stripeObjectId?, reason, beforeStateJson, afterStateJson, actorType, actorAccountId?, occurredAt }`
3. `bookingSagaSwept`: `'booking.saga.swept'` (`v1`)
   - `{ sweepRunId, targetType, targetId, action, flowStateBefore, flowStateAfter, sagaStepBefore?, sagaStepAfter?, reason, attempts, actorType, actorAccountId?, occurredAt }`
4. `deadLetterReplayed`: `'platform.dead-letter.replayed'` (`v1`)
   - `{ service, queueName, deadLetterId, eventId?, eventType, originalCorrelationId, replayedBy, replayedAt }`

---

### 5.6 Gateway Operator HTTP API & Documented CLI (`apps/gateway`)

All routes on `OperationsController` (`@Controller('operations')`, guarded by `@RequireRole('operator')`):
- `GET /api/v1/operations/reconciliation/report` — query params: `from`, `to`, `category`, `action`, `actorType`, `limit`
- `POST /api/v1/operations/reconciliation/run` — synchronous trigger, body `{ window?: 'recent' | 'daily' }` (runs reconciliation manually as `actorType: 'operator'` with a `30_000ms` gRPC deadline on `gateway`; returns `201 Created` with the completed `ReconciliationRun` summary, or `409 Conflict` via `ErrorCode.CONFLICT` if another run holds the advisory lock beyond the 5s wait)
- `GET /api/v1/operations/sagas/parked` — lists parked `booking_draft` & `trip_cancellation_run` sagas with attempts & `parkedReason`
- `POST /api/v1/operations/sagas/sweep` — synchronous manual sweep trigger (`actorType: 'operator'`, `30_000ms` gRPC deadline) returning swept/parked counts
- `POST /api/v1/operations/sagas/:targetId/unpark` — body `{ targetType?: 'booking_draft' | 'trip_cancellation_run' }` — unparks and re-enqueues a parked saga
- `GET /api/v1/operations/dead-letters` — query params: `service` (optional; omits = aggregates across all services), `queue`, `status` (`dead_lettered` default, or `all`), `limit`
- `POST /api/v1/operations/dead-letters/:service/:id/replay` — replays one dead-lettered message
- `POST /api/v1/operations/dead-letters/:service/queues/:queue/replay` — replays all dead-lettered messages in that queue

Also document a small operator CLI script (`scripts/ops-dead-letters.ts` / `npm run ops:dead-letters`) for listing and replaying dead letters against the operator API / gRPC endpoints for ops runbooks.

---

## 6. Verification Strategy

1. **Unit & Boundary Suites:**
   - All existing architecture, feature-module-boundary, route-access-level, schema-agreement, and contract tests must continue passing.
   - New consumer/producer contract tests for the 4 new domain events and unit tests for:
     - `StripeReconciliationService` (all 6 matrix cases, grace period 3s-old skip, mid-pagination Stripe outage → 0 repairs, mid-run booking outage → stops cleanly, double-run idempotency, manual vs job actor audit).
     - `BookingFlowWorker` / `TripDisruptionWorker` sweeper (every non-final state overdue threshold, parking at `MAX_SAGA_ATTEMPTS`, unparking).
     - `EventFailureRouter`, `TypeOrmDeadLetterStore`, `DeadLetterAdminService` (PII masking, replay-one, replay-all, duplicate replay no-op, replay failure → back to DLQ without looping).
     - `BookingConfirmedConsumer` skipping replayed `booking.confirmed` after `catalog.trip.cancelled`.
2. **Real Postgres + RabbitMQ Integration Tests (`test:holds` / `test:int`):**
   - §6.5 reconciliation test: Stripe PI succeeded (with fake/test Stripe double or HTTP stub), booking crashed before confirming → reconciliation completes under BR-36 (same seats, reallocated seats + notification, and no-seats full refund incl. fee + notification) + audited.
   - Grace period test: 3-second-old succeeded charge ignored by reconciliation.
   - Tickets-without-charge test: active tickets with no Stripe charge → flagged & alerted, tickets stay `active`.
   - Refund missing at Stripe test: `Pending` refund not at Stripe → reconciliation creates **exactly one** refund with the same idempotency key; second run creates zero new refunds.
   - Lost refund webhook vs manual dashboard refund test: Stripe succeeded refund updates `Pending` refund to `Refunded` with Stripe's date; unmatched Stripe refund is flagged.
   - Mid-run Stripe outage test: Stripe throws on page 2 → run fails with recorded reason and zero repairs applied.
   - Concurrency / idempotency tests:
     - Running reconciliation twice in a row or concurrently (`Promise.all`) yields identical findings and one repair.
     - **Sweeper + late webhook race (`Promise.all`)** on the same `awaiting_payment` booking → exactly one outcome (either confirmed/refunded OR seats released + PI cancelled).
   - Saga parking test: saga failing `> MAX_SAGA_ATTEMPTS` parks cleanly, stops retrying, appears in operator parked list with reason.
   - DLQ integration test: consumer exhausts retries → listed with masked PII, reason, attempts, correlation ID, first/last failure → cause fixed → replayed once (effect occurs once) → replayed again (no change) → failing replay returns straight to DLQ without looping → `booking.confirmed` replayed after trip cancelled is skipped.
   - Gateway authorization test: traveller JWT calling `/api/v1/operations/reconciliation/report`, `/api/v1/operations/sagas/sweep`, `/api/v1/operations/dead-letters` receives `403 Forbidden`; operator JWT succeeds.

---

## 7. Open Calls Marked for Review
- **Internal gRPC auth:** `payment` → `booking` reconciliation RPCs use the internal Docker/gRPC network plus correlation IDs (matching existing `booking` → `payment` and `booking` → `catalog` calls), rather than inventing a new user-token flow for background jobs.
- **Overdue & grace defaults:** Recent window = every 5m over 2h; Daily window = every 24h over 48h; Grace period = 60s; Overdue stalled step = 60s (`awaiting_payment` margin = 30s, OPS-2 discovery/voiding = 120s, OPS-2 awaiting refunds = 15m); `MAX_SAGA_ATTEMPTS` = 12; all overridable via validated config/env vars for deterministic testing.
- **Parking representation:** Keep `booking_draft.flow_state` at its semantic step (`confirming`, `refunding`, `expired`, etc.) alongside `parked_at` / `parked_reason` columns so existing TA-107 polling behavior stays intact while operators see all parked sagas and automatic workers skip `parked_at IS NOT NULL`.
- **Sweeper ownership of `awaiting_payment` expiry:** `expireAllDue()` narrows to `seats_held` and `payment_starting` so `awaiting_payment` respects the `SAGA_AWAITING_PAYMENT_MARGIN_SECONDS` grace window before the sweeper expires, audits, and compensates it.
- **Stripe 24h refund idempotency & missing `payment_charge` rows:** `pending` refunds older than `windowFrom` are verified via targeted `listRefundsByPaymentIntent` lookup, and attempts already submitted `>= 24h` ago are flagged (`REFUND_IDEMPOTENCY_EXPIRED`) instead of blindly re-invoking `createRefund`. For Stripe-verified paid bookings missing `payment_charge`, reconciliation binds/creates `payment_charge` from Stripe + `booking` if the booking exists, or flags `UNMATCHED_STRIPE_CHARGE` if unknown.
- **Synchronous manual `reconciliation/run` & `sweep` RPCs:** Both execute synchronously under a `30_000ms` gRPC deadline on `gateway` and return `409 Conflict` if the reconciliation advisory lock stays busy past 5s.
- **Status update:** `Status: Reviewed (builder-check passed; ready for user approval)`.
- **What's left to the builder:** Exact SQL index names, TypeORM migration timestamp numbers (keeping strictly monotonic order per service), DTO class-validator decorators, and Stripe SDK mock/test harness wiring in integration tests.
