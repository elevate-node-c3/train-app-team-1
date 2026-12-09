# Notification service

The only service wired to a mail server, and the only one that may hold a
recipient's address.

## Owner

[@Vitroin](https://github.com/Vitroin) — see [docs/ownership.md](../../docs/ownership.md).

## What it owns

Everything outbound, and the inbox behind it:

- **E-mail** through SMTP (Mailpit locally), in the account's language.
- **The in-app inbox** and its unread count.
- **Push tokens** and the simulator that stands in for a real push service.
- **Trip reminders**, described below.
- **Idempotent delivery.** Every consumer claims the envelope id in its own
  `processed_event` table, so a duplicate delivery sends one e-mail. Transient
  failures go to per-attempt TTL retry queues (1s / 3s / 9s) and then the DLQ;
  durable notifications are allowed to keep retrying rather than be dropped.

It decides _nothing_ about the domain. A booking is confirmed because booking
says so; notification only tells someone.

## Contracts

**Serves** `NotificationService`: `ListNotifications`, `GetUnreadCount`,
`MarkNotificationRead`, `MarkAllNotificationsRead`, `RegisterPushToken`,
`RemovePushToken`.

**Calls** identity's private `ResolveNotificationRecipient`
(`DIRECTORY_TIMEOUT_MS`, 1s) with `NOTIFICATION_IDENTITY_SERVICE_KEY`. That
budget is deliberately small: the call happens while handling an event, so it
must fit well inside the handler's own timeout and let the message be retried
rather than killed mid-handler.

## Events

| Published                                 | Carries                                   |
| ----------------------------------------- | ----------------------------------------- |
| `notification.trip-cancellation.notified` | the fan-out acknowledged, back to booking |

| Consumed                                         | Sends                                                 |
| ------------------------------------------------ | ----------------------------------------------------- |
| `identity.verification-code.issued`              | the six-digit code; this is the sign-up e-mail        |
| `identity.account.registered`                    | nothing — deliberately, so the code is not sent twice |
| `identity.profile.completed`                     | the welcome once a traveller can book                 |
| `booking.confirmed`                              | the confirmation and its tickets                      |
| `booking.refunded`                               | the refund's confirmation                             |
| `booking.seats-changed`                          | the seats moved after confirmation                    |
| `booking.trip-affected-by-delay`                 | the delay notice and its push                         |
| `booking.trip-cancellation.booking-voided`       | the trip-cancelled notice                             |
| `payment.refund.completed`                       | the money is back                                     |
| `catalog.trip.cancelled`, `catalog.trip.delayed` | the operator's change                                 |
| `ticket.cancelled`                               | the traveller's own cancellation                      |

The full table is [docs/event-catalogue.md](../../docs/event-catalogue.md).

## Cache keys

| Key                                                | Holds                                                  |
| -------------------------------------------------- | ------------------------------------------------------ |
| `notification:unread:v1:<accountId>:g<generation>` | one account's unread count                             |
| `notification:unread-gen:v1:<accountId>`           | the generation, bumped to invalidate the count in O(1) |

The generation indirection means marking a notification read never has to find
and delete a count key — it bumps the generation and the old key ages out.

## Environment

| Variable                                                                                           | Notes                                                     |
| -------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| `SMTP_*`                                                                                           | the mail server; Mailpit in Compose                       |
| `NOTIFICATION_IDENTITY_SERVICE_KEY`                                                                | the private recipient lookup; **no development fallback** |
| `IDENTITY_GRPC_URL`                                                                                | `identity:50051`                                          |
| `PUSH_SIMULATOR_MODE`                                                                              | stands in for a real push service                         |
| `EVENT_HANDLER_TIMEOUT_MS`, `EVENT_PREFETCH`, `EVENT_RETRY_DELAYS_MS`, `EVENT_CLAIM_LEASE_SECONDS` | the consumer runtime                                      |
| `REMINDER_*`                                                                                       | the trip reminder windows described below                 |
| `OUTBOX_POLL_INTERVAL_MS`                                                                          | the relay for its one published event                     |

## Tests

```bash
npx vitest run apps/notification                             # this service
npm run test:int -- test/integration/notification-inbox.int-spec.ts
npm run test:e2e -- test/e2e/outbox-event-backbone.e2e-spec.ts
```

Mailpit's inbox is at <http://localhost:8025>; the e2e specs read it over its
HTTP API rather than asserting on logs.

## Runbook

### When it is down

Nothing a traveller does fails. The drill records search **ok** at 104ms,
sign-in **ok** at 400ms and a first booking **ok** — nothing waits on
notification, by design.

Nothing is lost either. Messages stay on its durable queues while it is down
and are handled when it returns, so an e-mail is late rather than missing.
That is the property AC-5 asks for: a traveller can book, cancel a ticket and
have a trip cancelled under them with notification switched off, and each is
notified exactly once when it comes back.

```bash
docker compose up -d notification
npm run ops:dlq -- list --service notification
```

### Replaying its dead letters

```bash
npm run ops:dlq -- list --service notification
npm run ops:dlq -- replay --service notification --id <uuid>
npm run ops:dlq -- replay-queue --service notification --queue <queueName>
```

A dead-lettered `identity.verification-code.issued` is the one to replay
first — somebody cannot finish signing up. Check the code's age before you
do: one older than `VERIFICATION_CODE_TTL_SECONDS` is recorded as skipped and
deliberately not e-mailed, so the traveller needs a resend instead.

Replay is safe. `processed_event` makes a second delivery a no-op, so a
replayed envelope does not send a second e-mail.

### Drill outcome

From [docs/resilience-drill.md](../../docs/resilience-drill.md): notification
killed while a verification e-mail is in flight leaves search, sign-in and
booking all **ok**, and the e-mail arrives after it returns. It is the only
service whose absence costs a traveller nothing at the time.

## Trip reminders

`booking.confirmed` schedules one persisted reminder per booking leg at each
eligible lead (24 elapsed hours and 2 elapsed hours). Each schedule owns its
active tickets, so a round trip has independent schedules and cancelling one
ticket does not remove another passenger from the reminder. The schedule key
and inbox/push deduplication keys are unique in PostgreSQL; the worker claims
due rows with a lease and `FOR UPDATE SKIP LOCKED`, so parallel instances do
not claim the same reminder.

The schedule uses the boarding instant from the booking event. Lead times are
subtracted as elapsed hours; display date and time are formatted from the
effective boarding instant in `Africa/Cairo`. Catalog delay events move only
unsent reminders at the affected boarding station. Ticket and trip
cancellation events deactivate tickets or legs before they can be claimed.
Cancellation tombstones are persisted even if a cancellation event arrives
before its corresponding ticket-issued event, so later duplicate issuance
cannot restore a cancelled reminder.
The account's current language is resolved when the reminder is dispatched.

Reminders already overdue when issued are not created. On recovery, a due
reminder is sent late only if boarding is still ahead; if both leads are
overdue, the 24-hour row is dropped in favor of the 2-hour row. Rows whose
boarding time has passed are marked `dropped` with a reason.

### Remaining delivery windows

Cancellation is event-driven. A cancellation is guaranteed to suppress a
reminder once notification has consumed the cancellation event and committed
the ticket/leg tombstone and update. Before that commit, the remaining window
is the event queue's delivery and processing delay, which has no fixed upper
bound during an outage. Dispatch reads the current schedule immediately before
rendering and sending, narrowing the race to a cancellation arriving after
that read but before channel submission.

The database lease prevents concurrent workers from sending the same schedule,
and unique inbox/push keys suppress duplicate durable entries. SMTP does not
provide a transaction or idempotency key that can be committed atomically with
PostgreSQL: a process crash after the mail server accepts a message but before
the schedule is marked sent can cause that email to be retried after the lease
expires. Strict exactly-once delivery across SMTP therefore depends on an
idempotent mail provider; the database guarantee is exactly one active claim
per schedule, not atomic exactly-once acceptance by an external mail server.
