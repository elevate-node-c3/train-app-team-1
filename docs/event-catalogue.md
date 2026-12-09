# Event catalogue

Every domain event the platform publishes, who publishes it, and who consumes
it. `npm run check:catalogue:events` compares this table with the source on
both sides and fails the build when they disagree, so a stale row cannot
survive a merge. `test/e2e/event-catalogue-bindings.e2e-spec.ts` then compares
it with the **running broker**, because a subscription that exists in the
source but never reaches RabbitMQ binds nothing, and an event with no binding
is dropped by the exchange without an error anywhere.

Routing keys are `producer.aggregate.action` without a version. A breaking
change gets a new key rather than a new shape on the old one, so old and new
consumers can run side by side.

**A consumer of `-` means the event is published and nobody listens.** That is
deliberate for the audit and KPI events — `booking.abandoned`,
`booking.saga.swept`, the two reconciliation events — which exist to be read
from the outbox and from Jaeger rather than to drive another service.

**A producer of `-` means the routing key is declared in `@app/contracts` and
nothing is wired to it yet.** It is listed so that nobody mistakes a declared
event for a working one.

Each consumer owns its own queue, so no two services compete for one copy of a
message; the queue names live beside the subscriptions in each service's
module. Delivery is at-least-once and every consumer claims the envelope id in
its own `processed_event` table, so a duplicate delivery does the work once.

| Event                                         | Producer     | Consumers                                 |
| --------------------------------------------- | ------------ | ----------------------------------------- |
| `booking.abandoned`                           | booking      | -                                         |
| `booking.awaiting-payment`                    | booking      | -                                         |
| `booking.confirmed`                           | booking      | notification                              |
| `booking.expired-before-payment`              | booking      | -                                         |
| `booking.refunded`                            | booking      | notification                              |
| `booking.saga.swept`                          | booking      | -                                         |
| `booking.seats-changed`                       | booking      | notification                              |
| `booking.trip-affected-by-delay`              | booking      | notification                              |
| `booking.trip-cancellation.booking-voided`    | booking      | notification, payment                     |
| `booking.trip-cancellation.finished`          | booking      | catalog                                   |
| `booking.trip-delay.counted`                  | booking      | catalog                                   |
| `catalog.fare.changed`                        | catalog      | catalog                                   |
| `catalog.station.changed`                     | catalog      | catalog                                   |
| `catalog.timetable.published`                 | catalog      | catalog                                   |
| `catalog.trip.cancelled`                      | catalog      | booking, catalog, inventory, notification |
| `catalog.trip.delayed`                        | catalog      | booking, catalog, inventory, notification |
| `catalog.trip.published`                      | catalog      | inventory                                 |
| `catalog.trip.withdrawn`                      | catalog      | inventory                                 |
| `identity.account.registered`                 | identity     | notification                              |
| `identity.email.verified`                     | identity     | -                                         |
| `identity.password.reset`                     | identity     | -                                         |
| `identity.profile.completed`                  | identity     | notification                              |
| `identity.session.revoked`                    | identity     | gateway                                   |
| `identity.verification-code.issued`           | identity     | notification                              |
| `inventory.hold.expired`                      | inventory    | booking, catalog                          |
| `inventory.hold.extended`                     | inventory    | booking, catalog                          |
| `inventory.hold.held`                         | inventory    | booking, catalog                          |
| `inventory.hold.released`                     | inventory    | booking, catalog                          |
| `inventory.seat.availability-changed`         | inventory    | catalog                                   |
| `inventory.trip.publication-refused`          | inventory    | -                                         |
| `inventory.trip.seats-closed`                 | inventory    | booking, catalog                          |
| `inventory.trip.seats-created`                | inventory    | -                                         |
| `notification.trip-cancellation.notified`     | notification | booking                                   |
| `payment.charge.succeeded`                    | payment      | booking                                   |
| `payment.reconciliation.discrepancy-found`    | payment      | -                                         |
| `payment.reconciliation.discrepancy-repaired` | payment      | -                                         |
| `payment.refund.completed`                    | payment      | booking, notification                     |
| `payment.refund.failed`                       | payment      | booking                                   |
| `platform.dead-letter.replayed`               | platform     | -                                         |
| `ticket.cancelled`                            | booking      | inventory, notification, payment          |
| `payment.charge.failed`                       | -            | -                                         |

## Why some events have no consumer

| Event                                         | Why it is published at all                                                                                         |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `booking.abandoned`                           | The drop-off KPI and reconciliation read it from the outbox.                                                       |
| `booking.awaiting-payment`                    | Marks the saga's position; the sweeper reads the row, not the message.                                             |
| `booking.expired-before-payment`              | Records that a hold ran out before a charge, for the same two readers.                                             |
| `booking.saga.swept`                          | The sweeper's own audit trail.                                                                                     |
| `identity.email.verified`                     | An account-lifecycle record; the token pair is returned synchronously.                                             |
| `identity.password.reset`                     | Same: a security audit record, with nothing to fan out.                                                            |
| `inventory.trip.publication-refused`          | Tells an operator why a trip did not open, through the audit trail.                                                |
| `inventory.trip.seats-created`                | The counterpart of `trip.published`, recorded for the audit trail.                                                 |
| `payment.reconciliation.discrepancy-found`    | Read by an operator's report, not by a service.                                                                    |
| `payment.reconciliation.discrepancy-repaired` | The repair's audit record.                                                                                         |
| `platform.dead-letter.replayed`               | Records who replayed what, for the runbooks.                                                                       |
| `payment.charge.failed`                       | Declared in the contracts and not wired. A failed charge is answered synchronously today, so nothing publishes it. |
