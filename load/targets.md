# Load targets (TA-117)

These are set **before** the runs, so the results cannot be written to match
them. Every number is enforced as a k6 threshold, which means a missed target
fails the run rather than needing someone to notice it in a table.

Record each run's outcome in `load/results/` and say plainly which targets were
met, including the ones that were not.

**Measured outcome: [results/README.md](results/README.md).** The seat
guarantee held every time, and after the deadlines were raised every loser
receives a documented 409 with no server errors at up to 400 simultaneous
holds. The hold p95 target is met only at 50 VUs, which is the cost of waiting
for an honest answer. Every search target was met, with and without Redis.

## Seat contention — `npm run load:contention`

One popular trip, 400 virtual users starting at the same instant, asking for
one to three of its ~170 first-class seats, on three overlapping segments.

| Target                                              | Value     | Enforced by                                            |
| --------------------------------------------------- | --------- | ------------------------------------------------------ |
| Seats held or sold twice on overlapping segments    | 0         | `npm run load:invariant`, against inventory's database |
| Server errors (5xx) or dropped connections          | 0         | `holds_server_error: count==0`                         |
| Losers answered with anything but a documented code | 0         | `holds_refused_other: count==0`                        |
| Requests rate-limited                               | 0         | `holds_rate_limited: count==0`                         |
| Hold latency p95                                    | < 2000 ms | `hold_duration: p(95)<2000`                            |
| Hold latency p99                                    | < 4000 ms | `hold_duration: p(99)<4000`                            |

The documented loser codes are `SEAT_TAKEN`, `SEAT_ALREADY_TAKEN` and
`INSUFFICIENT_SEATS` as HTTP 409, plus `PASSENGER_ALREADY_BOOKED`, which is
also correct: on a rerun inside the hold TTL a traveller's passenger still
holds a seat over the same stretch of line, so the passenger-overlap rule
answers before seat contention can. It is counted separately
(`holds_passenger_overlap`) so it cannot be mistaken for a seat-taken answer.

## Search under load — `npm run load:search`

50 requests a second for two minutes, across seven routes and eight departure
dates, weighted so three routes carry most of the traffic.

| Target                  | Value     | Enforced by                      |
| ----------------------- | --------- | -------------------------------- |
| Search requests refused | 0         | `search_refused: count==0`       |
| Failed requests         | < 1%      | `http_req_failed: rate<0.01`     |
| Search latency p95      | < 800 ms  | `http_req_duration: p(95)<800`   |
| Search latency p99      | < 1500 ms | `http_req_duration: p(99)<1500`  |
| Search cache hit rate   | ≥ 80%     | reported by `npm run load:cache` |

Database load is not a separate target. Catalog serves search results through
the cache only, so one miss is one search query: the miss count in the cache
report **is** the database load the run caused.

### The same run with Redis stopped

The point is that search degrades rather than breaks (§2.3 rule 7), so the
targets change:

| Target                  | Value                                  |
| ----------------------- | -------------------------------------- |
| Search requests refused | 0 — unchanged, this is the whole point |
| Search latency p95      | reported, not bounded                  |
| Cache hit rate          | 0% by definition                       |

Run it with `--env LOAD_SEARCH_RPS=10` and no latency thresholds; report the
slowdown as a multiple of the warm run's p95.

## What these runs do not cover

- The contention run drains capacity itself rather than starting from a
  pre-drained near-sold-out trip, so its first ~170 requests are uncontended
  warm-up. A seeded weekend trip with its last few seats belongs to the seed
  slice of TA-117.
- BR-23's touching-segment case is not exercised: no
  touching-but-not-overlapping station pair has a fare on the seeded train, so
  a hold over one is refused `SALES_CLOSED` before inventory sees it. It needs
  a Ramsis → Aswan fare in the catalog seed and a fourth segment shape.
- `RATE_LIMIT_MULTIPLIER` is set for these runs only. Search, holds and the
  operations API are limited per (IP, email), and a load run from one host
  would otherwise share a single budget of sixty searches and ten holds a
  minute. The default is 1, so the documented limits are unchanged outside a
  load run — and that the limits are real, and shared across gateway
  instances, is proven by
  `test/e2e/rate-limit-across-instances.e2e-spec.ts`.
