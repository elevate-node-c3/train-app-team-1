# Load runs (TA-117)

Two k6 runs and the checks that make them mean something: seat contention
against the real seat guarantee, and search against the cache.

Read [targets.md](targets.md) first. The targets were set before any run and
are enforced as k6 thresholds, so a missed target fails the run.

k6 ships as a container, so nothing needs installing. The scripts and the
results in `results/` are committed.

## Once, before the first run

```bash
docker compose up -d                        # the stack
docker compose run --rm seeder              # the network and its trips
docker compose run --rm load-seeder         # 400 travellers for the runs
```

`load-seeder` writes verified, bookable accounts with three saved passengers
each straight into identity's database. It has to: the gateway's
`complete-profile` and `add-passenger` buckets carry no email, so their key is
the caller's IP alone and provisioning hundreds of travellers over HTTP would
share one budget of five profiles a minute. Sign-in _does_ carry the email, so
that part still goes through the gateway. The seed is idempotent — run it
again and nothing changes.

Holds are off by default. The runs need them on:

```bash
# .env
HOLD_CREATION_ENABLED=true
RATE_LIMIT_MULTIPLIER=100
```

`RATE_LIMIT_MULTIPLIER` widens every rate-limit budget for a load run from one
host. It defaults to 1, which leaves the documented limits exactly as they are,
and a value below 1 is ignored. Take it back out when you are done.

100, not 20: search is limited to 60 a minute, so a 50-rps run needs 3000 a
minute and a multiplier of 20 caps it at exactly 2400 answered requests. The
gateway must be restarted for a change to reach it — `docker compose up -d
gateway`, then `docker compose exec gateway printenv RATE_LIMIT_MULTIPLIER` to
be sure it arrived.

Holds are limited too, at 10 a minute in the `create-booking` bucket. A
400-user contention run needs at least 40; at the default of 1 almost every
request comes back 429 and `holds_rate_limited` fails the run, which is the
limit working rather than a broken test.

Then mint the tokens k6 uses:

```bash
npm run load:provision      # writes load/travellers.json — gitignored, live tokens
```

**Access tokens live 15 minutes.** Re-run this before each run: a run that
drifts past the lifetime reports refusals that have nothing to do with load.
Provisioning signs in 400 travellers at a concurrency of 4 and takes about two
minutes, because sign-in verifies a bcrypt hash at cost 12 and that blocks
identity's event loop.

## Seat contention

```bash
npm run load:contention     # 400 VUs at the same instant
npm run load:invariant      # the guarantee, read from inventory's database
```

For one VU level with its own summary file:

```bash
docker compose run --rm k6 run --env LOAD_VUS=100 \
  --summary-export results/seat-contention-100vu.json seat-contention.js
```

The run only produces traffic. `load:invariant` is what proves the guarantee:
it reads `seat_occupation` and looks for any seat held or sold twice on
overlapping segments, comparing the rows itself rather than trusting
`excl_seat_occupation_overlap` to have been there. It also reports how many
live occupations it looked at and fails if there were none, because a check
that passes over an empty table proves nothing.

The run mixes group sizes of one to three and three segment shapes, all of
which overlap the same stretch of line: `short` Alexandria → Ramsis,
`whole-line` Alexandria → Aswan and `inner` Tanta → Giza. Only station pairs
with a fare on the train can be held at all — a pair without one is refused
`SALES_CLOSED` before inventory sees it, which is why there is no
touching-segment shape.

Expect a lot of `holds_lost_seat_taken`: that is the point. Every one must
carry `SEAT_TAKEN`, `SEAT_ALREADY_TAKEN` or `INSUFFICIENT_SEATS` as a 409. A
5xx, a timeout or any other code fails the run. `holds_passenger_overlap`
counts `PASSENGER_ALREADY_BOOKED`, which is also correct and is expected on a
rerun inside the hold TTL.

On a 5xx the script retries once with the **same** idempotency key, because
that is what a real client does: the flow looks the submission up by that key
and hands back the booking it already made rather than holding a second set of
seats. `holds_recovered_on_retry` counts the times that rescued an answer.

A 201 is only counted as a hold when the booking's `state` is not terminal. A
resumed draft that had already lost its seats comes back as 201 with
`state: failed`, counted as `holds_lost_after_timeout` — truthful, but not a
hold. Do not read the HTTP code alone.

The hold p95 target is met only at 50 VUs. That is expected and is not a
reason to lower the VU count: under contention an honest answer takes as long
as the queue ahead of it. See [results/README.md](results/README.md).

### After the run

It leaves hundreds of live holds behind. They expire on their own (the
database owns hold expiry), so the demo right after it still works — but if
you want a clean trip immediately, wait out `HOLD_TTL_SECONDS` rather than
deleting rows.

## Search under load

```bash
npm run load:cache -- --reset   # zero the hit/miss counters
npm run load:search             # 50 rps for 2 minutes -> results/search-load.json
npm run load:cache              # the hit rate the run produced
```

The hit rate is not measured by k6 — it cannot see inside catalog. Every
cache-aside read already records a hit or a miss in Redis, so `load:cache`
just reads them. One miss is one search query, so the miss count is also the
database load the run caused.

`--reset` zeroes the counters, not the cache, so a run straight after another
starts warm. Flush the search keys first if you want a cold number.

Then the same run with Redis stopped, which must stay slower rather than
broken (§2.3 rule 7):

```bash
docker compose stop redis
docker compose run --rm k6 run --env LOAD_SEARCH_RPS=10 \
  --summary-export results/search-load-no-redis.json search-load.js
docker compose start redis
```

Report the p95 as a multiple of the warm run's.

## Knobs

| Variable                  | Default           | Where                           |
| ------------------------- | ----------------- | ------------------------------- |
| `LOAD_TRAVELLERS`         | 400               | `load-seeder`, `load:provision` |
| `LOAD_TRAVELLER_PASSWORD` | `Loadtest!Dev123` | `load-seeder`, `load:provision` |
| `LOAD_VUS`                | 400               | `seat-contention.js`            |
| `LOAD_SEARCH_RPS`         | 50                | `search-load.js`                |
| `LOAD_SEARCH_DURATION`    | `2m`              | `search-load.js`                |
| `LOAD_MIN_OCCUPATIONS`    | 1                 | `load:invariant`                |
| `RATE_LIMIT_MULTIPLIER`   | 1                 | the gateway                     |
