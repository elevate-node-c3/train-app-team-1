# gRPC deadlines

Every synchronous call in the platform, the deadline it waits, and why that
number. `npm run check:deadlines` fails the build when a gRPC call is added
without a deadline, when this table disagrees with the code, or when a deadline
does not fit inside its caller's.

**Inside** is the budget this call must finish within. `entry` means the call
starts at the edge and owns its own budget. Deadlines shrink down the chain, so
a call never waits longer than its caller has left.

Each row's **Budget** is the constant in the code, and the check compares the
two, so a number changed in one place and not the other breaks the build. The
grace constants next to them (`TIMEOUT_GRACE_MS`) are not deadlines: they give
the gRPC deadline a moment to fire before rxjs stops waiting for it.

| Caller | Callee | Methods | Budget | Deadline | Inside | Why that number |
| --- | --- | --- | --- | --- | --- | --- |
| gateway | catalog | searchOneWayTrips, searchReturnTrips, getTripStops, listStations, getStation, createStation, updateStation, deactivateStation, listRecentSearches | CATALOG_SEARCH_TIMEOUT_MS | 3000 | entry | A search is the most used read in the app and is cached; three seconds is already a bad search, so failing beats waiting. |
| gateway | booking | submitBooking, acceptTerms, continueToPayment, abandonBooking, getBooking | BOOKING_REQUEST_TIMEOUT_MS | 6000 | entry | Checkout holds seats and starts a charge, so it waits longer than a search, but a stopped booking service must return a retryable error rather than hang the traveller. |
| gateway | identity | signUp, signIn, signOut, refreshToken, verifyEmail, resendVerification, forgotPassword, resetPassword, completeProfile, getProfile, getProfileOptions, listPassengers, addPassenger, updatePassenger, deletePassenger | ACCOUNTS_CALL_TIMEOUT_MS | 2500 | entry | Account work is a single database write behind a token check; anything slower is a fault, and sign-in must fail with a clear code instead of hanging. |
| gateway | booking | listPaidTickets, listCancelledTickets, getTicketQr, getTicketPdf, createShareLink, getSharedTicket, verifyTicket, getVerificationKeys, previewTicketCancellation, confirmTicketCancellation | TICKETS_REQUEST_TIMEOUT_MS | 6000 | entry | A PDF and a QR are rendered and signed on the way out, and a cancellation confirm starts a refund, so these match checkout rather than a plain read. |
| gateway | payment | createSetupIntent, confirmSetup, listSavedCards, deleteSavedCard | SAVED_CARDS_REQUEST_TIMEOUT_MS | 6000 | entry | Each of these waits on Stripe behind the circuit breaker, so the budget matches checkout; the breaker, not this deadline, is what sheds load when Stripe is down. |
| gateway | notification | listNotifications, getUnreadCount, markNotificationRead, markAllNotificationsRead, registerPushToken, removePushToken | NOTIFICATIONS_TIMEOUT_MS | 4000 | entry | The inbox reads a cached count and a paged list; four seconds covers a cold cache without leaving the bell spinning. |
| gateway | catalog | publishTimetable, changeFare, listAuditEntries, cancelTrip, getTripCancellation, delayTrip | OPERATIONS_CALL_TIMEOUT_MS | 5000 | entry | An operator write fans out over a trip's seats and audit rows, so it is given more than a read, but it is still an interactive request. |
| gateway | payment, booking | runReconciliation, getReconciliationReport, runSagaSweep, getSagaSweepReport, listParkedSagas, unparkSaga | RECONCILE_SWEEP_CALL_TIMEOUT_MS | 30000 | entry | An operator deliberately asks for a whole sweep over Stripe and the local ledger. Nobody is mid-journey behind it, and cutting it short would leave the sweep half done. |
| gateway | payment | listFailedRefunds, retryRefund | REFUND_OPERATIONS_CALL_TIMEOUT_MS | 5000 | entry | A retry enqueues one refund rather than calling Stripe inline, so it needs an operator-sized budget, not a sweep-sized one. |
| gateway | every service | check | HEALTH_CALL_TIMEOUT_MS | 2500 | entry | A probe that hangs is a failed probe. Short enough that an unhealthy service is reported rather than waited for. |
| gateway | every service | listDeadLetters, replayDeadLetter, replayDeadLetterQueue | DLQ_CALL_TIMEOUT_MS | 10000 | entry | A queue replay walks a backlog and republishes it; an operator waits, and a cut-off replay would have to be reasoned about afterwards. |
| booking | inventory, identity | createHold, getHold, extendHold, releaseHold, resolveHoldPassengers | BOOKING_GRPC_TIMEOUT_MS | 2500 | BOOKING_REQUEST_TIMEOUT_MS | A hold is one row and a seat check. Fits twice inside checkout's budget, so booking still has time to answer the gateway after a slow hold. |
| booking | catalog, payment, inventory | quoteBooking, getTripOperationalState, startCharge, cancelCharge, refundCharge, getRefundStatus, settleHold, releaseHold | FLOW_GRPC_DEADLINE_MS | 1800 | BOOKING_REQUEST_TIMEOUT_MS | The confirmation saga makes several of these in sequence, so each must be short enough that the chain still fits in checkout's budget and the saga can compensate rather than be cut off mid-step. |
| catalog | booking | getTripCancellationProgress | BOOKING_PROGRESS_TIMEOUT_MS | 1500 | OPERATIONS_CALL_TIMEOUT_MS | Only enriches an operator's cancellation view. Catalog falls back to its own snapshot, so waiting longer buys nothing. |
| catalog | inventory | seatUsageForTrips | DEFAULT_INVENTORY_SEAT_USAGE_TIMEOUT_MS | 2000 | OPERATIONS_CALL_TIMEOUT_MS | A seat-usage count read while an operator changes a fare; it must leave catalog time to finish its own write. |
| notification | identity | resolveNotificationRecipient | DIRECTORY_TIMEOUT_MS | 1000 | EVENT_HANDLER_TIMEOUT_MS | Looked up while handling an event, not a request. It has to fit well inside the handler's own timeout so the message is retried rather than killed mid-handler. |
| payment | booking | getReconciliationSnapshot, reconcilePaidBooking | RECONCILE_BOOKING_DEADLINE_MS | 15000 | RECONCILE_SWEEP_CALL_TIMEOUT_MS | Reconciliation asks booking for a whole-booking snapshot on behalf of a job or an operator, so it is patient, but it must still return inside the sweep the operator is waiting on. |

## Retries

Only idempotent calls are retried. A deadline bounds the whole attempt
including its retries, so a retried call never outlives the budget above.
See the retry rules in [error-handling.md](error-handling.md).

## What the check does not cover

- Timeouts that are not synchronous call budgets: Redis operations, the event
  handler timeout, the Stripe HTTP timeout and the circuit breaker's reset.
  They are bounded in code but are not calls between services.
- Whether a deadline is *reasonable*. The check enforces that one exists, that
  this table agrees with it, and that it fits inside its caller. The number
  itself is a judgement, which is why every row has a reason.
