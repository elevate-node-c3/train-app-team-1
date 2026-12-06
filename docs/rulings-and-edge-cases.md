# Rulings, and the edge cases that worry us

Requirements §9 asks for a table leading from each ruling, D1 to D14, to the
code that enforces it and the test that proves it. §6 asks for the five edge
cases we consider most dangerous.

`test/unit/rulings-table.spec.ts` fails when a row points at a file or a test
that does not exist, so this table cannot rot into a list of good intentions.

## The rulings

Every ruling leads to the line that enforces it and the test that proves it.
One does not, and says so.

| Ruling | What it decides                                                                                                                                                                                                                                          | Enforced by                                                                                                                                                                                                                                                                                                                                                                                                   | Proven by                                                                                                                                      |
| ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| D1     | A seat belongs to a **segment**, not a whole run. A seat freed at Tanta is sold again from Tanta (BR-23).                                                                                                                                                | `apps/inventory/src/database/migrations/1794600000004-create-seat-occupation.ts` — `segment int4range` plus `EXCLUDE USING gist (trip_seat_id WITH =, segment WITH &&) WHERE released_at IS NULL`. Postgres refuses the overlap, so no code path can decide otherwise.                                                                                                                                        | `test/integration/seat-occupation-constraint.int-spec.ts`                                                                                      |
| D2     | The **server** picks seats — side by side, then one coach, then split, and a split is shown before payment (BR-25).                                                                                                                                      | `apps/gateway/src/modules/booking/dto/create-booking.dto.ts` — `NoSeatSelectionPipe` refuses any seat-shaped key recursively; the allocator is `apps/inventory/src/modules/seat-hold/services/hold-core.service.ts`                                                                                                                                                                                           | `apps/gateway/src/modules/booking/booking-validation.spec.ts`, `test/integration/group-seat-allocation.spec.ts`                                |
| D3     | A hold lasts **15 minutes**, extendable once by 5 for 3-D Secure (BR-26).                                                                                                                                                                                | `apps/inventory/src/modules/seat-hold/hold-expiry.policy.ts` — `MAX_HOLD_DURATION_MS`, `EXTENSION_DURATION_MS`, and the earlier of that and the sales cutoff. Expiry is a database column, so abandoned holds release whether any service runs or not.                                                                                                                                                        | `apps/inventory/src/modules/seat-hold/hold-expiry.policy.spec.ts`, `test/integration/hold-expiry-load.int-spec.ts`                             |
| D4     | No National ID at sign-up. A complete profile is required **before the first hold** (BR-10), and "signed in but not bookable" is expressed once.                                                                                                         | `apps/identity/src/modules/auth/access-level.ts` puts `bookable` in the token's claims; `apps/gateway/src/modules/booking/booking.controller.ts` declares `@RequireAccess('bookable')`, so no handler re-checks it                                                                                                                                                                                            | `test/unit/route-access-levels.spec.ts`                                                                                                        |
| D5     | One booking carries **one to four** passengers, from saved passengers (BR-28).                                                                                                                                                                           | `apps/booking/src/modules/flow/booking-flow.validator.ts` — `validateSubmit`; the gateway's `apps/gateway/src/modules/booking/booking-request.guard.ts` refuses it earlier                                                                                                                                                                                                                                    | `apps/booking/src/modules/flow/booking-flow.validator.spec.ts`                                                                                 |
| D6     | One person may not hold two seats on **overlapping segments of one trip, across all accounts** (BR-27).                                                                                                                                                  | **Inventory owns it**, on data that is not the National ID: identity mints a trip-scoped HMAC (`HOLD_PASSENGER_TOKEN_KEYS`) and inventory excludes on `passenger_token` in `apps/inventory/src/database/migrations/1794600000008-create-hold-core.ts` (`apps/inventory/src/modules/seat-hold/entities/seat-hold-passenger.entity.ts`), so one service enforces it without ever learning who the passenger is. | `test/integration/hold-passenger-identity.int-spec.ts`                                                                                         |
| D7     | A round trip is **one booking, two legs, one payment**, held together or not at all (BR-20, BR-26, BR-37).                                                                                                                                               | `apps/booking/src/modules/flow/services/booking-flow.service.ts` — one draft carries both legs, `lockPrice` fails it before any hold if the return departs before the outbound arrives, and inventory's `CreateHold` is atomic across legs                                                                                                                                                                    | `apps/booking/src/modules/flow/services/booking-flow.service.spec.ts`, `apps/booking/src/modules/flow/booking-flow.validator.spec.ts`          |
| D8     | The booking fee is **7% of fare, half-up to the piastre** (BR-31); never refunded on a traveller's cancellation (BR-45), refunded on ENR's (BR-48).                                                                                                      | `apps/booking/src/modules/flow/booking-total.ts` — one pure `priceBooking` that checkout, the response and the refund path all call, so booking, payment and refunds cannot disagree                                                                                                                                                                                                                          | `apps/booking/src/modules/flow/booking-total.spec.ts`                                                                                          |
| D9     | Refund tiers: **>=24h -> 100%, 2-24h -> 50%, <2h -> refused**, with boundaries favouring the passenger (BR-42).                                                                                                                                          | `apps/booking/src/modules/flow/services/ticket-cancellation-policy.ts` — a pure policy; `CANCELLATION_OUTCOME_CHANGED` guards the outcome changing between preview and confirm                                                                                                                                                                                                                                | `apps/booking/src/modules/flow/services/ticket-cancellation-policy.spec.ts`, `test/integration/ticket-cancellation-service.int-spec.ts`        |
| D10    | ENR cancels -> full refund including the fee share, tickets voided. Delay >= 60 min -> free cancellation (BR-48, BR-49). Finished only when discovery is complete, every ticket is voided and no refund is pending (BR-54); notifications never gate it. | `apps/booking/src/modules/flow/services/trip-disruption.service.ts`, with the completion rule written out in `docs/trip-disruption-fanout.md`                                                                                                                                                                                                                                                                 | `test/integration/trip-disruption-fanout.int-spec.ts`                                                                                          |
| D11    | A signed QR verifiable **offline**; an online check also rejects cancelled tickets (BR-38).                                                                                                                                                              | `apps/booking/src/modules/tickets/services/ticket-signer.service.ts` — Ed25519 and the only holder of the private key, loaded by `apps/booking/src/config/ticket-signing-settings.ts`. A conductor holds only the public key, so a lost conductor device cannot forge a ticket.                                                                                                                               | `apps/booking/src/modules/tickets/services/ticket-signer.service.spec.ts`, `apps/booking/src/modules/tickets/services/tickets.service.spec.ts` |
| D12    | A PIN protects **one device**, and is never a password substitute on another (BR-07).                                                                                                                                                                    | **Not implemented.** `apps/identity/src/modules/auth/entities/device-credential.entity.ts` and its repository exist, but nothing in the codebase sets, stores or verifies a PIN.                                                                                                                                                                                                                              | —                                                                                                                                              |
| D13    | **Stripe test mode, EGP, integer piastres** (BR-31, BR-32), with idempotency keys, webhook verification and deduplication, and reconciliation.                                                                                                           | `apps/payment/src/modules/cards/controllers/stripe-webhook.controller.ts` verifies every delivery with the real SDK before acknowledging and records it in a durable inbox; `apps/payment/src/modules/charges/services/payment-intent.service.ts` carries the idempotency key                                                                                                                                 | `test/integration/payment-charge-webhook.int-spec.ts`, `apps/payment/src/modules/cards/controllers/stripe-webhook.controller.spec.ts`          |
| D14    | The server speaks **both** languages: codes in the API, ar/en rendering, and the account's language for mail and push (BR-56).                                                                                                                           | `libs/common/src/envelope/` — the envelope, the exception filter and the message catalogue, so a business rule never names a sentence                                                                                                                                                                                                                                                                         | `libs/common/src/envelope/envelope.spec.ts`                                                                                                    |

