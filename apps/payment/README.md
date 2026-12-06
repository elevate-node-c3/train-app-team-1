# Payment

Charges, refunds and payment state. The only service that talks to Stripe, and
the only one that may hold a Stripe identifier.

## Owner

[@hondAAA99](https://github.com/hondAAA99) — see [docs/ownership.md](../../docs/ownership.md).

## What it owns

- **The charge.** A Stripe PaymentIntent per booking, started on booking's
  behalf and confirmed by webhook, never by polling.
- **The refund.** Full and partial (`amountPiastres`), with its own
  idempotency key per cancellation so a retry cannot refund twice.
- **Saved cards.** SetupIntents and the card list. The card itself is never
  seen: Stripe holds it and payment holds a token.
- **The webhook door.** Every delivery is signature-verified with the real
  Stripe SDK before anything is acknowledged, and recorded in a durable inbox
  so a repeat delivery does the work once (BR-33).
- **Reconciliation.** Scheduled and on-demand sweeps that compare the local
  ledger with Stripe and report, or repair, a discrepancy.
- **The circuit breaker.** When Stripe is unreachable the breaker opens and
  sheds load rather than letting every checkout wait out its deadline.

No seat, no ticket and no booking state lives here — payment is told what to
charge and answers whether it worked.

## Contracts

**Serves** `PaymentService`: `StartCharge`, `CancelCharge`, `RefundCharge`,
`GetRefundStatus`, `ListFailedRefunds`, `RetryRefund`, `RunReconciliation`,
`GetReconciliationReport`, `CreateSetupIntent`, `ConfirmSetup`,
`ListSavedCards`, `DeleteSavedCard`.

**Calls** booking's `GetReconciliationSnapshot` and `ReconcilePaidBooking`
(`RECONCILE_BOOKING_DEADLINE_MS`, 15s) — the one place the dependency runs
backwards, because only booking can say what a whole booking should look like.

Also calls **Stripe** over HTTPS, behind the breaker.

## Events

| Published                                     | Carries                                                 |
| --------------------------------------------- | ------------------------------------------------------- |
| `payment.charge.succeeded`                    | the confirmed charge; booking's saga waits on this      |
| `payment.refund.completed`                    | a refund that settled                                   |
| `payment.refund.failed`                       | a refund Stripe rejected, for the operator's retry list |
| `payment.reconciliation.discrepancy-found`    | read by an operator's report, not by a service          |
| `payment.reconciliation.discrepancy-repaired` | the repair's audit record                               |

| Consumed                                   | Why                                                   |
| ------------------------------------------ | ----------------------------------------------------- |
| `ticket.cancelled`                         | starts the refund for one cancelled ticket            |
| `booking.trip-cancellation.booking-voided` | refunds every ticket on a trip the operator cancelled |

The full table is [docs/event-catalogue.md](../../docs/event-catalogue.md).

## Declared but not wired

`payment.charge.failed` exists in the contracts and nothing publishes or
consumes it: a failed charge is answered synchronously today. The catalogue
lists it with no producer so nobody mistakes a declared event for a working
one.

## Cache keys

None. Payment owns no Redis key. Money state is read from its own tables or
from Stripe, never from a cache that could be stale at the moment it matters.
The breaker's state is in-process, not shared.

## Environment

| Variable                                                          | Default         | Notes                                                                                                      |
| ----------------------------------------------------------------- | --------------- | ---------------------------------------------------------------------------------------------------------- |
| `STRIPE_SECRET_KEY`                                               | —               | **from the environment only**; never a literal, and the history is scanned for it (`npm run scan:secrets`) |
| `STRIPE_PUBLISHABLE_KEY`, `PUBLISHABLE_KEY`                       | —               | handed to the client                                                                                       |
| `STRIPE_WEBHOOK_SECRET`                                           | —               | the signing secret every delivery is checked against                                                       |
| `PAYMENT_RECOVERY_ENABLED`                                        | —               | the recovery worker                                                                                        |
| `RECONCILE_ENABLED`                                               | `true`          | the scheduled sweeps                                                                                       |
| `RECONCILE_RECENT_INTERVAL_MS`, `RECONCILE_RECENT_WINDOW_SECONDS` | —               | the frequent, narrow sweep                                                                                 |
| `RECONCILE_DAILY_INTERVAL_MS`, `RECONCILE_DAILY_WINDOW_SECONDS`   | —               | the daily, wide one                                                                                        |
| `RECONCILE_GRACE_SECONDS`                                         | —               | how recent is too recent to call a discrepancy                                                             |
| `BOOKING_GRPC_URL`                                                | `booking:50051` | for the two reverse calls                                                                                  |

## Tests

```bash
npx vitest run apps/payment                                  # this service
npm run test:int -- test/integration/payment-charge-webhook.int-spec.ts
npm run test:int -- test/integration/refund-lifecycle.int-spec.ts
npx vitest run test/payment/saved-cards-acceptance.spec.ts
```

The Stripe CLI must be logged in for a webhook to reach the stack at all. If
it is not, nothing confirms a payment and the stack says so rather than
hanging — see the root README.

## Runbook

### When it is down

A traveller can still search, sign in, and **hold seats**: payment is reached
at the charge, which comes later. The drill records search **ok** at 116ms,
sign-in **ok** at 394ms and a first booking **ok**, because the hold completes
before payment is needed.

What stops is confirming. A booking left at `awaiting_payment` is swept: the
saga sweeper releases the hold and compensates rather than leaving seats held
for a charge that will never come.

```bash
docker compose up -d payment
npm run ops:dlq -- list --service payment
```

If Stripe is the thing that is down rather than payment, the breaker opens and
checkout fails fast with a retryable code. That is the designed behaviour, not
an outage of ours.

### Replaying its dead letters

```bash
npm run ops:dlq -- list --service payment
npm run ops:dlq -- replay --service payment --id <uuid>
npm run ops:dlq -- replay-queue --service payment --queue <queueName>
```

A dead-lettered `ticket.cancelled` means a refund was never started. Replay is
safe: the refund carries a per-cancellation idempotency key, so a replay
cannot produce a second refund.

### Drill outcome

From [docs/resilience-drill.md](../../docs/resilience-drill.md): payment
killed while seats are held leaves search, sign-in and the first booking all
**ok** — it is the one service whose death a traveller does not notice until
the charge. The drill also closes the money criteria: a refund requested while
the breaker is open is queued and retried rather than lost, and an auth
failure from Stripe is not treated as transient.
