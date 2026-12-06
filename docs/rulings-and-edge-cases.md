# Rulings, and the edge cases that worry us

Requirements §9 asks for a table leading from each ruling, D1 to D14, to the
code that enforces it and the test that proves it. §6 asks for the five edge
cases we consider most dangerous.

`test/unit/rulings-table.spec.ts` fails when a row points at a file or a test
that does not exist, so this table cannot rot into a list of good intentions.

## The rulings

Six of the fourteen are cited in the code itself, which is how they were
found: a ruling worth following is worth naming at the line that follows it.

| Ruling | What it decides                                                                                                                                        | Enforced by                                                                                                                                                      | Proven by                                                                 |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| D2     | The server allocates seats. A client may not name a seat or a coach (BR-25).                                                                           | `apps/gateway/src/modules/booking/dto/create-booking.dto.ts` — `NoSeatSelectionPipe` refuses any seat-shaped key, recursively                                    | `apps/gateway/src/modules/booking/booking-validation.spec.ts`             |
| D5     | One booking carries one to four passengers (BR-28).                                                                                                    | `apps/booking/src/modules/flow/booking-flow.validator.ts` — `validateSubmit`, and the gateway's guard refuses it earlier                                         | `apps/booking/src/modules/flow/booking-flow.validator.spec.ts`            |
| D7     | A return leg may not depart before the outbound arrives (BR-20), re-checked on the server.                                                             | `apps/booking/src/modules/flow/services/booking-flow.service.ts` — `lockPrice` fails the draft before any hold                                                   | `apps/booking/src/modules/flow/services/booking-flow.service.spec.ts`     |
| D10    | A trip cancellation is finished only when discovery is complete, every ticket is voided and no refund is pending (BR-54). Notifications never gate it. | `apps/booking/src/modules/flow/services/trip-disruption.service.ts`, and the rule is written out in `docs/trip-disruption-fanout.md`                             | `test/integration/trip-disruption-fanout.int-spec.ts`                     |
| D11    | A ticket's QR is signed, and the private half of the key never leaves booking (BR-38).                                                                 | `apps/booking/src/modules/tickets/services/ticket-signer.service.ts` — the only holder of the key; `apps/booking/src/config/ticket-signing-settings.ts` loads it | `apps/booking/src/modules/tickets/services/ticket-signer.service.spec.ts` |
| D14    | Every answer carries one envelope, in the caller's language (BR-56, BR-57, §2.4).                                                                      | `libs/common/src/envelope/` — the envelope, the exception filter and the message catalogue                                                                       | `libs/common/src/envelope/envelope.spec.ts`                               |

### The eight that are not here

D1, D3, D4, D6, D8, D9, D12 and D13 are **not cited anywhere in this
repository**, and the requirements document that defines them is not in it
either. Rather than guess at what they say, they are listed as missing: an
invented ruling in this table would be worse than an absent one, because the
table is meant to be the thing a reviewer trusts.

To finish this section, each needs its text; the enforcement and the test are
then a search away, because the platform's invariants are already in code and
already tested — what is missing is the mapping, not the enforcement.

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

## The §2.2 questions

Requirements §2.2 asks five questions whose written answers belong in this
repository. The questions are in the requirements document, which is not in the
repository, so they are not answered here yet — for the same reason the eight
rulings above are not invented.