### D12 is the one with nothing behind it

Thirteen of the fourteen lead to code and a test. D12 leads to an entity and a
repository that no PIN ever reaches: there is no `setPin`, no `pinHash`, no
verification path anywhere in the codebase. The device credential is the right
shape for it and the feature is simply not built, so the honest row says so
rather than pointing at a table that holds nothing.

## The five edge cases that worry us most

Not the five most obscure — the five where the system is most likely to be
wrong in a way nobody notices. Four of them were found by building and running
the TA-117 load and resilience work; the fifth is the one still open.

### 1. A hold that succeeds after the caller has given up

The hold path serialises on one trip's seats, so under contention the queue
_is_ the latency. At the old deadlines, 400 simultaneous holds all returned a
server error while forty seats were actually held: the work finished after the
gateway had stopped waiting. No seat was double-booked — the exclusion
constraint cannot be talked out of it — but roughly twenty travellers owned a
hold they had been told had failed.

**Why it is dangerous:** a timeout is not a rollback, and nothing in the
response distinguishes "your hold failed" from "your hold worked and you were
not told".

**What holds the line:** the deadlines now exceed the observed worst case
(`BOOKING_REQUEST_TIMEOUT_MS` 12s, `BOOKING_GRPC_TIMEOUT_MS` 8s), and a retry
with the same idempotency key resumes the booking rather than holding a second
set of seats — `BookingFlowService.submit`, tested in
`apps/booking/src/modules/flow/services/booking-flow.service.spec.ts`.
Measured in `load/results/README.md`.

