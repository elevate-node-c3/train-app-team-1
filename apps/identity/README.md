# Identity

Accounts, authentication and authorization. The only service that holds a
password, a National ID or a signing key.

## Owner

[@nour-nono](https://github.com/nour-nono) — see [docs/ownership.md](../../docs/ownership.md).

## What it owns

- **The account.** Sign-up, the six-digit verification code, sign-in, refresh
  rotation with a ten-second replay window, sign-out, password recovery.
- **The profile and its passengers.** A booking needs a complete profile
  (BR-10, BR-12); the saved passengers a traveller books for live here.
- **The private half of every token.** Access tokens are signed RS256 here and
  verified everywhere else with the public key, so no other service can mint
  one.
- **National IDs at rest.** Encrypted with a versioned key and matched through
  a blind index, never stored or compared in plaintext. The vault is
  `config/national-id-vault.ts`; the seeds do the same thing by hand because a
  seed process does not wire up the repositories.
- **Hold passenger tokens.** A trip-scoped HMAC that lets inventory enforce
  "one seat per passenger per overlapping segment" without ever learning who
  the passenger is.
- **The sign-in lockout.** Repeated failures lock the account in the database,
  which is a different thing from the gateway's rate limit and trips first.

## Contracts

**Serves** `IdentityService`: `SignUp`, `VerifyEmail`, `ResendVerification`,
`SignIn`, `RefreshToken`, `SignOut`, `ForgotPassword`, `ResetPassword`,
`CompleteProfile`, `GetProfile`, `GetProfileOptions`, `ListPassengers`,
`AddPassenger`, `UpdatePassenger`, `DeletePassenger`, plus two private calls:

| Private call                   | Caller       | Guarded by                          |
| ------------------------------ | ------------ | ----------------------------------- |
| `ResolveHoldPassengers`        | booking      | `BOOKING_IDENTITY_SERVICE_KEY`      |
| `ResolveNotificationRecipient` | notification | `NOTIFICATION_IDENTITY_SERVICE_KEY` |

These two carry personal data, so they are not reachable from the gateway at
all and require a service key the caller must be given explicitly.

**Calls** nothing. Identity is a leaf: it reads no other service, which is why
a killed catalog or payment cannot stop someone signing in.

## Events

Publishes six, consumes none — it is the start of most chains, never the
middle:

| Published                           | Carries                                             |
| ----------------------------------- | --------------------------------------------------- |
| `identity.verification-code.issued` | the code and its TTL; this is what sends the e-mail |
| `identity.account.registered`       | the account's creation; deliberately sends no mail  |
| `identity.email.verified`           | an account-lifecycle record                         |
| `identity.password.reset`           | a security audit record                             |
| `identity.profile.completed`        | tells notification the traveller can now book       |
| `identity.session.revoked`          | fills the gateway's revocation set                  |

Each is committed in the same Postgres transaction as the change it describes
and published by the outbox relay afterwards, so a broker outage cannot lose
one or let a half-written account be announced.

The full table is [docs/event-catalogue.md](../../docs/event-catalogue.md).

## Cache keys

None. Identity owns no Redis key: an account read is a single indexed query,
and caching a password hash or a lockout would be a liability rather than a
saving. The gateway caches the revocation set on identity's behalf.

## Environment

| Variable                                                                                       | Default             | Notes                                                               |
| ---------------------------------------------------------------------------------------------- | ------------------- | ------------------------------------------------------------------- |
| `JWT_KEY_ID`                                                                                   | `dev-1`             | names the key in every token it signs                               |
| `JWT_PRIVATE_KEY` / `JWT_PRIVATE_KEY_FILE`                                                     | —                   | the private half; `npm run keys:generate` writes a development pair |
| `ACCESS_TOKEN_TTL_SECONDS`                                                                     | `900`               | 15 minutes — why a long load run must re-provision its tokens       |
| `REFRESH_TOKEN_TTL_SECONDS`                                                                    | `2592000`           | 30 days                                                             |
| `REFRESH_TOKEN_GRACE_SECONDS`, `TOKEN_GRACE_SECRET`                                            | —                   | the replay window that lets two tabs refresh at once                |
| `VERIFICATION_CODE_TTL_SECONDS`                                                                | `600`               | a code older than this is recorded as skipped, not e-mailed         |
| `BCRYPT_COST`                                                                                  | `12`                | ~300ms per verify, and it blocks the event loop                     |
| `NATIONAL_ID_ACTIVE_KEY_VERSION`, `NATIONAL_ID_ENCRYPTION_KEYS`, `NATIONAL_ID_BLIND_INDEX_KEY` | —                   | **no development fallback**; the seeds fail without them            |
| `HOLD_PASSENGER_TOKEN_ACTIVE_VERSION`, `HOLD_PASSENGER_TOKEN_KEYS`                             | —                   | same, for the trip-scoped HMAC                                      |
| `BOOKING_IDENTITY_SERVICE_KEY`, `NOTIFICATION_IDENTITY_SERVICE_KEY`                            | —                   | the two private calls                                               |
| `OUTBOX_RELAY_ENABLED`, `OUTBOX_POLL_INTERVAL_MS`, `OUTBOX_BATCH_SIZE`                         | `true`, `500`, `20` | the relay; seeds run with it off                                    |

## Tests

```bash
npx vitest run apps/identity                                 # this service
npm run test:int -- test/integration/hold-passenger-identity.int-spec.ts
npm run test:e2e -- test/e2e/auth.e2e-spec.ts                # through Compose
npm run seed:staff                                           # BR-01 accounts
```

## Runbook

### When it is down

Sign-in and sign-up fail; browsing does not. The drill records search still
answering in 164ms while sign-in returns `GATEWAY_TIMEOUT` 504 and a first
booking returns `DEPENDENCY_UNAVAILABLE` 503 — booking needs
`ResolveHoldPassengers` before it can hold a seat.

Nothing is lost. Outbox rows written before the stop are published when it
returns, so a verification e-mail is late rather than missing.

```bash
docker compose up -d identity
docker compose exec identity node -e "fetch('http://127.0.0.1:3000/health/ready').then(r=>r.text()).then(console.log)"
```

If it boots and exits, check the keys first: a configured but missing
`JWT_PRIVATE_KEY_FILE` or an absent `NATIONAL_ID_*` is fatal by design rather
than silently degrading to an unsigned token.

### Replaying its dead letters

Identity consumes nothing, so it has no consumer queue to replay. Its failure
mode is the other direction — outbox rows that were never published:

```bash
docker compose exec postgres psql -U postgres -d identity \
  -c "SELECT type, count(*) FROM outbox_event WHERE published_at IS NULL GROUP BY type;"
```

A non-empty result with the relay running means the broker is refusing
publishes; the relay retries on its own and marks `published_at` only after
the broker confirms, so the fix is the broker, never a manual update.

### Drill outcome

From [docs/resilience-drill.md](../../docs/resilience-drill.md): identity
killed after sign-in leaves search **ok** at 164ms, sign-in at
`GATEWAY_TIMEOUT` 504 after 2588ms, and a first booking at
`DEPENDENCY_UNAVAILABLE` 503. The 2588ms is the drill's first finding — a
killed dependency spends the caller's whole deadline before answering.
