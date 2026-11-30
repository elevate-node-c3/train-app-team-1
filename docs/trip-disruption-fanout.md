# ENR Trip Delay & Cancellation Fan-Out — Service Map & Architecture (§2.2 Q1)

## 1. Decision: Cross-Service Choreography + Service-Local Durable Orchestration

State changes across the six participating services (`gateway`, `catalog`, `inventory`, `booking`, `payment`, `notification`) propagate via **choreographed domain events** over RabbitMQ (`train.events` topic exchange), backed in every service by a transactional outbox (`outbox_event`) and idempotent inbox (`processed_event`) with `retryIndefinitely: true` on operational queues.

Within `booking`, a **durable local orchestrator** (`TripCancellationWorker`) processes ticket discovery and voiding in bounded Postgres-leased batches and aggregates progress in `trip_cancellation_run`. Within `payment`, `RefundExecutionWorker` orchestrates rate-limited Stripe refund dispatch and reconciliation.

### Why Choreography Across Services (Instead of Central gRPC Orchestration)

- `catalog` owns schedules, dated trips, and stops, not tickets, payments, or notifications. Having `catalog` call 400 ticket voids or manage refund retries over gRPC would couple `catalog` to downstream outages and violate service boundaries.
- `booking` already owns issued tickets, `booking_draft`, and cancellation policy (BOOK-4).
- `payment` already owns `refund`, `refund_attempt`, Stripe rate-limit/429 retries, and webhook reconciliation (PAY-3).
- `inventory` already owns `inventory_trip`, `seat_hold_group`, and `seat_occupation`.

---

## 2. The Three Required Questions

### 1. Who knows when it is finished?

**`booking` owns `trip_cancellation_run` and determines completion.**

- Only `booking` knows the exact active ticket count (`total_tickets`) and booking count (`total_bookings`) discovered once `cancelled_trip` is locked.
- `booking` voids active tickets in chunks of 50 bookings, increments `voided_tickets`, and tracks refund outcomes (`refunded_count`, `failed_count`, derived `pending_count = total_tickets - refunded_count - failed_count`) from `payment.refund.completed` and `payment.refund.failed`.
- `booking` also tracks `seats_closed` (from `inventory.trip.seats-closed`) and `notified_bookings` (from `notification.trip-cancellation.notified`).
- **Completion rule (D10, BR-54):** `finished = true` when `discovery_complete = true`, `voided_tickets === total_tickets`, and `pending_count === 0` (every refund is either `Refunded`, or `Failed` and visible to operators). Notifications are reported alongside progress (`notifiedBookings / totalAffectedBookings`) and **never** gate `finished`.
- When `finished` becomes `true`, `booking` appends `booking.trip-cancellation.finished` to its outbox; `catalog` consumes it to record the final `ticketsAffected` count in `operations_audit_outcome` (preserving `operations_audit`'s append-only trigger).

### 2. Who retries a ticket that got stuck?

Each owning service retries its own work from durable Postgres tables or AMQP TTL retry queues:

- **Ticket voiding (`booking`):** If `booking` crashes after voiding 200 of 400 tickets, `TripCancellationWorker` claims the `trip_cancellation_run` via `FOR UPDATE SKIP LOCKED` with a 20-second lease on restart and resumes voiding the remaining active tickets (`WHERE trip_id = $1 AND status = 'active'`).
- **Stripe refund execution (`payment`):** `RefundExecutionWorker` claims queued or expired-lease `refund_attempt` rows (`FOR UPDATE SKIP LOCKED`), throttled by a client-side token bucket (`20 req/s` default, under Stripe's `25 req/s` endpoint limit). HTTP `429` responses trigger exponential backoff with jitter on the **same** `refund_attempt` and **same** `stripeIdempotencyKey` without tripping the circuit breaker. `RefundWebhookService.reconcile()` polls unresolved attempts; permanent/closed-card failures transition `refund.status = 'failed'` for operator visibility and retry (`GET /api/v1/operations/refunds`).
- **Seat closure (`inventory`) & notifications (`notification`):** Durable AMQP queues configured with `retryIndefinitely: true` (`1s / 3s / 9s` TTL retry queues) retry transient failures without dropping messages.

### 3. What happens while one of the five services is down?

Because every cross-service handoff is persisted in `outbox_event` before commit and buffered in durable RabbitMQ queues, no downed service blocks the others:

- **`notification` down:** `catalog`, `inventory`, `booking`, and `payment` complete trip cancellation, seat closure, voiding of all 400 tickets, and all 400 refunds; `finished` becomes `true`. `booking.trip-cancellation.booking-voided` and `booking.trip-affected-by-delay` remain safely queued in RabbitMQ and deliver once per booking upon `notification` restart (BR-54).
- **`payment` down:** `catalog` removes the trip from search, `inventory` closes seats/holds, and `booking` records `cancelled_trip` (blocking new charges/tickets) and voids all 400 tickets (`refund_status = 'pending'`). `finished` stays `false` (`pendingCount = 400`) until `payment` restarts and drains its queue.
- **`inventory` down:** `booking` still voids all 400 tickets and triggers refunds; `catalog.trip.cancelled` waits in `inventory.trip-lifecycle` until `inventory` restarts. `booking`'s `cancelled_trip` gate already refuses new bookings and payment confirmations.
- **`booking` down:** `catalog` commits `dated_trip.status = 'cancelled'`, invalidates caches, appends `catalog.trip.cancelled`, and returns `202 Accepted` (`status: 'PENDING_DISCOVERY'`). `booking` discovers and processes the fan-out upon restart.
- **`catalog` down (after publishing):** `inventory`, `booking`, `payment`, and `notification` complete the full fan-out; when `catalog` restarts, it consumes `booking.trip-cancellation.finished` and records `ticketsAffected`.

---

## 3. Redis Cache Keys & Invalidation Events (§2.3 Rule 2)

| Cache Entry | Exact Redis Key | Invalidated By |
|---|---|---|
| Search results (all dates/classes/trains) | `catalog:search:v2:${originStationId}:${destinationStationId}:${serviceDate}:${travelClassId}:${trainNumber ?? '*'}:rv${routeVersion}` via `catalog:route-version:v1:${originStationId}:${destinationStationId}` | `catalog.trip.cancelled`, `catalog.trip.delayed` |
| Trip stops timeline | `catalog:trip-stops:v1:${tripId}:${originStationId}:${destinationStationId}` | `catalog.trip.cancelled`, `catalog.trip.delayed` |
| Availability version & counts | `catalog:availability-version:v1:${tripId}` and `catalog:availability:v${version}:${tripId}:${originStationId}:${destinationStationId}:${travelClassId}` | `catalog.trip.cancelled`, `inventory.trip.seats-closed`, `inventory.seat.availability-changed` |

When Redis is unreachable at invalidation time, `CacheAsideService` bypasses Redis to query Postgres directly (which already excludes `status = 'cancelled'` trips and returns delayed stop times), while `catalog_cache_invalidation_pending` + `retryIndefinitely` consumers flush all pending version increments and key deletions as soon as Redis reconnects.