**Still open:** past roughly 400-way contention the deadline is reached again.
The answer there is admission control, not a longer wait.

### 2. A terminal booking that answers 201

A resumed draft in `failed`, `expired` or `abandoned` is returned with its real
`state` in the body rather than thrown — the same way `continueToPayment`
hands back a terminal draft. The body is honest; the status code is not.

**Why it is dangerous:** a client that reads only the HTTP code shows a
traveller a confirmed booking that holds nothing. Our own load report fell for
exactly this and claimed 387 wins against twenty real holds.

**What holds the line:** nothing in the code — this is a convention, and it is
documented in `load/results/README.md` and in the contract tests. A client
must judge by `state`.

### 3. An expired hold that nobody releases

Hold expiry is owned by the database, which is why seats come back whether a
service is running or not. But the row that _blocks_ a seat is only freed when
inventory's worker writes `released_at`. With inventory stopped, expired holds
keep their seats.

**Why it is dangerous:** it looks like a sold-out trip, not an outage. Forty
such rows sat for fourteen hours during this work, through a Docker restart,
and the only symptom was a trip that refused new holds.

**What holds the line:** the worker sweeps them within a minute of boot, and
`apps/inventory/README.md`'s runbook gives the one query that tells the
difference between sold out and not swept.

### 4. A rate limit that is really a lockout

Sign-in answers 429 from two unrelated mechanisms: the gateway's Redis rate
limit, and identity's own database-backed lockout — and the lockout trips one
attempt _earlier_. Our first cross-instance rate-limit test passed for exactly
the wrong reason because of it.

**Why it is dangerous:** two mechanisms sharing a status code means a test, a
dashboard or an on-call engineer can attribute a refusal to the wrong one, and
"the rate limit works" can be believed on no evidence.

**What holds the line:**
`test/e2e/rate-limit-across-instances.e2e-spec.ts` probes `/stations`, whose
only source of a 429 is the limiter, and says in the file why not sign-in.

### 5. A seed that is only valid today

Trips are generated relative to the current date so they always fall inside
the 30-day window (BR-16). The flip side is that every date in the system is
computed, and two clocks disagree: the services work in Cairo time while a
script on the host computes UTC. One day's drift puts a search on a date with
no trips, which looks like an empty network rather than a date bug.

**Why it is dangerous:** it fails as "no results", the least alarming failure
there is. The k6 setup hit it and masked it by trying three date offsets.

**What holds the line:** `cairoToday` is the single source of the civil date in
the services, the seeds report the dates they used, and `apps/catalog/README.md`
records the two nights Cairo time goes wrong.

## The five decisions of §2.2

### 1. Orchestration or choreography, per flow

**Booking is orchestrated** — given. One service holds the state and drives
each step: quote, hold, terms, charge, confirm. That is the right shape because
the flow must be _abandonable_: something has to know that seats are held and
no payment arrived, and compensate. That knowledge is a row (`booking_draft`)
and a sweeper, and both need an owner.

**The trip-cancellation fan-out is choreographed, with an orchestrated
completion check.** The cancellation is events: catalog publishes
`catalog.trip.cancelled`, and inventory closes the trip, booking voids each
ticket, notification tells each traveller and payment refunds — each on its own
queue, none waiting on another.

Why choreography here and orchestration there:

- **The work is fan-out, not a sequence.** Four hundred tickets have no order.
  An orchestrator would serialise what is naturally parallel and become both
  the bottleneck and the single point of failure for an operator action that
  must not stop halfway.
