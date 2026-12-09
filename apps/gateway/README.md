# Gateway

The only service the outside world can reach, and the only one that publishes a
host port. Everything a traveller, an operator or a conductor does arrives here
as HTTP and leaves as gRPC.

## Owner

[@nour-nono](https://github.com/nour-nono) — see [docs/ownership.md](../../docs/ownership.md).

## What it owns

The edge, and nothing domain-shaped. It owns:

- **Admission.** Deny-by-default access: every route declares an access level
  or a staff role, and `test/unit/route-access-levels.spec.ts` fails the build
  if one does not. BR-01's anonymous routes are listed there, not inferred.
- **Token verification.** RS256 with the public key only; the private key never
  leaves identity. Revoked sessions are rejected from a Redis set the
  `identity.session.revoked` consumer fills.
- **Rate limits.** One shared budget per caller (§10.E), not one per instance.
- **The response envelope and the correlation id.** Every answer is the same
  `ApiResponse` shape, in Arabic or English, carrying the id that ties the
  request to every log and span behind it.
- **Request shape.** Guards and DTOs refuse a malformed payload before a
  single gRPC call is made — including any attempt to pick a seat (BR-25, D2).

It owns no table that matters to the domain: no booking, no seat, no account.
A decision made here would be a decision made twice.

## Contracts

**Calls** every service over gRPC, and serves none to them:

| Callee        | Proto service                        | Used for                                      |
| ------------- | ------------------------------------ | --------------------------------------------- |
| identity      | `IdentityService`                    | accounts, sessions, profiles, passengers      |
| catalog       | `CatalogService`                     | search, stations, trip stops, operator writes |
| inventory     | `InventoryService`                   | seat availability                             |
| booking       | `BookingService`, `TicketService`    | checkout, tickets, share links                |
| payment       | `PaymentService`                     | saved cards, refunds, reconciliation          |
| notification  | `NotificationService`                | the inbox and push tokens                     |
| every service | `HealthService`, `DeadLetterService` | readiness and queue replay                    |

Its deadlines, and why each is the number it is, are in
[docs/grpc-deadlines.md](../../docs/grpc-deadlines.md). The check in
`npm run check:deadlines` fails the build if a call is added without one.

## Events

Publishes nothing. Consumes one:

| Consumed                   | Why                                                                                             |
| -------------------------- | ----------------------------------------------------------------------------------------------- |
| `identity.session.revoked` | Fills the revocation set so a signed-out token stops working here rather than after it expires. |

The full table is [docs/event-catalogue.md](../../docs/event-catalogue.md), and
`npm run check:catalogue:events` keeps it honest.

## Cache keys

Redis holds only edge state, all of it reconstructible:

| Key                                      | Holds                                                                                      |
| ---------------------------------------- | ------------------------------------------------------------------------------------------ |
| `auth:rate:<bucket>:<sha256(ip\|email)>` | one rate-limit window; the key is hashed so Redis carries no address or address-plus-email |
| `auth:revoked:jti:<id>`                  | a revoked access token                                                                     |
| `auth:revoked:sid:<id>`                  | a revoked session                                                                          |
| `auth:revoked:account:<id>`              | every session of one account, revoked at once                                              |

Losing all of it degrades rather than breaks: the limiter falls back to local
counters and halves the budget, and readiness reports the outage.

## Environment

| Variable                                                | Default           | Notes                                                                                              |
| ------------------------------------------------------- | ----------------- | -------------------------------------------------------------------------------------------------- |
| `CATALOG_GRPC_URL` … `NOTIFICATION_GRPC_URL`            | `<service>:50051` | one per callee                                                                                     |
| `JWT_KEY_ID`                                            | `dev-1`           | the key a token must name                                                                          |
| `JWT_PUBLIC_KEY` / `JWT_PUBLIC_KEY_FILE`                | —                 | public half only; a configured file that is missing is fatal at boot                               |
| `JWT_PREVIOUS_KEY_ID`, `JWT_PREVIOUS_PUBLIC_KEY(_FILE)` | —                 | the retired key, kept so a rotation does not sign everyone out                                     |
| `JWT_CLOCK_SKEW_SECONDS`                                | `30`              |                                                                                                    |
| `RATE_LIMIT_MULTIPLIER`                                 | `1`               | widens every budget for a load run; below 1 is ignored. See [load/README.md](../../load/README.md) |

Plus the platform's own: `DATABASE_URL`, `REDIS_URL`, `RABBITMQ_URL`,
`PORT`, `GRPC_PORT`, `OTEL_EXPORTER_OTLP_ENDPOINT`, `TRACING_ENABLED`.

## Tests

```bash
npx vitest run apps/gateway                                  # this service
npx vitest run test/unit/route-access-levels.spec.ts         # access + limits
npm run test:e2e -- test/e2e/auth.e2e-spec.ts                # through Compose
npm run test:e2e -- test/e2e/rate-limit-across-instances.e2e-spec.ts
```

## Runbook

### When it is down

Nothing is reachable — the drill records `connection refused` for search,
sign-in and booking alike, because there is no other door. Nothing is lost:
the gateway holds no domain state, so bringing it back is enough.

```bash
docker compose up -d gateway
curl -s localhost:3000/health/ready | jq '.data.services'
```

`/health/ready` reports every dependency it can reach, so a gateway that is up
while catalog is down says so rather than failing opaquely.

### Replaying its dead letters

The gateway consumes one event, so its queue is the revocation consumer's:

```bash
npm run ops:dlq -- list --service gateway
npm run ops:dlq -- replay-queue --service gateway --queue <queueName>
```

A revocation that never arrived means a signed-out token stays valid until it
expires, so replay this one promptly rather than at leisure.

### Drill outcome

From [docs/resilience-drill.md](../../docs/resilience-drill.md): killing the
gateway refuses every connection, and killing any one service behind it leaves
the gateway answering with the documented code for that dependency rather than
hanging — a killed dependency costs the request its whole deadline, which is
the drill's first finding.
