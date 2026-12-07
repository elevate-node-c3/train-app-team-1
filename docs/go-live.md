# Go-live — what proves each acceptance criterion (TA-117)

One page, because the proof is spread across a README, two load reports, nine
e2e specs and four scripts, and a reviewer should not have to find them.

Every row names something that **fails on its own** when it stops being true:
a test, a check script, or a committed measurement. A row whose proof is a
paragraph of prose is not evidence, and is marked as such.

Run everything that does not need the stack:

```bash
npm test                        # unit, contract and skeleton tiers
npm run check:catalogue:events  # the event catalogue against the source
npm run check:catalogue         # the error-detail catalogue
npm run check:deadlines         # every gRPC call has a deadline
npm run check:rules-are-tested  # break each business rule, insist a test fails
npm run scan:secrets            # the whole git history
```

The integration tier needs real Postgres and Redis but **not** the services —
it owns those databases between tests, and a running service holds locks it
waits for. It refuses with these commands rather than hanging:

```bash
docker compose stop gateway identity catalog inventory booking payment notification
docker compose up -d postgres redis
npm run test:int
docker compose up -d
```

And with the whole stack up and seeded:

```bash
npm run demo                    # the journey, as a new traveller
npm run demo -- --as-ahmed      # the journey, as the seeded traveller
npm run test:e2e
npm run scan:logs               # every service's logs, for personal data
npm run load:contention && npm run load:invariant
npm run load:search && npm run load:cache
npm run check:clean-clone       # slow: a real clone, a real cold build
```

## The fourteen criteria

| #   | Criterion                                                              | Proof                                                                                                                      |
| --- | ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| 1   | A clean machine, the README's commands, no manual database edits       | [`scripts/check-clean-clone.ts`](../scripts/check-clean-clone.ts) clones HEAD and follows the README; [`test/skeleton/scripts.spec.ts`](../test/skeleton/scripts.spec.ts) keeps the README's commands real |
| 2   | The demo runs against a fresh stack, then again without a reset        | [`scripts/demo-journey.ts`](../scripts/demo-journey.ts) — a new traveller and one of its own six days per run               |
| 3   | Zero seats double-sold under k6; every loser told why; percentiles     | [`load/invariant-check.ts`](../load/invariant-check.ts) against inventory's database, [`load/results/README.md`](../load/results/README.md) |
| 4   | Search load reported, and still answering with Redis stopped           | [`load/results/search-load.json`](../load/results/search-load.json), [`search-load-no-redis.json`](../load/results/search-load-no-redis.json) |
| 5   | Notification off → all three succeed; back on → each notifies once     | [`test/e2e/notification-exactly-once.e2e-spec.ts`](../test/e2e/notification-exactly-once.e2e-spec.ts) (AC-5)                |
| 6   | A replayed event issues one charge, refund, ticket and notification    | same file (AC-6)                                                                                                           |
| 7   | No secret anywhere in the full history                                 | `npm run scan:secrets`, configured by [`.gitleaks.toml`](../.gitleaks.toml) — the allowlist matches invented shapes, never paths |
| 8   | No personal data in any service's logs                                 | [`scripts/scan-logs-for-pii.ts`](../scripts/scan-logs-for-pii.ts), the mirror image of `redactPii`                          |
| 9   | An edited QR, an altered link and an expired link are each refused     | [`test/e2e/ticket-signatures.e2e-spec.ts`](../test/e2e/ticket-signatures.e2e-spec.ts)                                       |
| 10  | Limits are one budget across two gateways, and 429 carries a hint      | [`test/e2e/rate-limit-across-instances.e2e-spec.ts`](../test/e2e/rate-limit-across-instances.e2e-spec.ts)                   |
| 11  | Seven READMEs: owner, contracts, events, cache keys, runbook           | [`test/unit/service-readmes.spec.ts`](../test/unit/service-readmes.spec.ts) asserts the headings and the runbook's answers  |
| 12  | The event catalogue matches the running system                         | [`scripts/check-event-catalogue.ts`](../scripts/check-event-catalogue.ts) against the source, and [`test/e2e/event-catalogue-bindings.e2e-spec.ts`](../test/e2e/event-catalogue-bindings.e2e-spec.ts) against the broker's live bindings |
| 13  | D1–D14 each lead to code and to a test                                 | [`docs/rulings-and-edge-cases.md`](rulings-and-edge-cases.md); D12 was dropped from the requirements and the table says so  |
| 14  | Break a business rule and at least one test fails                      | [`scripts/check-rules-are-tested.ts`](../scripts/check-rules-are-tested.ts) — twelve mutations, each reverted from git      |

## What is not covered, and why

Named here rather than left for a reviewer to notice.

- **Two steps of the journey are not in the demo.** Setting a PIN was never
  built and no criterion asks for it. A push arriving in a simulator cannot be
  asserted by a script, so what the server owes is asserted instead: the delay
  reaches the inbox and the unread count rises.
- **Ahmed starts with no tickets.** The seed gives him an account, his saved
  passengers and the trips; his saved card, tickets, refund and notifications
  come from `npm run demo -- --as-ahmed`, through the public API. Writing them
  straight into booking, payment and inventory would mean re-implementing the
  confirmation saga and the refund path in SQL, kept consistent by hand, and a
  saved card nobody could actually charge.
- **The contention run drains the trip itself**, so its first requests are
  uncontended. The story's near-sold-out trip exists now
  ([`story-trips.ts`](../apps/catalog/src/database/seeds/story-trips.ts), eight
  seats) but the k6 script still targets the main fixture trip.
- **BR-23's touching-segment case is not exercised.** No
  touching-but-not-overlapping station pair has a fare on the seeded train, so
  a hold over one is refused `SALES_CLOSED` before inventory sees it.
- **The hold p95 target of 2 s is met only at 50 virtual users.** That is a
  measured miss, reported as one in
  [`load/results/README.md`](../load/results/README.md), not an open question.
- **`check:clean-clone` cannot supply Stripe.** The example environment ships
  placeholder keys, so payment boots and refuses to charge, which is the
  documented behaviour. Everything past the charge is the demo's job.
