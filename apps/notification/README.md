# Notification service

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
