# Retries, idempotency, and the Stripe breaker

What is retried, what is attempted exactly once, and what a client sees when
Stripe is down. The companion to [grpc-deadlines.md](grpc-deadlines.md), which
covers the budgets every retry must fit inside.

## The rule

**A call is retried only if repeating it cannot cause a second effect.** That
means reads, and writes that carry an idempotency key the far side honours.
Everything else is attempted once and its failure is reported, because a retry
that charges a traveller twice is worse than a retry that never happens.

## Retried, and why it is safe

| What | How it retries | What makes a repeat safe |
| --- | --- | --- |
| Outbox relay publishing an event | Exponential from 250ms, capped at 5s, jittered downward by up to half (`relayBackoffMs`) | The row is claimed `FOR UPDATE SKIP LOCKED` and only marked published after the broker confirms. A redelivery is de-duplicated by the consumer's `processed_event` claim on the event ID. |
| Event delivery to a consumer | Fixed tiers 1s, 3s, 9s, then the dead-letter queue | Every consumer claims an event by ID before handling it, so a redelivered message is skipped rather than handled twice. |
| Stripe PaymentIntent creation | Replayed with the booking-derived key by `PaymentIntentService` | Stripe's own `idempotencyKey`. The same key returns the original intent instead of creating a second one. |
| Refund execution | `refund-execution.worker` picks the refund back up | A refund row with a stable `idempotencyKey`, so a repeat returns the first refund. |
| Charge recovery after a crash | `payment-recovery.worker` re-reads intents | It reconciles against Stripe's state rather than re-charging. |
| Booking saga steps | `booking-flow.worker` resumes the saga | Each step is idempotent on the booking's flow state, and the sweeper parks what it cannot resume. |

### Why the relay jitters and the consumer does not

The relay computes its own `next_attempt_at`, so jitter is free and it is where
jitter matters: many relay instances whose rows failed on the same broker
outage would otherwise all come back on the same tick and fail together again.
Jitter there is subtracted, never added, so a jittered delay can never exceed
the ceiling the delivery budget in `retry-budget.ts` is sized against.

Consumer retries are RabbitMQ TTL queues, one per delay tier, selected by
`retryQueueName(queue, delay)`. Per-message jitter would need a queue per
jittered value, so the tiers stay fixed. The decorrelation jitter buys is not
needed there: the broker already hands each message to one consumer at its own
pace, rather than many instances waking together.

## Attempted exactly once

These are never retried automatically. A failure is reported to the caller,
which decides.

| What | Why a second attempt is not safe |
| --- | --- |
| `startCharge` confirming a payment | Confirming twice could take the money twice. An ambiguous timeout is resolved by the idempotency key or the webhook, never by calling again. |
| `settleHold` turning a hold into a sale | Seats would be sold twice. The saga reads the settlement outcome back instead. |
| A gRPC call between services | No client retries on its own. The deadline fails the call, the error is mapped, and the caller decides. This is deliberate: a blind retry inside a synchronous chain would multiply load on a service that is already slow. |
| Inbound Stripe webhooks | Not retried by us at all. Stripe redelivers, and the `stripe_event` inbox makes the redelivery a no-op. |

## Stripe is slow rather than down

The dangerous case: the charge call times out and we do not know whether the
charge happened. It is never retried blindly. It is resolved by

1. the idempotency key, which returns the original intent rather than making a
   second one, or
2. the webhook, which tells us the real outcome, or
3. reconciliation, which compares Stripe against the local ledger and refuses
   to auto-void tickets that exist without a charge.

## The circuit breaker

Wraps every outbound Stripe call in `apps/payment/src/modules/cards/services/stripe.service.ts`.

| Setting | Value |
| --- | --- |
| Per-call timeout | 2000ms |
| Failures before opening | 5 (timeouts count) |
| Time open before a probe | 30000ms |
| Probe | One call in `HALF_OPEN`; success closes, failure re-opens |

**What the client receives while it is open**

- Error code `DEPENDENCY_UNAVAILABLE`, **HTTP 503**, gRPC `UNAVAILABLE`.
- A `retryAfter` of 30 seconds, which is the breaker's own reset window, so the
  client is told when trying again is worth it.
- The call fails immediately, without touching Stripe.

**What stays true while it is open**

- **The hold is not released** (BR-34). The traveller keeps their seats and can
  retry payment until the hold expires on its own. Failing a payment must not
  cost someone their seats.
- **A refund is queued, never lost.** It is written as a refund row and the
  refund worker executes it when Stripe is reachable, so exactly one refund
  exists once Stripe recovers.
- **Inbound webhooks are unaffected.** The breaker guards calls we make, not
  calls Stripe makes to us, so the outcome of an in-flight payment still
  arrives and is recorded.

## Known limits

- The consumer's retry tiers are not jittered, for the topology reason above.
- The breaker is per process. Several payment instances each keep their own
  state, so the first failures after an outage are paid by each instance once.
  A shared breaker would need Redis and is not worth the dependency until there
  is more than one payment instance.