- **Nothing needs rolling back.** A cancellation is not abandonable — it is
  already decided. There is no compensation to coordinate, which is the main
  reason to orchestrate at all.
- **The participants are already the owners.** Only inventory can free a seat
  and only payment can refund. An orchestrator would add a hop and own nothing.

But "did it finish?" is not a choreographable question: no participant can see
the whole. So booking keeps a **progress aggregate** and D10's rule —
`finished = discovery_complete && voided_tickets === total_tickets &&
pending_count === 0`, with notifications reported beside it and never gating
it. That is the orchestrated part: a reader of record, not a driver.

### 2. What crosses the wire

|                    | Sync (gRPC)                                                          | Async (events)                                                                                                                                                      |
| ------------------ | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Payload            | the `.proto` message                                                 | `EventEnvelope` — `id`, `type`, `version`, `occurredAt`, `correlationId`, `producer`, `payload`                                                                     |
| Shape owned by     | `libs/contracts/src/proto/*.proto`                                   | `libs/contracts/src/events/*`                                                                                                                                       |
| Validated by       | the **callee**, at its own edge — DTOs and guards, never the caller  | the **consumer**, in a parser per event type (`parseHoldLifecycleEvent`, `parsePaymentSucceededEvent`) that refuses an unknown shape rather than reading it loosely |
| Validated first by | the gateway, so a malformed request never becomes a gRPC call at all | —                                                                                                                                                                   |

**When a field is added next sprint.** Both directions are additive by
construction, with different escape hatches:

- **gRPC:** a new optional field with a new tag number. Old servers ignore it;
  old clients never see it. Reusing or renumbering a tag is the breaking
  change, and nothing in the repo does it.
- **Events:** the envelope carries `version`, and each subscription declares
  the version it understands. An unsupported version is **dead-lettered, not
  guessed** — visible in `npm run ops:dlq -- list` and replayable once the
  consumer ships. A breaking change takes a **new routing key** rather than a
  new shape on the old one, so old and new consumers run side by side. That
  rule is at the top of `event-types.ts`.

A payload is always an allowlist, never a spread of an entity — inventory's
hold builder says so in a comment, because a spread is how a National ID
reaches a queue.

### 3. What each service copies, and how stale it may be

| Service      | Copies                                             | From                               | How stale                                                                                                                                                               |
| ------------ | -------------------------------------------------- | ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| catalog      | a seat availability **count** per trip             | inventory                          | until the next `inventory.seat.availability-changed`, bounded by the cache TTL. Deliberately approximate: it decorates a search result and is never the basis of a hold |
| catalog      | trip closure and delay minutes                     | inventory, its own operator writes | event-driven; a stale "available" is corrected at the hold                                                                                                              |
| inventory    | trip identity, stop positions and times            | catalog                            | until the next `catalog.trip.published` / `.withdrawn` / `.delayed`. A trip inventory has not heard of has no seats, which fails closed                                 |
| booking      | the quoted fare, the train, the stop times         | catalog                            | not stale — **frozen on purpose** at `lockPrice` (BR-30). A later fare change does not move a locked price                                                              |
| booking      | hold state and seat numbers                        | inventory                          | event-driven, and re-read before anything irreversible; `settled_seats` supersedes the original snapshot after a reallocation                                           |
| booking      | passenger names, last four digits of a National ID | identity                           | copied **once**, at ticket issuance, into the ticket snapshot. Deliberate: a ticket must print the same way next year                                                   |
| gateway      | the revoked-session set                            | identity                           | until the next `identity.session.revoked`; the token's own TTL bounds the damage                                                                                        |
| notification | the recipient's address and language               | identity                           | **never stored** — read synchronously per handled event (`ResolveNotificationRecipient`, 1s), because sending to a stale address cannot be taken back                   |

The rule the table shows: a copy may be stale when the worst case is a wrong
_decoration_, and must be read live, snapshotted on purpose, or fail closed
when the worst case is a wrong _decision_.

### 4. What happens when each service is down

Measured, not reasoned — these are the kill drill's numbers
([docs/resilience-drill.md](resilience-drill.md)).

