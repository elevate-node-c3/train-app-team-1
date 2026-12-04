# Reconciliation, Stuck-Saga Sweeper, Audit Report & Dead-Letter Tools Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans (or superpowers:subagent-driven-development) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver automated and operator-triggered Stripe reconciliation, stuck-saga sweeping with bounded parking, unified operator audit reporting, and per-service masked dead-letter inspection/replay so ENR charges, refunds, sagas, and tickets stay reconciled.

**Architecture:** `payment` coordinates paged Stripe API reconciliation against its own tables and `booking` (over gRPC), storing reconciliation runs, idempotent findings, and audit entries. `booking` drives the stuck-saga sweeper across every non-final `booking_draft` and OPS-2 `trip_cancellation_run` state with DB-guarded transitions and bounded parking, while `@app/messaging` persists dead-lettered messages in each service's Postgres DB alongside RabbitMQ `<queue>.dlq` and `gateway` aggregates all operator tools behind `@RequireRole('operator')`.

**Tech Stack:** TypeScript 6, NestJS 12, TypeORM 1.1 / PostgreSQL 17, RabbitMQ (`amqplib`), gRPC (`@grpc/grpc-js`), Stripe SDK 23 (`2026-11-18.endive`), Vitest 4, Oxlint.

**Spec:** [2026-12-04-reconciliation-and-stuck-sagas-design.md](file:///d:/Elevate/Projects/train-app-team-1/docs/superpowers/specs/2026-12-04-reconciliation-and-stuck-sagas-design.md)

## Global Constraints

- Monorepo boundary rule (`test/unit/architecture-boundaries.spec.ts`): apps NEVER import other apps; library imports stay strictly one-way (`contracts <- common <- messaging`).
- Feature module layout (`test/unit/feature-module-boundaries.spec.ts`): controllers use `.controller.ts` / `.grpc.controller.ts` and never import TypeORM or repositories; entities live in `entities/` and import only `typeorm`, `@app/contracts`, and relative entity/config files; 2+ files of a kind (`controllers`, `services`, `repositories`, `consumers`, `types`) live in their plural subfolder while singletons live at the module root; `process.env` reads live only in `config/`, `main.ts`, and `*.module.ts`.
- Standalone compilation (`test/skeleton/apps.spec.ts`): every root service module (`GatewayModule`, `CatalogModule`, `IdentityModule`, `InventoryModule`, `BookingModule`, `PaymentModule`, `NotificationModule`) must compile via `Test.createTestingModule` with no live DB/AMQP socket open during DI construction.
- Gateway authorization (`test/unit/route-access-levels.spec.ts`): every new HTTP route on `OperationsController` carries `@RequireRole('operator')`; traveller tokens receive `403 Forbidden`.
- Never auto-void issued tickets when Stripe lacks a charge; never repair records if Stripe or `booking` fails while gathering snapshots ("half data repairs nothing"); honour `RECONCILE_GRACE_PERIOD_SECONDS` (default 60s) and `SAFE_WINDOW_MS` (24h idempotency window).
- Stripe SDK rule: always use the existing `StripeClient` instance inside `StripeService`, never global API key assignment.

## Review Focus

- **Unparsed AMQP messages with missing `event_id` replayed twice:** `dead_letter_message` has partial uniqueness on `(queue_name, event_id) WHERE event_id IS NOT NULL`; an unparsed poison message has `event_id = NULL`, so replaying it and failing again must update the existing row via `x-dlq-id` header rather than spawning duplicate rows or resetting `first_failed_at`.
- **Stripe PaymentIntent `created` vs `latest_charge` timestamp & partial refund amounts:** A PaymentIntent created in-window whose refund was created manually in the Stripe dashboard inside `[now - 60s, now]` must still respect the grace period on the refund object's `created`, while an amount mismatch on either charge or refund must flag without mutating state.
- **`gateway` `OutboxModule` startup under `apps.spec.ts` & existing `gateway` tests:** Adding `OutboxModule` and `DeadLetterAdminModule` to `GatewayModule` must not open AMQP sockets during `Test.createTestingModule({ imports: [GatewayModule] }).compile()` and must not violate `schema-agreement.spec.ts` or `gatewayEnvSchema`.
- **Reconcile finding `CHARGED_WITHOUT_TICKETS` when `payment_charge` row is missing or `charge_cancelled` was set:** Reconciliation must bind or upsert `payment_charge` from Stripe PI + booking snapshot before calling `booking.ReconcilePaidBooking`, and must flag `UNMATCHED_STRIPE_CHARGE` if no booking exists rather than failing the run.
- **Concurrent `SWEEP` + late `PaymentSucceededConsumer` race:** If `BookingFlowWorker.sweep()` expires an `awaiting_payment` booking and begins `compensate()` at the exact instant `PaymentSucceededConsumer` runs `beginConfirming()`, DB guards (`payment_succeeded_at IS NULL`, `compensation_status <> 'complete'`, `COMPENSATION_GUARD`) plus Stripe `cancelFor()` `'ALREADY_SUCCEEDED'` handling must guarantee a single outcome with zero sold+refunded or unrefunded states.

---

### Task 1: Contracts, Domain Events & gRPC Protos (`libs/contracts`)

**Files:**
- Modify: `libs/contracts/src/events/event-types.ts`
- Create: `libs/contracts/src/events/reconciliation-events.ts`
- Create: `libs/contracts/src/events/saga-events.ts`
- Create: `libs/contracts/src/events/dead-letter-events.ts`
- Create: `libs/contracts/src/proto/dead_letter.proto`
- Create: `libs/contracts/src/dead-letter/dead-letter.grpc.ts`
- Modify: `libs/contracts/src/proto/booking.proto`
- Modify: `libs/contracts/src/booking/booking.grpc.ts`
- Modify: `libs/contracts/src/proto/payment.proto`
- Modify: `libs/contracts/src/payment/payment.grpc.ts`
- Modify: `libs/contracts/src/index.ts`
- Test: `test/contracts/reconciliation-events.contract.spec.ts`

**Interfaces:**
- Produces:
  - `EVENT_TYPES.reconciliationDiscrepancyFound` (`'payment.reconciliation.discrepancy-found'`), `RECONCILIATION_DISCREPANCY_FOUND_VERSION = 1`, `ReconciliationDiscrepancyFoundPayloadV1`
  - `EVENT_TYPES.reconciliationDiscrepancyRepaired` (`'payment.reconciliation.discrepancy-repaired'`), `RECONCILIATION_DISCREPANCY_REPAIRED_VERSION = 1`, `ReconciliationDiscrepancyRepairedPayloadV1`
  - `EVENT_TYPES.bookingSagaSwept` (`'booking.saga.swept'`), `BOOKING_SAGA_SWEPT_VERSION = 1`, `BookingSagaSweptPayloadV1`
  - `EVENT_TYPES.deadLetterReplayed` (`'platform.dead-letter.replayed'`), `DEAD_LETTER_REPLAYED_VERSION = 1`, `DeadLetterReplayedPayloadV1`
  - `DEAD_LETTER_PACKAGE_NAME = 'train.deadletter.v1'`, `DEAD_LETTER_SERVICE_NAME = 'DeadLetterService'`, `getDeadLetterProtoPath()`, `DeadLetterEntry`, `ListDeadLettersRequest`, `ListDeadLettersResponse`, `ReplayDeadLetterRequest`, `ReplayDeadLetterResponse`, `ReplayDeadLetterQueueRequest`, `ReplayDeadLetterQueueResponse`, `DeadLetterGrpcService`
  - `BookingService` additions: `GetReconciliationSnapshot`, `ReconcilePaidBooking`, `RunSagaSweep`, `ListParkedSagas`, `UnparkSaga`, `GetSagaSweepReport` (and matching TS interfaces in `booking.grpc.ts`)
  - `PaymentService` additions: `RunReconciliation`, `GetReconciliationReport`, `GetRefundStatus` (and matching TS interfaces in `payment.grpc.ts`)

- [ ] **Step 1: Write the failing contract test**

Create `test/contracts/reconciliation-events.contract.spec.ts` asserting `EVENT_TYPES` defines the 4 new event keys (`payment.reconciliation.discrepancy-found`, `payment.reconciliation.discrepancy-repaired`, `booking.saga.swept`, `platform.dead-letter.replayed`), `getDeadLetterProtoPath()` points to an existing `dead_letter.proto`, and envelope/payload key lists parse cleanly and reject missing required fields.

- [ ] **Step 2: Run contract test to verify it fails**

Run: `npx vitest run test/contracts/reconciliation-events.contract.spec.ts`
Expected: FAIL because event types, exports, and `dead_letter.proto` do not exist yet.

- [ ] **Step 3: Add event types, event contract files, protos, TS gRPC types, and exports**

1. Update `libs/contracts/src/events/event-types.ts` with the 4 new event keys.
2. Create `libs/contracts/src/events/reconciliation-events.ts`, `saga-events.ts`, and `dead-letter-events.ts` with `V1` payload interfaces, `*_EVENT_TYPE`, `*_VERSION = 1`, and `*_PAYLOAD_KEYS` constants matching `booking-events.ts` / `payment-events.ts` conventions.
3. Create `libs/contracts/src/proto/dead_letter.proto` (`ListDeadLetters`, `ReplayDeadLetter`, `ReplayDeadLetterQueue`) and `libs/contracts/src/dead-letter/dead-letter.grpc.ts` (`DEAD_LETTER_PACKAGE_NAME`, `DEAD_LETTER_SERVICE_NAME`, `getDeadLetterProtoPath()`, request/response/client interfaces).
4. Extend `libs/contracts/src/proto/booking.proto` and `libs/contracts/src/booking/booking.grpc.ts` with `GetReconciliationSnapshot`, `ReconcilePaidBooking`, `RunSagaSweep`, `ListParkedSagas`, `UnparkSaga`, `GetSagaSweepReport`.
5. Extend `libs/contracts/src/proto/payment.proto` and `libs/contracts/src/payment/payment.grpc.ts` with `RunReconciliation`, `GetReconciliationReport`, `GetRefundStatus`.
6. Export all new modules from `libs/contracts/src/index.ts`.

- [ ] **Step 4: Run contract tests and architecture boundaries**

Run: `npx vitest run test/contracts/ test/unit/architecture-boundaries.spec.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add libs/contracts test/contracts/reconciliation-events.contract.spec.ts
git commit -m "feat(contracts): add reconciliation, saga sweeper, and dead-letter contracts"
```

---

### Task 2: Shared Dead-Letter Ledger, PII Redaction, No-Loop Replay & gRPC Admin Across All Services

**Files:**
- Modify: `libs/common/src/logging/pii-redactor.ts`
- Modify: `libs/common/src/logging/pii-redactor.spec.ts` (or create if missing)
- Create: `libs/messaging/src/consumer/dead-letter.port.ts`
- Create: `libs/messaging/src/consumer/dead-letter.sql.ts`
- Create: `libs/messaging/src/consumer/typeorm-dead-letter.store.ts`
- Create: `libs/messaging/src/consumer/dead-letter-admin.service.ts`
- Create: `libs/messaging/src/consumer/dead-letter.grpc.controller.ts`
- Create: `libs/messaging/src/consumer/dead-letter.module.ts`
- Modify: `libs/messaging/src/amqp-headers.ts`
- Modify: `libs/messaging/src/consumer/event-failure-router.ts`
- Modify: `libs/messaging/src/messaging.module.ts`
- Modify: `libs/messaging/src/index.ts`
- Create migrations in all 7 apps + register in `database/migrations/index.ts`:
  - `apps/gateway/src/database/migrations/1798100000001-create-gateway-outbox-and-dead-letter.ts`
  - `apps/identity/src/database/migrations/1798100000001-create-identity-dead-letter.ts`
  - `apps/catalog/src/database/migrations/1798100000001-create-catalog-dead-letter.ts`
  - `apps/inventory/src/database/migrations/1798100000001-create-inventory-dead-letter.ts`
  - `apps/booking/src/database/migrations/1798100000001-create-booking-dead-letter.ts`
  - `apps/payment/src/database/migrations/1798100000001-create-payment-dead-letter.ts`
  - `apps/notification/src/database/migrations/1798100000011-create-notification-dead-letter.ts`
- Modify root modules & downstream `main.ts`:
  - `apps/gateway/src/gateway.module.ts` (import `OutboxModule` + `DeadLetterAdminModule.forService('gateway')`)
  - `apps/identity/src/identity.module.ts` & `apps/identity/src/main.ts`
  - `apps/catalog/src/catalog.module.ts` & `apps/catalog/src/main.ts`
  - `apps/inventory/src/inventory.module.ts` & `apps/inventory/src/main.ts`
  - `apps/booking/src/booking.module.ts` & `apps/booking/src/main.ts`
  - `apps/payment/src/payment.module.ts` & `apps/payment/src/main.ts`
  - `apps/notification/src/notification.module.ts` & `apps/notification/src/main.ts`
- Modify: `test/contracts/schema-agreement.spec.ts`
- Test: `libs/messaging/src/consumer/dead-letter.spec.ts`

**Interfaces:**
- Consumes: `DEAD_LETTER_SERVICE_NAME`, `DeadLetterReplayedPayloadV1`, `redactPii`, `DataSourceInitializer`, `OutboxPort`, `AmqpClientService`, `MessageRepublisher`.
- Produces:
  - `DEAD_LETTER_STORE`, `DeadLetterStorePort` (`record(...)`, `list(...)`, `claimForReplay(...)`, `claimQueueForReplay(...)`, `markReplayFailed(...)`)
  - `TypeOrmDeadLetterStore`
  - `DeadLetterAdminService` (`list(filter)`, `replayOne(id, actorAccountId, correlationId)`, `replayQueue(queueName, actorAccountId, correlationId)`)
  - `DeadLetterAdminModule.forService(serviceName: string)` (exports `DeadLetterAdminService`, registers `DeadLetterGrpcController` on non-gateway services or via `registerGrpcController` option so `gateway` keeps no gRPC controller)
  - `DLQ_REPLAY_HEADER = 'x-dlq-replay'`, `DLQ_ID_HEADER = 'x-dlq-id'`

- [ ] **Step 1: Write failing unit tests for DLQ store, failure-router no-loop replay, and PII masking**

In `libs/messaging/src/consumer/dead-letter.spec.ts`, write tests asserting:
1. `EventFailureRouter.route()` persists `dead_letter_message` via `DeadLetterStorePort` with PII masked in `failureReason`, preserving `first_failed_at` on subsequent dead-lettering.
2. When `x-dlq-replay: 'true'` is present on a `ConsumeMessage`, `EventFailureRouter.route()` dead-letters immediately on the first failure—even if `retryIndefinitely: true` or retry delays remain—without republishing to `RETRY_EXCHANGE`.
3. `EventFailureRouter.routeUnparsed()` carries `x-dlq-id` if replayed so repeated parse failures update the existing DLQ record instead of duplicating it.
4. `DeadLetterAdminService.list()` masks `email`, `phone`, `nationalId`, `fullName`, `passengerName`, and `clientSecret` inside `maskedPayloadJson` and `failureReason`, while `replayOne()` / `replayQueue()` publishes the unmasked raw envelope to `REQUEUE_EXCHANGE` with `x-dlq-replay: 'true'` and appends `platform.dead-letter.replayed` to `outbox_event`.

- [ ] **Step 2: Run tests to verify failure**

Run: `npx vitest run libs/messaging/src/consumer/dead-letter.spec.ts`
Expected: FAIL because `DeadLetterAdminService` and `TypeOrmDeadLetterStore` do not exist yet.

- [ ] **Step 3: Implement PII redaction check, DLQ store/service/controller/module, and `EventFailureRouter` updates**

1. Update `libs/common/src/logging/pii-redactor.ts` to ensure `email` keys as well as email strings and `passengerName`/`fullName`/`phone`/`nationalId`/`clientSecret` are masked cleanly (`maskEmail` on email values, `'[REDACTED]'` on secret/ID/name keys).
2. Add `DLQ_REPLAY_HEADER = 'x-dlq-replay'` and `DLQ_ID_HEADER = 'x-dlq-id'` to `libs/messaging/src/amqp-headers.ts`.
3. Create `dead-letter.port.ts`, `dead-letter.sql.ts`, and `typeorm-dead-letter.store.ts` using `DataSourceInitializer`. Ensure `upsert` preserves `first_failed_at`, increments `attempts`, and handles both keyed `(queue_name, event_id)` and explicit `x-dlq-id` updates.
4. Update `EventFailureRouter` constructor to accept `@Optional() @Inject(DEAD_LETTER_STORE) private readonly deadLetters?: DeadLetterStorePort`; skip `RETRY_EXCHANGE` when `isDlqReplay(message)` is true (`x-dlq-replay === 'true'`); call `this.deadLetters?.record(...)` in both `deadLetter()` and `routeUnparsed()`.
5. Export `TypeOrmDeadLetterStore` and `DEAD_LETTER_STORE` from `MessagingModule` (using `DataSourceInitializer` already provided by `CommonModule` — check `apps.spec.ts` compilation!).
6. Create `DeadLetterAdminService` (handles listing with PII masking via `redactPii`, `replayOne`, `replayQueue`, best-effort `<queue>.dlq` AMQP message drain, republishing via `AmqpClientService.ensureConfirmChannel()` to `REQUEUE_EXCHANGE` with `x-dlq-replay` & `x-dlq-id`, and `outbox.append` with `platform.dead-letter.replayed`), `DeadLetterGrpcController`, and `DeadLetterAdminModule.forService(serviceName, { exposeGrpc?: boolean })`.
7. Export new modules from `libs/messaging/src/index.ts`.

- [ ] **Step 4: Add `dead_letter_message` migrations (plus `gateway` `outbox_event`), wire all 7 apps, and update `schema-agreement.spec.ts`**

1. Create the 7 migrations and register them in each app's `database/migrations/index.ts`.
2. Wire `DeadLetterAdminModule` into all 7 root modules (`GatewayModule` also imports `OutboxModule` with `exposeGrpc: false`), and add `DEAD_LETTER_PACKAGE_NAME` + `getDeadLetterProtoPath()` to the 6 downstream `main.ts` files.
3. Update `test/contracts/schema-agreement.spec.ts` to validate `dead_letter_message` SQL parity across all 7 services and `gateway` `outbox_event` parity.

- [ ] **Step 5: Run unit, skeleton, boundary, and schema tests**

Run: `npx vitest run libs/messaging/ test/skeleton/ test/contracts/schema-agreement.spec.ts test/unit/`
Expected: PASS (all 7 root modules compile alone, zero boundary violations, schema checks green).

- [ ] **Step 6: Commit**

```bash
git add libs/common libs/messaging apps/*/src/database/migrations apps/*/*.module.ts apps/*/src/*.ts apps/*/src/main.ts test/
git commit -m "feat(messaging): add per-service dead-letter ledger, PII masking, and safe replay"
```

---

### Task 3: `notification` Cancelled-Trip Guard on `booking.confirmed` Replay (`apps/notification`)

**Files:**
- Create: `apps/notification/src/database/migrations/1798100000012-create-notification-cancelled-trip.ts`
- Modify: `apps/notification/src/database/migrations/index.ts`
- Create: `apps/notification/src/modules/booking-confirmation/trip-cancelled.consumer.ts`
- Modify: `apps/notification/src/modules/booking-confirmation/booking-confirmed.consumer.ts`
- Modify: `apps/notification/src/modules/booking-confirmation/booking-confirmation.module.ts`
- Modify: `apps/notification/src/modules/trip-notifications/notification-inbox.repository.ts` (add `hasCancelledBookingLeg` or put query in `CancelledTripRepository` inside `booking-confirmation`)
- Create: `apps/notification/src/modules/booking-confirmation/cancelled-trip.repository.ts`
- Test: `apps/notification/src/modules/booking-confirmation/booking-confirmed.consumer.spec.ts`

**Interfaces:**
- Consumes: `TRIP_CANCELLED_EVENT_TYPE` (`catalog.trip.cancelled`), `BOOKING_CONFIRMED_EVENT_TYPE`, `DataSourceInitializer`.
- Produces:
  - `CancelledTripRepository`: `recordCancelledTrip(tripId: string, cancelledAt: Date): Promise<void>`, `isAnyTripCancelled(bookingReference: string, tripIds: readonly string[]): Promise<boolean>`
  - `TripCancelledNotificationConsumer`: handles `catalog.trip.cancelled` into `cancelled_trip`
  - `BookingConfirmedConsumer`: skips (`{ status: 'skipped', skipReason: 'trip_cancelled' }`) when any ticket's `tripId` is cancelled

- [ ] **Step 1: Write failing unit tests in `booking-confirmed.consumer.spec.ts`**

Add test cases asserting:
1. When `cancelledTrips.isAnyTripCancelled(bookingReference, tripIds)` returns `true`, `BookingConfirmedConsumer.handle()` returns `{ status: 'skipped', skipReason: 'trip_cancelled' }` and does NOT call `emails.send`, `outcomes.record`, or `inbox.seedRemindersForBooking`.
2. `TripCancelledNotificationConsumer.handle()` records `tripId` via `cancelledTrips.recordCancelledTrip()`.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run apps/notification/src/modules/booking-confirmation/booking-confirmed.consumer.spec.ts`
Expected: FAIL

- [ ] **Step 3: Implement `cancelled_trip` migration, repository, consumer, and guard**

1. Create migration `1798100000012-create-notification-cancelled-trip.ts` (`CREATE TABLE cancelled_trip (trip_id uuid PRIMARY KEY, cancelled_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT now())`) and register in `index.ts`.
2. Create `CancelledTripRepository` checking both `cancelled_trip` (`WHERE trip_id = ANY($1::uuid[])`) and `trip_reminder_leg_cancellation` (`WHERE booking_reference = $1 AND trip_id = ANY($2::uuid[])`).
3. Create `TripCancelledNotificationConsumer` subscribing to `catalog.trip.cancelled` (`queueName: 'notification.catalog.trip.cancelled'`, `retryIndefinitely: true`).
4. Update `BookingConfirmedConsumer` with `@Optional() private readonly cancelledTrips?: CancelledTripRepository` (preserving existing 4-arg unit tests) to return `{ status: 'skipped', skipReason: 'trip_cancelled' }` when cancelled.
5. Wire into `BookingConfirmationModule` (`EVENT_SUBSCRIPTIONS` includes both `booking.confirmed` and `catalog.trip.cancelled`).

- [ ] **Step 4: Run notification tests and feature boundary tests**

Run: `npx vitest run apps/notification/ test/unit/feature-module-boundaries.spec.ts test/skeleton/apps.spec.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add apps/notification test/
git commit -m "feat(notification): skip replayed booking.confirmed for cancelled trips"
```

---

### Task 4: `booking` Stuck-Saga Sweeper, Overdue States, Parking, Unparking & Reconciliation RPCs (`apps/booking`)

**Files:**
- Create: `apps/booking/src/config/saga-sweeper.settings.ts`
- Modify: `apps/booking/src/config/env.schema.ts` (or create if absent — check `booking.module.ts` & `main.ts`)
- Create: `apps/booking/src/database/migrations/1798100000002-booking-saga-sweeper-and-parking.ts`
- Modify: `apps/booking/src/database/migrations/index.ts`
- Modify: `apps/booking/src/modules/draft/entities/booking-draft.entity.ts`
- Create: `apps/booking/src/modules/flow/entities/saga-sweep-audit.entity.ts`
- Modify: `apps/booking/src/modules/flow/confirmation-events.factory.ts` (or create `saga-sweep-events.factory.ts` — `buildBookingSagaSwept`)
- Modify: `apps/booking/src/modules/flow/repositories/booking-flow.repository.ts`
- Modify: `apps/booking/src/modules/flow/repositories/trip-disruption.repository.ts`
- Modify: `apps/booking/src/modules/flow/services/booking-flow.service.ts`
- Modify: `apps/booking/src/modules/flow/services/flow-grpc-clients.service.ts` (add `getRefundStatus`)
- Modify: `apps/booking/src/modules/flow/flow-clients.types.ts`
- Modify: `apps/booking/src/modules/flow/booking-flow.worker.ts`
- Modify: `apps/booking/src/modules/flow/trip-disruption.worker.ts`
- Create: `apps/booking/src/modules/flow/services/booking-reconciliation.service.ts`
- Modify: `apps/booking/src/modules/flow/controllers/booking-flow.grpc.controller.ts`
- Modify: `apps/booking/src/modules/flow/dto/booking-flow-request.dto.ts`
- Modify: `apps/booking/src/modules/flow/booking-flow.module.ts`
- Test: `apps/booking/src/modules/flow/booking-flow.worker.spec.ts`
- Test: `apps/booking/src/modules/flow/services/booking-reconciliation.service.spec.ts`

**Interfaces:**
- Consumes: `BookingSagaSweptPayloadV1`, `BookingGrpcService` reconciliation & sweeper request/response types, `PaymentGrpcService.getRefundStatus`.
- Produces:
  - `BookingFlowWorker.sweep(actor?: { actorType: 'job' | 'operator'; actorAccountId?: string }): Promise<SweepPassResult>`
  - `TripDisruptionWorker.sweep(actor?: ...): Promise<SweepPassResult>`
  - `BookingReconciliationService`:
    - `getReconciliationSnapshot(req: GetReconciliationSnapshotRequest): Promise<GetReconciliationSnapshotResponse>`
    - `reconcilePaidBooking(req: ReconcilePaidBookingRequest): Promise<ReconcilePaidBookingResponse>`
    - `runSagaSweep(actorAccountId?: string): Promise<RunSagaSweepResponse>`
    - `listParkedSagas(limit?: number): Promise<ListParkedSagasResponse>`
    - `unparkSaga(targetId: string, targetType: string | undefined, actorAccountId?: string): Promise<UnparkSagaResponse>`
    - `getSagaSweepReport(req: GetSagaSweepReportRequest): Promise<GetSagaSweepReportResponse>`

- [ ] **Step 1: Write failing unit tests for parking at `MAX_SAGA_ATTEMPTS`, overdue sweeping across non-final states, and `BookingReconciliationService`**

1. Update `apps/booking/src/modules/flow/booking-flow.worker.spec.ts` to assert:
   - After `MAX_SAGA_ATTEMPTS` (12) failures, the saga is **parked** (`parkSaga` called, `saga_sweep_audit` + `booking.saga.swept` emitted) and subsequent `scan()` calls do not retry it.
   - `awaiting_payment` past `expires_at + awaitingPaymentMarginSeconds` is expired, compensated (`releaseHold` + `cancelCharge`), audited (`action: 'compensated'`), and emits `booking.saga.swept`.
   - Stalled `quote_pending` / `price_locked` / `hold_pending` / `confirming` / `refunding` rows past overdue threshold are resumed & audited (`action: 'resumed'`).
2. Create `apps/booking/src/modules/flow/services/booking-reconciliation.service.spec.ts` testing `getReconciliationSnapshot`, `reconcilePaidBooking` (confirming / reallocating / refunding / handling `failed` cancelled-trip drafts / skipping `parked` and `refund_pending`), `unparkSaga`, and `TripDisruptionWorker.sweep()` for stalled `discovering`/`voiding`/`awaiting_refunds` runs.

- [ ] **Step 2: Run tests to verify failure**

Run: `npx vitest run apps/booking/src/modules/flow/booking-flow.worker.spec.ts apps/booking/src/modules/flow/services/booking-reconciliation.service.spec.ts`
Expected: FAIL

- [ ] **Step 3: Implement config, migration, entities, repository guards, sweeper workers, and `BookingReconciliationService`**

1. Create `apps/booking/src/config/saga-sweeper.settings.ts` reading `SAGA_MAX_ATTEMPTS` (12), `SAGA_OVERDUE_SECONDS` (60), `SAGA_AWAITING_PAYMENT_MARGIN_SECONDS` (30), `SAGA_REFUND_PENDING_OVERDUE_SECONDS` (300), `SAGA_TRIP_CANCEL_STALL_SECONDS` (120), `SAGA_TRIP_CANCEL_REFUNDS_OVERDUE_SECONDS` (900), `SAGA_SWEEP_INTERVAL_MS` (2000), `SAGA_SWEEP_ENABLED` (`!== 'false'`).
2. Create migration `1798100000002-booking-saga-sweeper-and-parking.ts` adding `parked_at timestamptz NULL`, `parked_reason text NULL` to `booking_draft` (plus partial index `WHERE parked_at IS NOT NULL`) and `parked_at timestamptz NULL`, `parked_reason text NULL`, `sweep_attempts integer NOT NULL DEFAULT 0` to `trip_cancellation_run`, and creating `saga_sweep_audit`. Register in `index.ts`.
3. Update `BookingDraftEntity` and create `SagaSweepAuditEntity` + `SagaSweepAuditRepository` (or methods in `BookingFlowRepository` — wait: check `feature-module-boundaries.spec.ts`! If we add `saga-sweep-audit.repository.ts`, move `repositories/` already exists in `flow/repositories/`!).
4. In `BookingFlowRepository`:
   - Narrow `expireAllDue()` to `flow_state IN ('seats_held', 'payment_starting') AND parked_at IS NULL`.
   - Add `AND parked_at IS NULL` to `claimResumable()`, `claimCompensable()`, and `expireAllDue()`.
   - Add `AND compensation_status <> 'complete' AND NOT charge_cancelled` to `beginConfirming()`.
   - Add `reconcileBeginConfirming(...)` for Stripe-verified reconciliation (allows `'awaiting_payment'`, `'seats_held'`, `'payment_starting'`, `'expired'`, `'abandoned'`, `'failed'` with `tickets_issued_at IS NULL` & `flow_state <> 'refunded'` & `parked_at IS NULL`, resetting `charge_cancelled = false` if needed).
   - Add `parkBookingDraft(id, attempts, reason)`, `unparkBookingDraft(id)`, `findOverduePrePaymentOrStalled(...)`, `findOverdueAwaitingPayment(marginSeconds)`, `findOverdueRefunding(overdueSeconds)`, `listParkedDrafts(limit)`.
5. Update `BookingFlowWorker` & `BookingFlowService`:
   - At `attempts >= settings.maxAttempts`, call `parkBookingDraft`, upsert `booking_compensation_dead_letter`, record `saga_sweep_audit` (`action: 'parked'`), append `booking.saga.swept` (`action: 'parked'`), and stop retrying.
   - Add `sweep(actor)` covering every overdue non-final state (recording `saga_sweep_audit` + `booking.saga.swept` whenever an overdue row is resumed, compensated, or parked; resuming `refund_pending` via `payment.GetRefundStatus`!).
6. Update `TripDisruptionRepository` & `TripDisruptionWorker`:
   - Exclude `parked_at IS NULL` in `claimDueCancellationRun()`.
   - Add `sweep(actor)` checking stalled `discovering`/`voiding` (`> 120s`) and stalled `awaiting_refunds` (`> 900s`), re-syncing via `payment.GetRefundStatus` when available, parking after `MAX_SAGA_ATTEMPTS`, and auditing in `saga_sweep_audit` + `booking.saga.swept`.
7. Implement `BookingReconciliationService` and expose all 6 new RPCs in `BookingFlowGrpcController` + `dto/booking-flow-request.dto.ts`, wired in `BookingFlowModule`.

- [ ] **Step 4: Run booking unit tests and architecture/feature boundary checks**

Run: `npx vitest run apps/booking/ test/unit/ test/skeleton/apps.spec.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add apps/booking
git commit -m "feat(booking): add stuck-saga sweeper, bounded parking, unpark, and reconciliation RPCs"
```

---

### Task 5: `payment` Stripe Paged Reconciliation, Audit Store, BR-46 Refund Dates & Scheduler (`apps/payment`)

**Files:**
- Create: `apps/payment/src/config/reconciliation.settings.ts`
- Modify: `apps/payment/src/config/env.schema.ts` (add optional `BOOKING_GRPC_URL`, `RECONCILE_*`)
- Create: `apps/payment/src/database/migrations/1798100000002-create-reconciliation-tables.ts`
- Modify: `apps/payment/src/database/migrations/index.ts`
- Modify: `apps/payment/src/modules/cards/services/stripe.service.ts` (`listPaymentIntentsWindow`, `listRefundsWindow`, `listRefundsByPaymentIntent`)
- Modify: `apps/payment/src/modules/charges/types/payment-intent.types.ts` (add `created?: number` to `PaymentIntentSnapshot`, add `StripeRefundSnapshot`)
- Modify: `apps/payment/src/modules/charges/repositories/payment-charge.repository.ts` (add `upsertReconciledCharge`, `listChargesInWindow`, `bindPaymentIntent`)
- Modify: `apps/payment/src/modules/charges/repositories/refund.repository.ts` (add `listPendingOlderThan`, `listInWindow`, `markRefundedWithStripeDate`)
- Modify: `apps/payment/src/modules/charges/repositories/refund-attempt.repository.ts` (add `findCurrentOrLatest`, `createFallbackAttempt`)
- Modify: `apps/payment/src/modules/charges/services/charge-webhook.service.ts` (handle reconciled bind when `intentCreationStartedAt` was missing)
- Modify: `apps/payment/src/modules/charges/services/refund-webhook.service.ts` (use `cairoCivilDateOf(new Date(stripeRefund.created * 1000))` when `stripeRefund.created` present)
- Create: `apps/payment/src/modules/charges/entities/reconciliation-run.entity.ts`
- Create: `apps/payment/src/modules/charges/entities/reconciliation-finding.entity.ts`
- Create: `apps/payment/src/modules/charges/entities/reconciliation-audit-entry.entity.ts`
- Create: `apps/payment/src/modules/charges/repositories/reconciliation.repository.ts`
- Create: `apps/payment/src/modules/charges/reconciliation-events.factory.ts`
- Create: `apps/payment/src/modules/charges/services/stripe-reconciliation.service.ts`
- Create: `apps/payment/src/modules/charges/workers/stripe-reconciliation.worker.ts`
- Modify: `apps/payment/src/modules/charges/charges-persistence.module.ts`
- Modify: `apps/payment/src/modules/charges/charges.module.ts` (register `BOOKING_GRPC_CLIENT`)
- Modify: `apps/payment/src/modules/charges/payment.grpc.controller.ts`
- Modify: `apps/payment/src/modules/charges/dto/refund-operations.dto.ts` (or new `reconciliation.dto.ts` in `dto/`)
- Test: `apps/payment/src/modules/charges/services/stripe-reconciliation.service.spec.ts`

**Interfaces:**
- Consumes: `StripeService`, `BookingGrpcService.getReconciliationSnapshot`, `BookingGrpcService.reconcilePaidBooking`, `ReconciliationDiscrepancyFoundPayloadV1`, `ReconciliationDiscrepancyRepairedPayloadV1`, `ChargeWebhookService`, `RefundWebhookService`, `RefundExecutionWorker`.
- Produces:
  - `StripeReconciliationService.run(input: { windowType: 'recent' | 'daily' | 'manual'; actorType: 'job' | 'operator'; actorAccountId?: string; correlationId?: string; isScheduled?: boolean }): Promise<ReconciliationRunResult>`
  - `StripeReconciliationService.getReport(query: GetReconciliationReportRequest): Promise<GetReconciliationReportResponse>`
  - `StripeReconciliationService.getRefundStatus(request: GetRefundStatusRequest): Promise<GetRefundStatusResponse>`
  - `StripeReconciliationWorker` (schedules recent + daily runs on `onApplicationBootstrap` when enabled)

- [ ] **Step 1: Write failing unit tests in `stripe-reconciliation.service.spec.ts`**

Test every case from the spec & builder check:
1. `CHARGED_WITHOUT_TICKETS`: Stripe PI succeeded (> grace period), `booking` has 0 tickets -> binds/creates `payment_charge`, records `reconciled:${pi.id}:succeeded`, calls `booking.reconcilePaidBooking`, audits `repaired`, emits `discrepancy-found` & `discrepancy-repaired`.
2. Grace period: Stripe PI created 3s ago (`> graceCutoff`) -> completely ignored.
3. `TICKETS_WITHOUT_CHARGE`: `booking` has active tickets, Stripe has no succeeded PI (confirmed by direct fallback lookup too) -> flagged `TICKETS_WITHOUT_CHARGE` (`action: 'flagged'`), never voids anything, emits `discrepancy-found`.
4. `REFUND_MISSING_AT_STRIPE`: `pending` refund absent at Stripe (and within 24h `SAFE_WINDOW_MS`) -> calls `stripe.createRefund` with exact original `stripeIdempotencyKey` (`attempt.stripeIdempotencyKey`), never creates a second refund on repeat run; if `firstSubmittedAt >= 24h` old -> flags `REFUND_IDEMPOTENCY_EXPIRED` instead of calling `createRefund`.
5. `REFUND_WEBHOOK_LOST` & `UNMATCHED_STRIPE_REFUND`: Stripe succeeded refund matching `pending` refund -> marks `refunded` with Stripe's `created` Cairo date (`cairoCivilDateOf(new Date(created * 1000))`) and emits `payment.refund.completed` (`reconciled: true`); unmatched Stripe refund -> flagged `UNMATCHED_STRIPE_REFUND`.
6. Amount mismatches (`CHARGE_AMOUNT_MISMATCH`, `REFUND_AMOUNT_MISMATCH`) & `UNMATCHED_STRIPE_CHARGE` -> flagged only, never auto-adjusted.
7. Half data repairs nothing: Stripe pagination fails on page 2 -> run stops with `status = 'failed'`, `failureReason` recorded, ZERO repairs executed. Booking gRPC unreachable on snapshot -> stops with zero repairs. Dependency fails mid-repair -> stops loop immediately and records `status = 'failed'`.
8. Advisory lock contention: scheduled tick returns `skipped_locked`; manual trigger returns `PaymentError(ErrorCode.CONFLICT)` if lock remains held past 5s wait.

- [ ] **Step 2: Run unit test to verify it fails**

Run: `npx vitest run apps/payment/src/modules/charges/services/stripe-reconciliation.service.spec.ts`
Expected: FAIL

- [ ] **Step 3: Implement Stripe window paging, reconciliation tables, `ReconciliationRepository`, `StripeReconciliationService`, `StripeReconciliationWorker`, and gRPC handlers**

1. Create `apps/payment/src/config/reconciliation.settings.ts` and update `apps/payment/src/config/env.schema.ts`.
2. Update `StripeService` (`listPaymentIntentsWindow`, `listRefundsWindow`, `listRefundsByPaymentIntent`, include `created: intent.created` on `PaymentIntentSnapshot`).
3. Update `RefundWebhookService.reconcile()` to pass `stripeRefund.created ? cairoCivilDateOf(new Date(stripeRefund.created * 1000)) : cairoCivilDateOf(new Date())`.
4. Create migration `1798100000002-create-reconciliation-tables.ts` (`reconciliation_run`, `reconciliation_finding`, `reconciliation_audit_entry`) and register in `index.ts`.
5. Create entities, `ReconciliationRepository`, `reconciliation-events.factory.ts`, `StripeReconciliationService`, `StripeReconciliationWorker`, and wire into `ChargesPersistenceModule`, `ChargesModule` (adding `BOOKING_GRPC_CLIENT`), and `PaymentGrpcController` (`RunReconciliation`, `GetReconciliationReport`, `GetRefundStatus`).
6. Ensure `StripeReconciliationWorker` is guarded by `reconciliationEnabled()` (`RECONCILE_ENABLED !== 'false' && paymentRecoveryEnabled()`) so `apps.spec.ts` and unit tests compile cleanly without running background timers unexpectedly.

- [ ] **Step 4: Run payment unit tests, architecture checks, and `apps.spec.ts`**

Run: `npx vitest run apps/payment/ test/unit/ test/skeleton/apps.spec.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add apps/payment
git commit -m "feat(payment): add paged Stripe reconciliation service, worker, audit store, and BR-46 date fix"
```

---

### Task 6: `gateway` Operator API, CLI Command & Compose Env (`apps/gateway`, `scripts/`, `docker-compose.yml`)

**Files:**
- Modify: `apps/gateway/src/config/env.schema.ts`
- Modify: `apps/gateway/src/modules/operations/operations.module.ts`
- Create: `apps/gateway/src/modules/operations/reconciliation-operations.grpc.client.ts`
- Create: `apps/gateway/src/modules/operations/dead-letter-operations.grpc.client.ts`
- Create: `apps/gateway/src/modules/operations/services/reconciliation-operations.service.ts`
- Create: `apps/gateway/src/modules/operations/services/dead-letter-operations.service.ts`
- Create: `apps/gateway/src/modules/operations/dto/reconciliation-operations.dto.ts`
- Create: `apps/gateway/src/modules/operations/types/reconciliation-operations.types.ts`
- Modify: `apps/gateway/src/modules/operations/operations.controller.ts`
- Create: `scripts/ops-dead-letters.ts`
- Modify: `package.json` (add `"ops:dead-letters": "tsx scripts/ops-dead-letters.ts"`)
- Modify: `docker-compose.yml` (add `BOOKING_GRPC_URL` to `payment`)
- Create/Update: `apps/gateway/src/modules/operations/reconciliation-operations.controller.spec.ts`

**Interfaces:**
- Consumes: `PaymentGrpcService` (`RunReconciliation`, `GetReconciliationReport`), `BookingGrpcService` (`RunSagaSweep`, `ListParkedSagas`, `UnparkSaga`, `GetSagaSweepReport`), `DeadLetterGrpcService` across `catalog`, `identity`, `inventory`, `booking`, `payment`, `notification`, plus in-process `DeadLetterAdminService` for `gateway`.
- Produces:
  - `GET /api/v1/operations/reconciliation/report` (`@RequireRole('operator')`)
  - `POST /api/v1/operations/reconciliation/run` (`@RequireRole('operator')`)
  - `GET /api/v1/operations/sagas/parked` (`@RequireRole('operator')`)
  - `POST /api/v1/operations/sagas/sweep` (`@RequireRole('operator')`)
  - `POST /api/v1/operations/sagas/:targetId/unpark` (`@RequireRole('operator')`)
  - `GET /api/v1/operations/dead-letters` (`@RequireRole('operator')`)
  - `POST /api/v1/operations/dead-letters/:service/:id/replay` (`@RequireRole('operator')`)
  - `POST /api/v1/operations/dead-letters/:service/queues/:queue/replay` (`@RequireRole('operator')`)

- [ ] **Step 1: Write failing unit tests for new `OperationsController` routes and operator/traveller role guards**

In `apps/gateway/src/modules/operations/reconciliation-operations.controller.spec.ts`, test delegation to `ReconciliationOperationsService` and `DeadLetterOperationsService`, DTO validation, and verify `route-access-levels.spec.ts` recognizes all new routes as `@RequireRole('operator')` (non-public).

- [ ] **Step 2: Run tests to verify failure**

Run: `npx vitest run apps/gateway/src/modules/operations/reconciliation-operations.controller.spec.ts`
Expected: FAIL

- [ ] **Step 3: Implement gateway gRPC clients, services, DTOs, controller routes, CLI script, and compose env**

1. Register `BOOKING_OPERATIONS_GRPC` + `PAYMENT_OPERATIONS_GRPC` + 6 `DEAD_LETTER_<SERVICE>_GRPC` clients in `OperationsModule` (note: keep `DeadLetterAdminModule` exported/imported properly so `DeadLetterOperationsService` can inject `DeadLetterAdminService` for `service === 'gateway'` or route to gRPC for the 6 downstream services).
2. Use a `30_000ms` deadline on `RunReconciliation` and `RunSagaSweep` calls, and `5_000ms` on reads/unpark/DLQ calls; forward caller metadata + correlation ID via `createGrpcMetadataWithCaller(this.cls)`.
3. Implement all 8 routes on `OperationsController` decorated with `@RequireRole('operator')`.
4. Create `scripts/ops-dead-letters.ts` supporting `list`, `replay`, and `replay-queue` against the gateway operator HTTP API (using an operator token) or documented env/CLI flags, and add `"ops:dead-letters"` to `package.json`.
5. Add `BOOKING_GRPC_URL: ${BOOKING_GRPC_URL:-booking:50051}` to `payment` service in `docker-compose.yml`.

- [ ] **Step 4: Run gateway tests, route access levels, boundary tests, and lint**

Run: `npx vitest run apps/gateway/ test/unit/ test/skeleton/apps.spec.ts && npm run lint`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add apps/gateway scripts/ops-dead-letters.ts package.json docker-compose.yml
git commit -m "feat(gateway): expose operator reconciliation, manual sweep, parked saga, and dead-letter endpoints"
```

---

### Task 7: Full Integration, Concurrency Race & Authorization Verification (`test/integration/`, `test/e2e/`)

**Files:**
- Create: `test/integration/reconciliation-and-sweeper.int-spec.ts`
- Create: `test/integration/dead-letters-replay.int-spec.ts`
- Modify: `test/e2e/operations-api.e2e-spec.ts` (or create `test/e2e/reconciliation-operations.e2e-spec.ts`)
- Modify: `vitest.config.holds.ts` / `vitest.config.integration.ts` if needed so new integration tests run in the right tier (check file patterns first!)

**Interfaces:**
- Consumes: real Postgres (`payment`, `booking`, `inventory`, `notification`, `gateway`), real RabbitMQ ephemeral vhost (`rabbit-vhost.ts`), `StripeReconciliationService`, `BookingFlowWorker`, `TripDisruptionWorker`, `DeadLetterAdminService`, `EventConsumerService`, `OperationsController` / gateway HTTP app.

- [ ] **Step 1: Write integration test suite `reconciliation-and-sweeper.int-spec.ts` (running against real Postgres + RabbitMQ + controlled Stripe stub)**

Cover every reconciliation & sweeper AC:
1. §6.5 charged without tickets -> completes under BR-36 with (a) same seats, (b) reallocated seats + notification event, and (c) no seats -> full refund including fee + notification event + audit entry.
2. Charge 3 seconds old (< grace period) -> untouched.
3. Tickets exist with no successful charge at Stripe -> flagged & alerted, tickets remain `active`.
4. `Pending` refund missing at Stripe -> creates exactly 1 refund with original idempotency key; repeat run creates zero additional refunds.
5. Stripe refund matches `Pending` refund -> marked `refunded` with Stripe's date (`cairoCivilDateOf(new Date(created * 1000))`); manual dashboard refund matching nothing -> flagged.
6. Double-run (`run()` twice) and concurrent run (`Promise.all([run(), run()])`) -> identical findings, single repair.
7. Mid-run Stripe outage (throws on page 2) -> stops with `status = 'failed'` and reason, repairs nothing unverified.
8. `awaiting_payment` past hold expiry + margin with no charge -> seats released & Stripe PaymentIntent cancelled.
9. Paid saga whose tickets never issued -> sweeper completes and issues tickets once.
10. **Concurrent sweeper + late webhook (`Promise.all`)** on the same `awaiting_payment` booking -> exactly one outcome (`confirmed`/`refunded` OR `expired` + seats released + PI cancelled).
11. Saga failing `> MAX_SAGA_ATTEMPTS` -> parked in operator-visible state with reason, stops retrying on subsequent sweeps, and can be unparked.

- [ ] **Step 2: Write integration test suite `dead-letters-replay.int-spec.ts` & gateway authorization test**

1. Consumer exhausts retries on real RabbitMQ -> row appears in `dead_letter_message` and `<queue>.dlq` with event type, failure reason, attempts, correlation ID, first & last failure timestamps, and masked PII (`email`, `nationalId`, `passengerName`).
2. Fix failure cause and call `replayOne()` / `replayQueue()` -> handler runs once via normal consumer & `processed_event`, emits `platform.dead-letter.replayed`; replaying a second time changes nothing (`processed_event` deduplicates).
3. Replaying a message whose handler still fails -> returns straight to DLQ (`dead_letter_message`) without looping through retry queues.
4. Replaying a dead-lettered `booking.confirmed` after `catalog.trip.cancelled` was processed -> skipped cleanly (`status = 'skipped'`, `skip_reason = 'trip_cancelled'`), zero confirmation email or reminders created.
5. Gateway HTTP auth test: traveller token requesting `GET /api/v1/operations/reconciliation/report`, `POST /api/v1/operations/sagas/sweep`, `GET /api/v1/operations/dead-letters`, and `POST /api/v1/operations/dead-letters/:service/:id/replay` receives `403 Forbidden`; operator token succeeds.

- [ ] **Step 3: Start compose stack (`postgres`, `rabbitmq`, `redis`) and run all test tiers**

Run:
- `docker compose up -d postgres rabbitmq redis`
- `npm run lint`
- `npm run test`
- `npm run test:int`
- `npm run test:holds`
- `npx vitest run test/integration/reconciliation-and-sweeper.int-spec.ts test/integration/dead-letters-replay.int-spec.ts`
Expected: ALL PASS with zero skipped or relaxed assertions on our suites.

- [ ] **Step 4: Final commit**

```bash
git add test/ vitest.config*.ts
git commit -m "test(plat-4): verify reconciliation, stuck-saga sweeper, concurrency race, DLQ replay, and auth"
```

---

## Self-Review Results
1. **Spec coverage:** Every requirement in §5.1–§5.6 and every AC/edge case in `<USER_REQUEST>` maps directly to Tasks 1–7 (`RECONCILE` recent + daily + manual, §6.5 BR-36 same/reallocated/full refund, grace period, tickets-without-charge flag-only, missing refund same idempotency key + 24h guard, lost webhook Stripe date + unmatched refund flag, half-data abort, double-run/concurrent lock, `SWEEP` automatic + manual + all non-final states + OPS-2 + concurrent race test + parking + unpark, `REPORT` unified audit, `DEAD LETTERS` all services + PII masking + replay-one/all + deduplication + no-loop + `booking.confirmed` after trip cancelled, 4 domain events, operator vs traveller refusal).
2. **Type & interface consistency:** All proto names, gRPC method names, event keys, and module tokens (`DEAD_LETTER_STORE`, `DeadLetterAdminModule`, `BookingReconciliationService`, `StripeReconciliationService`, `OperationsController`) match across tasks.
3. **Review focus coverage:** Every edge case listed in `Review Focus` is explicitly pinned by unit & integration tests in Tasks 2, 4, 5, and 7.
