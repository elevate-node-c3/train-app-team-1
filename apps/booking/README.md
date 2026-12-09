# Booking Service

Booking owns what a traveller is assembling: the passengers, the trains, the
locked price, the hold on the seats and the charge. One row carries all of it.

## Owner

[@Hajar-Elewa](https://github.com/Hajar-Elewa) — see [docs/ownership.md](../../docs/ownership.md).

## What it owns

The checkout saga and everything a traveller ends up holding:

- **The draft**, from quote to confirmation, with the idempotency key that
  makes a repeated submit resume one booking rather than hold a second set of
  seats.
- **The hold's lifetime as checkout sees it** — inventory owns the seats, but
  booking owns whether this booking still has them.
- **The locked price** (BR-30, BR-31) and the booking fee.
- **Tickets**: the signed QR, the share link, the PDF, and the only copy of
  the ticket signing key.
- **Cancellation and its refund bookkeeping**, including the per-cancellation
  idempotency key that stops a double refund.
- **The saga sweeper**, which finishes or compensates anything left stuck.

## Contracts

**Serves** `BookingService` (`SubmitBooking`, `AcceptTerms`,
`ContinueToPayment`, `AbandonBooking`, `GetBooking`, plus
`GetTripCancellationProgress`, `GetReconciliationSnapshot` and
`ReconcilePaidBooking` for catalog and payment) and `TicketService` (the paid
and cancelled lists, the QR, the PDF, share links, the conductor's check, the
public verification keys, and cancellation preview and confirm).

**Calls** identity's private `ResolveHoldPassengers`, inventory's
`CreateHold` / `GetHold` / `ExtendHold` / `ReleaseHold` / `SettleHold`,
catalog's `QuoteBooking` and `GetTripOperationalState`, and payment's
`StartCharge` / `CancelCharge` / `RefundCharge` / `GetRefundStatus`.

Its two budgets are `BOOKING_GRPC_TIMEOUT_MS` (8s, the hold) and
`FLOW_GRPC_DEADLINE_MS` (1.8s, the saga's other steps); the reasoning is in
[docs/grpc-deadlines.md](../../docs/grpc-deadlines.md).

## Events

| Published                                  | Carries                                                  |
| ------------------------------------------ | -------------------------------------------------------- |
| `booking.awaiting-payment`                 | the saga's position before a charge                      |
| `booking.expired-before-payment`           | a hold that ran out first                                |
| `booking.abandoned`                        | the drop-off KPI and reconciliation read it              |
| `booking.confirmed`                        | the booking and its tickets                              |
| `booking.seats-changed`                    | seats reallocated after confirmation                     |
| `booking.refunded`                         | a refunded booking                                       |
| `ticket.cancelled`                         | one traveller cancelled one ticket                       |
| `booking.trip-cancellation.booking-voided` | a booking voided because the operator cancelled its trip |
| `booking.trip-cancellation.finished`       | every ticket on that trip handled                        |
| `booking.trip-affected-by-delay`           | a delay a traveller must be told about                   |
| `booking.trip-delay.counted`               | the delay's effect, back to catalog                      |
| `booking.saga.swept`                       | the sweeper's audit trail                                |

| Consumed                                                                                              | Why                                                                                |
| ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `inventory.hold.held`, `inventory.hold.released`, `inventory.hold.expired`, `inventory.hold.extended` | the hold's lifecycle, one queue per event type so no parser gets the wrong message |
| `payment.charge.succeeded`                                                                            | the saga's gate: this is what confirms a booking                                   |
| `payment.refund.completed`, `payment.refund.failed`                                                   | the refund's outcome                                                               |
| `catalog.trip.cancelled`, `catalog.trip.delayed`                                                      | an operator changed a trip someone has booked                                      |
| `inventory.trip.seats-closed`                                                                         | the trip sold out                                                                  |
| `notification.trip-cancellation.notified`                                                             | the fan-out acknowledged                                                           |

The full table is [docs/event-catalogue.md](../../docs/event-catalogue.md).

## Cache keys

None. Booking owns no Redis key, deliberately: every answer about a booking,
a hold or a ticket is read from its own row, because a stale one here is a
seat sold twice or a refund paid twice. The tickets repository is documented as
"every read; one statement per page, never cached".

## Environment

| Variable                                                                                                                                                                               | Notes                                                 |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| `BOOKING_IDENTITY_SERVICE_KEY`, `BOOKING_INVENTORY_SERVICE_KEY`                                                                                                                        | the private calls; **no development fallback**        |
| `TICKET_SIGNING_*`                                                                                                                                                                     | the Ed25519 signing key and the retained previous one |
| `SAGA_PRE_PAYMENT_OVERDUE_SECONDS`, `SAGA_AWAITING_PAYMENT_MARGIN_SECONDS`, `SAGA_CONFIRMING_OVERDUE_SECONDS`, `SAGA_REFUNDING_OVERDUE_SECONDS`, `SAGA_REFUND_PENDING_OVERDUE_SECONDS` | when the sweeper considers a state stuck              |
| `SAGA_MAX_ATTEMPTS`, `MAX_SAGA_ATTEMPTS`, `SAGA_SWEEP_LOCK_ID`                                                                                                                         | the sweeper's retry ceiling and its advisory lock     |
| `OPS2_DISCOVERING_OVERDUE_SECONDS`, `OPS2_AWAITING_REFUNDS_OVERDUE_SECONDS`, `OPS2_MAX_SWEEP_ATTEMPTS`                                                                                 | the trip-cancellation fan-out's own thresholds        |

Plus the platform's `DATABASE_URL`, `REDIS_URL`, `RABBITMQ_URL` and outbox
settings.

## Tests

```bash
npx vitest run apps/booking                                  # this service
npm run test:int -- test/integration/booking-confirmation.int-spec.ts
npm run test:int -- test/integration/reconciliation-and-sweeper.int-spec.ts
npm run test:holds                                           # the hold tier
npm run test:e2e -- test/e2e/resilience-drill.e2e-spec.ts
```

## Runbook

### When it is down

Search and sign-in are unaffected; **nothing can be booked**. The drill records
search **ok** at 105ms, sign-in **ok** at 426ms and a first booking failing,
because booking owns the saga.

Seats are not stranded. Holds expire in the database whether booking is running
or not, so a crash mid-checkout releases the seats on its own. On restart the
sweeper picks up anything between states and either finishes or compensates it.

```bash
docker compose up -d booking
npm run ops:dlq -- list --service booking
docker compose exec postgres psql -U postgres -d booking \
  -c "SELECT flow_state, count(*) FROM booking_draft GROUP BY flow_state;"
```

A pile of rows in `confirming` or `refunding` is the sweeper's work, not
yours — give it an interval before intervening.

### Replaying its dead letters

```bash
npm run ops:dlq -- list --service booking
npm run ops:dlq -- replay --service booking --id <uuid>
npm run ops:dlq -- replay-queue --service booking --queue <queueName>
```

A dead-lettered `payment.charge.succeeded` is the serious one: a traveller has
paid and the booking is not confirmed. Replay it first. It is safe — the
consumer claims the envelope id in `processed_event`, so a replay confirms
once.

### Drill outcome

From [docs/resilience-drill.md](../../docs/resilience-drill.md): booking killed
at the moment seats are submitted leaves search and sign-in **ok** and the
booking failing. The drill's money criteria close here — a traveller is never
charged without a ticket, and a charge without a ticket is reconciled rather
than left.

## One aggregate

There is a single table, `booking_draft`. The draft and its hold are the same
thing, so there is no second row to keep in step:

- `hold_intent`, `passenger_snapshot`, `hold_id`, `hold_state`, `hold_version`,
  `hold_snapshot` — the hold, owned by the draft module (MT-02)
- `flow_state`, `idempotency_key`, `quoted_legs`, `travel_class`, the three
  `*_piastres` columns, `terms_accepted_at`, `payment_reference` — checkout
- `compensation_*`, `hold_released`, `charge_cancelled`, `late_payment` — what
  is still owed if the booking does not complete
- `resume_next_attempt_at`, `lease_until`, `lease_owner` — the worker's claim

`status` is the draft's lifecycle, `hold_state` mirrors inventory's hold, and
`flow_state` is how far checkout has reached. They answer different questions.

Events go to the standard `outbox_event` table the messaging relay drains.
Inbound hold events are de-duplicated by `processed_event`. Neither is
booking-specific.

## Modules

`modules/draft` owns the hold: it resolves the owner's saved passengers through
identity, calls inventory's `CreateHold` once for every leg and passenger, and
keeps the booking key, the version fencing and the reconciliation that a
timeout needs. `resolveAndHold` is the one implementation of that step.

`modules/flow` owns checkout, in the shape catalog uses — one concern per file:

| File                                           | Holds                                        |
| ---------------------------------------------- | -------------------------------------------- |
| `booking-flow.repository.ts`                   | every write to `booking_draft`               |
| `booking-flow.service.ts`                      | the state machine, and no SQL                |
| `booking-flow.worker.ts`                       | the expiry, resume and compensation sweeps   |
| `booking-flow.validator.ts`                    | `validateSubmit`, the idempotent-retry check |
| `booking-flow.response.ts`                     | the Review Tickets answer                    |
| `booking-flow-events.factory.ts`               | the typed event envelopes                    |
| `booking-flow-error.ts`, `to-rpc-exception.ts` | the refusal, and its status                  |
| `booking-total.ts`                             | the booking fee and total (BR-31)            |

## The flow

```
quote_pending → price_locked → hold_pending → seats_held
                                                  ↓ terms accepted
                                          payment_starting → awaiting_payment
```

`expired`, `abandoned` and `failed` are terminal and owe compensation.

1. **Submit.** The submission is validated before anything is read or held. A
   repeated submit resumes the booking it already made — the unique
   `(user_id, idempotency_key)` index makes a concurrent duplicate a no-op, so
   both requests land on one booking, and a retry is never refused by a later
   passenger edit. A key reused for different content is a conflict.
2. **Quote.** Catalog returns the per-passenger fare and class. The price is
   locked here (BR-30): a later fare change never reaches this booking. The
   server re-checks that a return leg departs after the outbound arrives
   (D7, BR-20).
3. **Hold.** One `CreateHold` for every leg and passenger. Inventory commits
   them together, so a failed return leg is one refusal — there is no partial
   hold to unwind, and no per-leg compensation to get wrong.
4. **Terms.** Recorded once, with its time. The server is the guard: no
   recorded acceptance, no charge.
5. **Pay.** The charge starts, then the hold decides whether the traveller may
   still pay — it can run out while payment is starting.

A step that fails transiently keeps its place for the worker. Anything else is
an answer, and names the train or passenger it is about (BR-57).

## Giving it back

Compensation returns what the booking took, seats before charge, both
idempotent so a retry repeats them. A charge that succeeds while compensating
is recorded as a late payment and alerted, not retried — it needs a human.
After the retry budget the booking is written to
`booking_compensation_dead_letter`, and retrying continues.

Abandoning releases immediately rather than waiting for the hold to lapse
(BR-25).

## Clients

Catalog and payment are called from the flow. Inventory and identity are the
draft module's, so the hold has one caller.

```
CATALOG_GRPC_URL   PAYMENT_GRPC_URL
INVENTORY_GRPC_URL IDENTITY_GRPC_URL   (draft module)
```

## Tickets (TA-108)

The confirmation saga issues one ticket per passenger per leg; `modules/tickets`
owns everything after that. Each ticket row carries its own `snapshot` — the
passenger, the train, the class in plain words (both languages), the
passenger's own boarding and alighting stations with their Cairo times, and the
fare — copied once from what the draft locked at the quote. Nothing is read
back from identity or catalog, so a renamed passenger or a republished
timetable never reaches an issued ticket.

| File                                                  | Holds                                                                     |
| ----------------------------------------------------- | ------------------------------------------------------------------------- |
| `ticket-snapshot.ts`                                  | the snapshot and the QR's claims, built at issuance                       |
| `services/ticket-signer.service.ts`                   | the only holder of the signing key                                        |
| `services/tickets.service.ts`                         | ownership (BR-09), what each ticket allows (BR-39), the conductor's check |
| `tickets.repository.ts`                               | every read; one statement per page, never cached                          |
| `ticket-view.ts`                                      | the card, the shared view and the event's ticket                          |
| `ticket-document.ts`, `ticket-pdf.ts`, `bidi-text.ts` | the printed ticket, English or Arabic (right to left)                     |

**The QR** is a compact JWS over Ed25519, `typ: ticket-qr`, naming its key in
`kid`. It carries the train, the boarding date at the passenger's own station,
both stations, coach, seat, name and the last four National ID digits —
booking never holds more of the ID than identity's mask. Conductors fetch the
public keys from `GET /api/v1/ticket-verifications/keys` and verify offline. An
offline check proves the QR is genuine, **not** that the ticket is still valid:
a ticket cancelled after the scanner last synced still verifies offline.
`POST /api/v1/ticket-verifications` is the online check, against the ticket's
current row.

**Share links** are the same kind of token, `typ: ticket-share`, naming one
ticket and expiring when the passenger arrives. Booking re-reads the ticket on
every open, so a cancellation ends the link at once.

**Keys.** `npm run keys:generate` writes the development key that Compose
mounts. To rotate, set a new `TICKET_SIGNING_KEY_ID` and private key, and list
the old public key in `TICKET_RETIRED_PUBLIC_KEYS` for as long as tickets it
signed may still be travelled on.

```
TICKET_SIGNING_KEY_ID              TICKET_SIGNING_PRIVATE_KEY(_FILE)
TICKET_RETIRED_PUBLIC_KEYS         {"<old kid>":"<public PEM>"}
```
