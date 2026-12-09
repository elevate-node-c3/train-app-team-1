# Load results — 2026-12-06

The seat-contention table is from the raised deadlines; the search figures are
from the runs the day before, which the change does not touch.

Measured on one developer machine: Docker Desktop on Windows, one container per
service, one Postgres. Every service runs as a single instance, so these
numbers are a floor, not a capacity statement about a real deployment.

The raw k6 summaries are the `.json` files beside this one. Targets are in
[../targets.md](../targets.md).

## Seat contention — the guarantee holds and every loser is told why

**The invariant passed after every run.** 40 live occupations on the contended
trip, zero seats held or sold twice on overlapping segments, read from
`seat_occupation` rather than from the API:

```text
invariant: 40 live occupations (40 held, 0 sold) across 1 trip(s)
invariant: PASSED — no seat is held or sold twice on overlapping segments
```

After the deadlines were raised (`BOOKING_REQUEST_TIMEOUT_MS` 6s → 12s,
`BOOKING_GRPC_TIMEOUT_MS` 2.5s → 8s):

| VUs | p95     | `SEAT_TAKEN` | Passenger overlap | **5xx** | Undocumented | Checks |
| --- | ------- | ------------ | ----------------- | ------- | ------------ | ------ |
| 50  | 1.60 s  | 37           | 13                | **0**   | 0            | 100%   |
| 100 | 3.25 s  | 86           | 14                | **0**   | 0            | 100%   |
| 200 | 5.58 s  | 184          | 16                | **0**   | 0            | 100%   |
| 400 | 12.29 s | 380          | 20                | **0**   | 0            | 100%   |

For comparison, the same runs at the old 6s/2.5s deadlines produced **67
server errors at 200 VUs and 400 at 400 VUs** — every client at 400 was told
its hold failed while forty seats were held anyway.

**Met:** zero double-booked seats, zero server errors, zero rate-limited
requests, zero undocumented refusal codes, at every level up to 400
simultaneous holds. Every loser receives a documented 409.

**Not met:** the hold p95 target of 2 s, which only 50 VUs reaches. That is the
cost of the choice — an honest answer under contention takes as long as the
queue in front of it, and p95 at 400 VUs sits right on the 12 s deadline, so a
higher concurrency would start timing out again. Admission control, not a
longer wait, is what fixes that.

### Why the numbers look like this

The hold path serialises on one trip's seats — that is what
`excl_seat_occupation_overlap` is for — so latency climbs roughly linearly with
concurrency. The old 2.5 s budget for the hold itself expired on holds that
were merely queued, booking retried work inventory was still doing, and the
gateway's 6 s then expired over the top of it.

The win column is zero at every level because earlier runs had already taken
the trip's seats; the question these runs answer is what a loser is told, and
that is unaffected.

### Two things a reviewer should know

**A retry is a resume, not a second booking.** The flow looks a submission up
by its idempotency key and hands back the booking it already made
([`BookingFlowService.submit`](../../apps/booking/src/modules/flow/services/booking-flow.service.ts)).
That behaviour existed already but had no test; it has one now. The k6 script
retries once with the _same_ key on a 5xx, which is what a real client does.

**A terminal booking still answers 201.** A resumed draft in `failed`,
`expired` or `abandoned` is returned with its real `state` in the body rather
than thrown, the same way `continueToPayment` hands back a terminal draft. The
body is honest, but the status code is not: a client that reads only the HTTP
code will show a traveller a confirmed booking that holds nothing. The first
version of this report fell for exactly that and claimed 387 wins against 20
real holds. Judge by `state`, not by 201.

## Search under load — every target met

60 seconds at 50 requests a second, 3000 requests, seven routes and eight
dates:

|                       | Warm                             | Redis stopped    |
| --------------------- | -------------------------------- | ---------------- |
| Requests              | 3000                             | 601 (at 10 rps)  |
| Refused               | **0**                            | **0**            |
| Failed                | **0%**                           | **0%**           |
| p95                   | 23.94 ms                         | 35.46 ms         |
| p99                   | 84.25 ms                         | 45.42 ms         |
| Search cache hit rate | **98.37%** (49 database queries) | 0% by definition |

Search with Redis stopped answered every request at **1.48× the warm p95**.
That is §2.3 rule 7: slower, not broken.

## Caveats a reviewer should know

- **4941 of 6001 searches returned no trips** in the longer run. Five of the
  seven routes in the mix have no seeded trips, so the latency and hit-rate
  figures are mostly measuring empty results. Empty results are cached
  deliberately, so the hit rate is still real — but the mix should follow the
  seed, or the seed should cover the mix.
- **`load:cache --reset` zeroes the counters, not the cache.** A hit rate
  measured straight after an earlier run starts with a warm cache. The 98.37%
  above came from a run whose first pass still produced 49 misses; a genuinely
  cold number needs the search keys flushed first.
- **The contention run drains capacity itself** rather than starting from a
  pre-drained near-sold-out trip, so its first requests are uncontended.
- **BR-23's touching-segment case is not exercised.** No
  touching-but-not-overlapping station pair has a fare on the seeded train, so
  all three segment shapes overlap. It needs a Ramsis → Aswan fare in the
  catalog seed.
- **Access tokens live 15 minutes.** Re-run `npm run load:provision` before a
  long run; a run that drifts past the token lifetime reports refusals that
  have nothing to do with load.
- `RATE_LIMIT_MULTIPLIER=100` was set for these runs, so the gateway's
  1200-a-minute search budget did not cap a 3000-a-minute offered rate. At the
  default of 1 the limit caps the run at exactly 60 searches a minute — which
  is itself evidence the limit works.
