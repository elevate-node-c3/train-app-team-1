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
share one budget of five profiles a minute. Sign-in *does* carry the email, so
that part still goes through the gateway. The seed is idempotent — run it
again and nothing changes.

Holds are off by default. The runs need them on:

```bash
# .env
HOLD_CREATION_ENABLED=true
RATE_LIMIT_MULTIPLIER=20
```

`RATE_LIMIT_MULTIPLIER` widens every rate-limit budget for a load run from one
host. It defaults to 1, which leaves the documented limits exactly as they are,
and a value below 1 is ignored. Take it back out when you are done.

Then mint the tokens k6 uses:

```bash
npm run load:provision      # writes load/travellers.json — gitignored, live tokens
```

## Seat contention

```bash
npm run load:contention     # 400 VUs at the same instant -> results/seat-contention.json
npm run load:invariant      # the guarantee, read from inventory's database
```

The run only produces traffic. `load:invariant` is what proves the guarantee:
it reads `seat_occupation` and looks for any seat held or sold twice on
overlapping segments, comparing the rows itself rather than trusting
`excl_seat_occupation_overlap` to have been there. It also reports how many
live occupations it looked at and fails if there were none, because a check
that passes over an empty table proves nothing.

The run mixes group sizes of one to three and three segment shapes:
Alexandria → Ramsis, the **overlapping** Tanta → Giza, and the **touching**
Ramsis → Aswan, which must not lose to the others (BR-23). The per-segment
breakdown of `holds_won` in the summary is where you see that.

Expect a lot of `holds_lost_seat_taken`: that is the point. Every one of them
must carry `SEAT_TAKEN`, `SEAT_ALREADY_TAKEN` or `INSUFFICIENT_SEATS` as a 409
— a 5xx, a timeout or any other code fails the run.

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

| Variable | Default | Where |
| --- | --- | --- |
| `LOAD_TRAVELLERS` | 400 | `load-seeder`, `load:provision` |
| `LOAD_TRAVELLER_PASSWORD` | `Loadtest!Dev123` | `load-seeder`, `load:provision` |
| `LOAD_VUS` | 400 | `seat-contention.js` |
| `LOAD_SEARCH_RPS` | 50 | `search-load.js` |
| `LOAD_SEARCH_DURATION` | `2m` | `search-load.js` |
| `LOAD_MIN_OCCUPATIONS` | 1 | `load:invariant` |
| `RATE_LIMIT_MULTIPLIER` | 1 | the gateway |
