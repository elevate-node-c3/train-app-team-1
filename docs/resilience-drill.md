# The kill drill

Each of the seven services killed on purpose with no graceful shutdown, while a
traveller is mid-journey. What the client receives, what still works, and what
happens when the service comes back.

Run it with `npx vitest run --config vitest.config.e2e.ts test/e2e/resilience-drill.e2e-spec.ts`
against the Compose stack. The expected column below is a table inside that
spec, so a difference between this document and the stack fails the build. That
is what makes this a record rather than a story.

Observed on 2026-12-05, against freshly built images on a clean database
(`docker compose down -v`, migrations, `docker compose run --rm seeder`).

## What a traveller can still do

`kill` is `docker compose kill`: no SIGTERM, no drain, the process simply stops.

| Killed | Moment | Search | Sign-in | First booking |
| --- | --- | --- | --- | --- |
| identity | after sign-in, while browsing | **ok**, 164ms | `GATEWAY_TIMEOUT` 504, 2588ms | `DEPENDENCY_UNAVAILABLE` 503 |
| catalog | while searching for a trip | `GATEWAY_TIMEOUT` 504, 3119ms | **ok**, 475ms | fails: the quote comes from catalog |
| inventory | between choosing a trip and holding seats | **ok**, 140ms | **ok**, 408ms | fails: the hold lives in inventory |
| booking | at the moment seats are submitted | **ok**, 105ms | **ok**, 426ms | fails: booking owns the saga |
| payment | while holding seats, before the charge | **ok**, 116ms | **ok**, 394ms | **ok**: payment is reached at the charge, later |
| notification | while a verification email is in flight | **ok**, 104ms | **ok**, 400ms | **ok**: nothing waits on it |
| gateway | any moment | connection refused | connection refused | connection refused |

Every failure is a mapped code with an HTTP status inside the client's budget.
Nothing hung, nothing returned a bare 500, and no hold was lost.

### The deadlines are real

The two latencies that matter land on their documented budgets from
[grpc-deadlines.md](grpc-deadlines.md), within noise:

- sign-in with identity gone: **2588ms** against `ACCOUNTS_CALL_TIMEOUT_MS` 2500
- search with catalog gone: **3119ms** against `CATALOG_SEARCH_TIMEOUT_MS` 3000

An earlier run measured 2514ms and 3010ms, so these track the budget rather
than the weather.

## When the service comes back

Every service was restarted with `docker compose start` and reported ready
through the gateway's aggregate `/health/ready` without intervention. A
traveller was then served again: a fresh account, a search, and a held booking.

**The first request after a dependency returns can still be refused.** It comes
back as `DEPENDENCY_UNAVAILABLE` while booking's gRPC channel to the restarted
service reconnects, and succeeds by itself within seconds. The drill asserts
bounded self-recovery rather than a perfect first attempt, because that is what
the stack does.

## Two findings worth acting on

### A killed service costs a request its whole budget

With identity gone, sign-in waited the full 2.5s and returned
`GATEWAY_TIMEOUT` (504). The truthful answer is `SERVICE_UNAVAILABLE` (503),
which is the code that carries `retryAfter`.

The reason is environmental rather than a defect: a killed container's address
stops answering but nothing sends a TCP reset, so the connection attempt has
nothing to fail against and only the deadline ends it. A crashed process on a
live host would be refused immediately and gRPC would return `UNAVAILABLE`,
which the clients already map to 503 — `exceptionFor` handles it.

It is not a correctness bug: no hang, a mapped code, inside the budget. But
during an outage every request holds gateway resources for its full budget
(2.5s identity, 3s catalog, 6s checkout), which is where a cascade would start
under load. Capping the connect attempt below the call deadline, or failing
fast when readiness already reports a service down, would fix both the wrong
code and the held resources. Neither is in TA-116's criteria.

### AC-12 is not satisfiable as written

The criterion says that with identity stopped, a signed-in traveller keeps
searching **and booking**. Searching does work, in 164ms, because the gateway
verifies the token itself. A first booking does not.