| Down             | Still works                                              | Degrades                                                          | Fails                            | What the traveller sees                                                                                                            |
| ---------------- | -------------------------------------------------------- | ----------------------------------------------------------------- | -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| **gateway**      | nothing                                                  | —                                                                 | everything                       | connection refused. There is no second door                                                                                        |
| **identity**     | search (164ms)                                           | verification e-mails arrive late, not never                       | sign-in, sign-up, the first hold | `GATEWAY_TIMEOUT` 504 on sign-in after 2588ms; `DEPENDENCY_UNAVAILABLE` 503 on a hold                                              |
| **catalog**      | sign-in (475ms)                                          | —                                                                 | search, and any new booking      | `GATEWAY_TIMEOUT` 504 after 3119ms. The quote lives here, so checkout cannot start                                                 |
| **inventory**    | search (140ms), sign-in (408ms)                          | expired holds keep their seats until the worker returns           | holding seats                    | `DEPENDENCY_UNAVAILABLE`. Existing holds still expire in the database                                                              |
| **booking**      | search (105ms), sign-in (426ms)                          | —                                                                 | checkout, tickets, cancellation  | `DEPENDENCY_UNAVAILABLE`. Holds release on their own; the sweeper finishes or compensates on restart                               |
| **payment**      | search (116ms), sign-in (394ms), **holding seats**       | —                                                                 | confirming a booking             | the hold succeeds, the charge fails with a retryable code, and the sweeper releases the hold rather than holding seats for nothing |
| **notification** | **everything** — search 104ms, sign-in 400ms, booking ok | mail and push are queued                                          | nothing                          | nothing at the time. Each message waits on a durable queue and is delivered exactly once when it returns                           |
| **Redis**        | everything                                               | search ~1.5× slower; rate-limit budgets halve and go per-instance | nothing                          | slower search. §2.3 rule 7, measured in [load/results](../load/results/README.md)                                                  |
| **RabbitMQ**     | everything synchronous                                   | events wait in the outbox                                         | nothing                          | nothing immediately; e-mails and fan-outs are late. `published_at` is only written after the broker confirms, so nothing is lost   |

The pattern: **no single service dying loses anything a traveller has already
paid for**, and the two whose death hurts most — gateway and catalog — are the
two that hold no irreversible state.

### 5. Where each cross-service invariant lives

One service enforces each, on data chosen so that it _can_.

| Invariant                                                                                               | Owner                                                  | With which data                                                                                            | Why not elsewhere                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No seat taken twice on overlapping segments (D1, BR-23)                                                 | **inventory**                                          | `seat_occupation.segment` as `int4range` + `excl_seat_occupation_overlap`                                  | Only inventory sees every hold for a seat. In booking it would be a read-then-write race; here Postgres refuses the second write                                                                                              |
| The same person not on two seats over overlapping segments of one trip, across all accounts (D6, BR-27) | **inventory**                                          | a trip-scoped HMAC of the passenger (`passenger_token`) minted by identity, excluded on beside the segment | The invariant is about seats, and only inventory has them all. It needs passenger identity but not the National ID, so identity hands it a token. Identity cannot enforce it (no seats); booking cannot (it sees one account) |
| A hold belongs to the booking that made it                                                              | **inventory**                                          | `seat_hold_owner_guard`, plus a service key on the private hold surface                                    | A caller-side check is not a guarantee                                                                                                                                                                                        |
| One booking, one price (D8, BR-31)                                                                      | **booking**                                            | one pure `priceBooking` that checkout, the response and refunds all call                                   | Two implementations are two answers                                                                                                                                                                                           |
| No charge without a ticket, no ticket without a charge                                                  | **booking** decides, **payment** is the ledger         | the saga's `booking_draft` row, plus payment's reconciliation sweep against Stripe                         | Needs both sides: booking owns the decision, payment owns the money, and reconciliation is where they are compared                                                                                                            |
| A refund happens once (BR-45, BR-48)                                                                    | **payment**                                            | a per-cancellation idempotency key, unique-indexed                                                         | A retry anywhere upstream must not become a second refund                                                                                                                                                                     |
| One notification per event (AC-5)                                                                       | **notification**                                       | `processed_event`, claimed per envelope id                                                                 | At-least-once delivery means the consumer, not the producer, must dedupe                                                                                                                                                      |
| A profile is complete before the first hold (D4, BR-10)                                                 | **identity** decides, the **gateway** declares it once | the `bookable` claim + `@RequireAccess('bookable')`                                                        | Re-checking in every handler is how one handler forgets                                                                                                                                                                       |
