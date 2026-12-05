# Load results — 2026-12-05

Measured on one developer machine: Docker Desktop on Windows, one container per
service, one Postgres. Every service runs as a single instance, so these
numbers are a floor, not a capacity statement about a real deployment.

The raw k6 summaries are the `.json` files beside this one. Targets are in
[../targets.md](../targets.md).

## Seat contention — the guarantee holds, the answers stop being truthful

**The invariant passed after every run.** 40 live occupations on the contended
trip, zero seats held or sold twice on overlapping segments, read from
`seat_occupation` rather than from the API:

```
invariant: 40 live occupations (40 held, 0 sold) across 1 trip(s)
invariant: PASSED — no seat is held or sold twice on overlapping segments
```

What changes with load is not the guarantee but whether the client is told the
truth about it:

| VUs | p95    | Won | `SEAT_TAKEN` | Passenger overlap | **5xx** | Undocumented |
| --- | ------ | --- | ------------ | ----------------- | ------- | ------------ |
| 50  | 1.87 s | 0   | 42           | 8                 | **0**   | 0            |
| 100 | 3.53 s | 0   | 88           | 12                | **0**   | 0            |
| 200 | 6.59 s | 0   | 115          | 18                | **67**  | 0            |
| 400 | 7.77 s | 0   | 0            | 0                 | **400** | 0            |

Met: zero double-booked seats, zero rate-limited requests, zero undocumented
refusal codes. Up to 100 concurrent holds, every loser receives a documented
409 and nothing receives a 5xx.

**Not met, and this is the finding:** past ~100 concurrent holds on one trip,
losers receive a server error instead of `SEAT_TAKEN`, which AC-3 forbids
explicitly. The p95 target of 2 s is met only at 50 VUs.

### Why

The hold path serialises on one trip's seats — that is what
`excl_seat_occupation_overlap` is for — so latency climbs roughly linearly with
concurrency: 1.87 s at 50, 3.53 s at 100, 6.59 s at 200. The gateway's booking
deadline is 6 s (`BOOKING_REQUEST_TIMEOUT_MS`), so at 200 the queue starts
outliving it and at 400 nothing finishes in time.

### The part that needs a decision

At 400 VUs every client got an error, **and 40 seats were held anyway**. The
work completed in inventory after the gateway had already given up, so roughly
twenty travellers own a hold they were told had failed. No seat was
double-booked, so the guarantee itself is intact — but a timeout is not a
rollback, and the client cannot tell the difference between "your hold failed"
and "your hold succeeded and you were not told".

Three ways out, none of them taken here: queue admission so a hold that cannot
start inside the deadline is refused with `SEAT_TAKEN` up front; raise the
deadline so the honest answer arrives late rather than not at all; or make the
hold idempotent on the idempotency key so a retry recovers the hold that
already exists.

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