A hold needs each passenger's name and National ID, and identity owns those.
Booking already caches them: `resolveAndHold` only calls identity when the
draft has no `passengerSnapshot`, so a resolved draft no longer depends on it.
But `POST /bookings` resolves and holds in one request, so a traveller's first
booking always needs that one call.

Making the criterion literally true means duplicating National IDs into
booking, which the design deliberately avoids — identity owns them and stores
them encrypted. That is a product decision, not something to fix by copying
personal data across a service boundary, so the drill records the deviation and
asserts what the stack actually guarantees: a mapped, recoverable refusal
inside the budget, with the hold untouched and full recovery on restart.

**This needs a decision from the ticket's owner**: amend the criterion, or
accept passenger data living in booking.

## Money and tickets agree (AC-11)

Driven with Stripe in test mode. Stripe cannot reach localhost, so the
`payment_intent.succeeded` event is signed locally with `STRIPE_WEBHOOK_SECRET`
and posted from inside the payment container, which publishes no host port. The
charge and the refund themselves are real Stripe test-mode objects.

A full journey: card saved (visa 4242 via `pm_card_visa`), seats held, terms
accepted, a PaymentIntent of 21400 piastres confirmed, the signed webhook
delivered. The saga then settled by itself:

```text
booking_draft.flow_state   confirmed
ticket                     1 active
payment_charge.status      succeeded
```

Reconciliation over that window found nothing wrong:

```text
stripeIntentsScanned 1   findingsCount 0   repairsCount 0   status completed
```

And the saga sweeper found nothing stuck: `resumedCount 0, compensatedCount 0,
parkedCount 0`, with no parked sagas listed.

## A refund requested while the breaker is open (AC-8)

Payment was restarted with an unusable Stripe key, five calls were made to open
the breaker, and the traveller cancelled a ticket **inside the 30-second open
window**.

```text
cancellation            200 CANCELLED, refund 20000 piastres, in 230ms
refund row              pending          (queued, not lost)
```

The traveller was answered in 230ms because the breaker failed fast rather than
waiting on Stripe. The real key was then restored:

```text
refund row              refunded
refunds in Stripe       1   re_3UjRSTBJYLBdbs3A1cnaGxhw  succeeded  20000 egp
```

Exactly one refund, for the right amount, with no second attempt against
Stripe. Nothing was lost while the breaker was open and nothing was duplicated
when it closed.

### An auth failure is not a transient one

A first attempt at this drill used the invalid key for the refund itself, and
the refund was marked `failed` with `retryable = false` and
`failure_code = stripe_http_401`. That is the right call: retrying a rejected
API key forever would never succeed, so it is parked for an operator instead of
queued. The queue-and-retry behaviour above belongs to a *transient* refusal,
which is what an open breaker is. Worth knowing before reading a failed refund
as a lost one.

## What this drill does not cover

- **A consumer killed mid-message with no grace.** AC-10 is driven as a real
  SIGTERM drain in `test/e2e/graceful-shutdown.e2e-spec.ts`: six verification
  events in flight, `docker compose stop` underneath them, the consumer gone,
  then exactly six emails after the restart, no duplicates, none lost, and the
  queue drained to zero. A `kill -9` in the middle of a handler, which should
  return the message to the queue rather than finish it, is covered only by the
  hook-ordering unit tests in `libs/messaging/src/messaging-lifecycle.spec.ts`.
- **The breaker against a real Stripe outage**, as opposed to an unusable key.
  Its state machine is covered in `stripe.service.spec.ts`: it opens after five
  failures, fails fast with `DEPENDENCY_UNAVAILABLE` and `retryAfter` 30, probes
  half-open after the reset window, closes on success and re-opens on a failed
  probe.
- **Automation of the two drills above.** The kill drill and the SIGTERM drain
  run as e2e specs. The charge, reconciliation and refund walk-through was run
  by hand, because it needs Stripe keys, a locally signed webhook and a service
  restarted with a broken key. The commands and the observed output are here so
  it can be repeated; it is not part of `npm run test:e2e`.
