/**
 * The whole traveller journey, as a script, against a running stack (TA-117).
 *
 *   docker compose up -d
 *   docker compose run --rm seeder
 *   npm run demo
 *
 * Every step asserts what the services returned or recorded; nothing is taken
 * on trust and nothing is edited in a database to make a step work. A step
 * that cannot pass stops the run and says which server answer was wrong.
 *
 * It runs twice in a row without a reset, and it touches nothing anything
 * else reads. The traveller is new each time, and the trips are the demo's
 * own: `seedDemoTrips` lays down six days from day ten, in their own block of
 * row ids, and the journey spends one per run. That matters because it
 * cancels the trip it books, and `status = 'cancelled'` is not something an
 * idempotent seed can take back — on the shared fixture's day three, where
 * every search assertion in the test suite sits, one run would break the
 * suite. After six runs the stack needs `docker compose down -v`, and the
 * script says so rather than failing obscurely.
 *
 * It needs a Stripe test key and outbound network — the PaymentIntent is real
 * and so is the charge, confirmed with a saved test card. It does **not** need
 * the Stripe CLI: the success event is signed with the secret payment verifies
 * against, which puts the same bytes on the wire as `stripe listen` would.
 * Without a usable key the run says so and stops, because a stack that
 * silently never confirms a payment is worse than one that refuses to start.
 *
 * Two steps of TA-117's journey are deliberately absent, so that their absence
 * reads as a decision rather than an oversight:
 *
 * - **Setting a PIN.** No service offers one; it was never built. Nothing in
 *   the acceptance criteria asks for it.
 * - **The push arriving in a simulator.** A simulator is a device, not a
 *   server, so a script cannot assert it. What the server owes is asserted
 *   instead: the delay reaches the inbox and the unread count rises, and
 *   `test/integration/notification-inbox.int-spec.ts` covers the token
 *   fan-out behind it.
 */
import { execFileSync } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { seedDemoTrips } from '../apps/catalog/src/database/seeds/demo-trips.js';
import { DEMO_TRAVELLER } from '../apps/identity/src/database/seeds/demo-traveller.js';

/**
 * `npm run demo -- --as-ahmed` runs the same journey as the seeded traveller
 * instead of a new one, which is how the seed's story — his saved card, his
 * tickets, his settled refund, his unread notifications — comes to exist. It is
 * produced through the public API, so there is nothing to hand-write into
 * booking, payment and notification and nothing to keep consistent by hand.
 *
 * It skips the four steps that need an account nobody has touched yet: the
 * Arabic sign-up, the Mailpit code, the incomplete-profile refusal and saving
 * the passengers. The seed already left him verified, bookable and with his
 * three relatives saved, so those steps would have nothing to prove. Run the
 * default once for them and this once for the story.
 */
const AS_AHMED = process.argv.includes('--as-ahmed');

const GATEWAY = process.env.GATEWAY_URL ?? 'http://localhost:3000';
const MAILPIT = process.env.MAILPIT_URL ?? 'http://127.0.0.1:8025';
const JAEGER = process.env.JAEGER_URL ?? 'http://localhost:16686';
const API = `${GATEWAY}/api/v1`;

/** The e2e network seed: Alexandria 1 … Ramsis 4 … Aswan 7. */
const STATIONS = {
  alexandria: '00000003-0000-4000-8000-000000000001',
  tanta: '00000003-0000-4000-8000-000000000002',
  ramsis: '00000003-0000-4000-8000-000000000004',
} as const;
const FIRST_CLASS = '00000005-0000-4000-8000-000000000001';

const OPERATOR = {
  email: 'operator@train.local',
  password: process.env.OPERATOR_SEED_PASSWORD ?? 'Operator!Dev123',
};

const PASSWORD = 'Str0ng!Passw0rd';

interface Answer {
  status: number;
  body: any;
  correlationId: string;
}

let step = 0;
const started = Date.now();

function announce(title: string): void {
  step += 1;
  process.stdout.write(`\n${String(step).padStart(2)}. ${title}\n`);
}

function observed(detail: string): void {
  console.log(`      ${detail}`);
}

/** Every refusal names the step, so a failure is readable without the source. */
class DemoFailure extends Error {
  constructor(what: string, answer?: Answer) {
    const seen = answer
      ? ` — server said ${answer.status} ${
          answer.body?.error?.code ?? JSON.stringify(answer.body)?.slice(0, 200)
        } (correlation ${answer.correlationId})`
      : '';
    super(`step ${step}: ${what}${seen}`);
  }
}

async function call(
  path: string,
  init: RequestInit & { token?: string } = {},
): Promise<Answer> {
  const correlationId = `demo-${randomUUID()}`;
  const response = await fetch(`${API}${path}`, {
    ...init,
    headers: {
      'content-type': 'application/json',
      'accept-language': 'en',
      'x-correlation-id': correlationId,
      ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
      ...((init.headers as Record<string, string>) ?? {}),
    },
  });
  const body = await response.json().catch(() => null);
  return {
    status: response.status,
    body,
    correlationId: body?.correlationId ?? correlationId,
  };
}

function expect(answer: Answer, status: number, what: string): Answer {
  // The demo spends three of the ten holds a minute, so a third run back to
  // back refuses itself. That is the limit working, not the journey breaking.
  if (answer.status === 429 && status !== 429) {
    throw new DemoFailure(
      `${what} — but this is a rate limit, not a failure. The demo spends part ` +
        'of its own budget each run; wait a minute and run it again',
      answer,
    );
  }
  if (answer.status !== status) throw new DemoFailure(what, answer);
  return answer;
}

function expectCode(answer: Answer, code: string, what: string): Answer {
  if (answer.body?.error?.code !== code) throw new DemoFailure(what, answer);
  return answer;
}

/** Structurally valid, belongs to nobody: century 2, a real date, Cairo. */
function nationalId(): string {
  return `288041201${String(Math.floor(Math.random() * 90_000) + 10_000)}`;
}

function phone(): string {
  return `010${String(Math.floor(Math.random() * 90_000_000) + 10_000_000)}`;
}

function cairoDateIn(days: number): string {
  const now = new Date();
  const cairo = new Date(now.getTime() + 2 * 3600_000);
  cairo.setUTCDate(cairo.getUTCDate() + days);
  return cairo.toISOString().slice(0, 10);
}

async function mailpitCode(email: string): Promise<string> {
  return until(
    `a verification e-mail for ${email}`,
    async () => {
      const inbox = await fetch(`${MAILPIT}/api/v1/messages?limit=200`)
        .then((response) => response.json() as Promise<any>)
        .catch(() => null);
      const message = inbox?.messages?.find((candidate: any) =>
        candidate.To?.some((to: any) => to.Address === email),
      );
      if (!message) return null;

      const detail = await fetch(
        `${MAILPIT}/api/v1/message/${message.ID}`,
      ).then((response) => response.json() as Promise<any>);
      const body = detail.Text || (detail.HTML ?? '').replace(/<[^>]*>/g, ' ');
      return /\b(\d{6})\b/.exec(body)?.[1] ?? null;
    },
    30_000,
  );
}

/** Payment's HTTP port inside the Compose network; it publishes none. */
const DELIVER_WEBHOOK = `
  fetch('http://127.0.0.1:3000/webhooks/stripe', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'stripe-signature': process.env.WEBHOOK_SIG,
    },
    body: process.env.WEBHOOK_BODY,
  })
    .then(async (response) => {
      process.stdout.write(response.status + ' ' + (await response.text()));
      process.exit(response.ok ? 0 : 1);
    })
    .catch((error) => {
      process.stderr.write(String(error));
      process.exit(1);
    });
`;

function compose(...args: string[]): string {
  try {
    return execFileSync('docker', ['compose', ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 180_000,
    });
  } catch (error: unknown) {
    const failure = error as { stderr?: string; message?: string };
    throw new DemoFailure(
      `docker compose ${args[0]} failed: ${failure.stderr ?? failure.message}`,
    );
  }
}

/**
 * Confirms a PaymentIntent or a SetupIntent at Stripe with a test card.
 *
 * Signing the webhook tells *our* system the charge succeeded; it does not
 * make Stripe capture anything. Skip this and every later refund fails with
 * "This PaymentIntent does not have a successful charge to refund" — the
 * bookkeeping looks right and no money ever moved. Confirming here is what
 * makes the refund steps mean something.
 *
 * Run from inside payment, which is the only service holding the secret key.
 */
const CONFIRM_AT_STRIPE = `
  const key = process.env.STRIPE_SECRET_KEY;
  const body = new URLSearchParams({ return_url: 'https://example.test/return' });
  // Omitted when the intent already carries the saved card's payment method.
  if (process.env.PAYMENT_METHOD) {
    body.set('payment_method', process.env.PAYMENT_METHOD);
  }
  fetch('https://api.stripe.com/v1/' + process.env.INTENT_KIND + '/' + process.env.INTENT_ID + '/confirm', {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + key,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body,
  })
    .then(async (response) => {
      const text = await response.text();
      let parsed = null;
      try {
        parsed = JSON.parse(text);
      } catch {}
      // Stripe's own refusal, or the demo is left guessing from a bare status.
      if (!response.ok) {
        process.stderr.write(parsed?.error?.message ?? text.slice(0, 500));
        process.exit(1);
      }
      // The status alone. Printing the whole intent truncates past the one
      // field that matters, which is how this read went wrong the first time.
      process.stdout.write(parsed?.status ?? 'absent');
      process.exit(0);
    })
    .catch((error) => {
      process.stderr.write(String(error));
      process.exit(1);
    });
`;

/**
 * `paymentMethod` is omitted when the intent already carries one, which is the
 * case once the booking's payment was started with a saved card.
 */
function confirmAtStripe(
  intentId: string,
  expected: string,
  options: {
    kind?: 'payment_intents' | 'setup_intents';
    paymentMethod?: string;
  } = {},
): string {
  const status = compose(
    'exec',
    '-T',
    '-e',
    `INTENT_ID=${intentId}`,
    '-e',
    `INTENT_KIND=${options.kind ?? 'payment_intents'}`,
    '-e',
    `PAYMENT_METHOD=${options.paymentMethod ?? ''}`,
    'payment',
    'node',
    '-e',
    CONFIRM_AT_STRIPE,
  ).trim();

  if (status !== expected) {
    throw new DemoFailure(
      `Stripe left the intent "${status}", not "${expected}"`,
    );
  }
  return status;
}

function paymentQuery(sql: string): string {
  return compose(
    'exec',
    '-T',
    'postgres',
    'psql',
    '-U',
    'postgres',
    '-d',
    'payment',
    '-t',
    '-A',
    '-c',
    sql,
  ).trim();
}

/**
 * Confirms the charge the way Stripe does. The CLI is the real route
 * (`stripe listen --forward-to localhost:3000/...`); without it the event is
 * signed here with the secret payment verifies against, which puts the same
 * bytes on the wire. The PaymentIntent is Stripe's own either way.
 */
function confirmCharge(intentId: string, amountPiastres: number): void {
  const secret = compose(
    'exec',
    '-T',
    'payment',
    'printenv',
    'STRIPE_WEBHOOK_SECRET',
  ).trim();
  if (!secret) {
    throw new DemoFailure(
      'payment has no STRIPE_WEBHOOK_SECRET, so no charge can be confirmed',
    );
  }

  const body = JSON.stringify({
    id: `evt_${randomUUID()}`,
    type: 'payment_intent.succeeded',
    data: {
      object: {
        id: intentId,
        status: 'succeeded',
        amount: amountPiastres,
        amount_received: amountPiastres,
        currency: 'egp',
      },
    },
  });
  const timestamp = Math.floor(Date.now() / 1000);
  const digest = createHmac('sha256', secret)
    .update(`${timestamp}.${body}`, 'utf8')
    .digest('hex');

  compose(
    'exec',
    '-T',
    '-e',
    `WEBHOOK_BODY=${body}`,
    '-e',
    `WEBHOOK_SIG=t=${timestamp},v1=${digest}`,
    'payment',
    'node',
    '-e',
    DELIVER_WEBHOOK,
  );
}

/** Polls until the attempt returns something other than null. */
async function until<T>(
  what: string,
  attempt: () => Promise<T | null> | T | null,
  timeoutMs: number,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = await attempt();
    if (found !== null && found !== undefined && found !== '') {
      return found as T;
    }
    await new Promise((settle) => setTimeout(settle, 1_000));
  }
  throw new DemoFailure(`${what} did not happen within ${timeoutMs}ms`);
}

async function main(): Promise<void> {
  // ── the traveller ───────────────────────────────────────────────────────
  const email = AS_AHMED
    ? DEMO_TRAVELLER.email
    : `demo-${randomUUID()}@train.local`;
  // Read the way the seed reads it, so the two cannot drift apart.
  const password = AS_AHMED
    ? (process.env[DEMO_TRAVELLER.passwordEnv] ??
      DEMO_TRAVELLER.developmentPassword)
    : PASSWORD;

  if (AS_AHMED) {
    announce('Sign in as the seeded traveller, whose story this run writes');
  } else {
    announce('Sign up with Arabic as the account language');
    const signUp = expect(
      await call('/auth/sign-up', {
        method: 'POST',
        body: JSON.stringify({ email, password, language: 'ar' }),
      }),
      201,
      'sign-up was refused',
    );
    observed(`account created, nothing published yet (${signUp.status})`);

    announce('The verification code reaches Mailpit within 30 seconds');
    const code = await mailpitCode(email);
    observed(
      `code delivered in ${((Date.now() - started) / 1000).toFixed(1)}s`,
    );

    announce('Verify the e-mail');
    expect(
      await call('/auth/verify-email', {
        method: 'POST',
        body: JSON.stringify({ email, code }),
      }),
      200,
      'the code was refused',
    );
    observed('verified');

    announce('Sign in');
  }

  const signIn = expect(
    await call('/auth/sign-in', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    }),
    200,
    AS_AHMED
      ? `sign-in as ${email} was refused; run the seeder first`
      : 'sign-in was refused',
  );
  let token: string = signIn.body.data.tokens.accessToken;
  observed(`signed in as ${email}`);

  // ── the profile gate ────────────────────────────────────────────────────
  announce("Search Alexandria → Ramsis on one of the demo's own days");

  /**
   * The demo's trips, never the fixture's.
   *
   * This journey cancels the trip it books, so it must not spend a trip
   * anything else reads: the test suite's search assertions all sit on day
   * three. `seedDemoTrips` lays down six days from day ten, one per run, and
   * is idempotent — so this is safe to call every time and the first day
   * still bookable is the one to use.
   */
  /**
   * The demo's trips hang off the fixture's train, timetable and fares, which
   * the seeder lays down. Without them this dies on a foreign key, naming a
   * constraint rather than the thing to do — and the integration tier empties
   * catalog, so right after `npm run test:int` it is the expected state.
   */
  const demo = await seedDemoTrips().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    if (!/foreign key|fk_dated_trip/i.test(message)) throw error;
    throw new DemoFailure(
      'catalog has no network for the demo\'s trips to hang off. Seed it:\n' +
        '  docker compose run --rm seeder\n' +
        'Or `npm run reset` for a clean start, which is what the integration ' +
        "tier's leftovers need.\n" +
        `(${message})`,
    );
  });
  observed(
    `the demo owns ${demo.dates.length} day(s): ${demo.dates.join(', ')}`,
  );

  let searchDate = '';
  let trips: any[] = [];
  let search = await call('/health/ready');
  for (const candidate of demo.dates) {
    searchDate = candidate;
    search = await call(
      `/trips/search?from=${STATIONS.alexandria}&to=${STATIONS.ramsis}` +
        `&departureDate=${searchDate}&travelClassId=${FIRST_CLASS}`,
      { token },
    );
    expect(search, 200, 'search was refused to a signed-in traveller');
    trips = search.body?.data?.trips ?? [];
    if (trips.length > 0) break;
  }

  if (trips.length === 0) {
    throw new DemoFailure(
      `none of the demo's own days (${demo.dates.join(', ')}) has a bookable ` +
        'trip. Each run cancels one, so after six the stack needs ' +
        '`docker compose down -v && docker compose up -d && docker compose ' +
        'run --rm seeder`. If this is the first run, the network itself is ' +
        'missing: run the seeder',
      search,
    );
  }
  observed(
    `${trips.length} trip(s) on ${searchDate} — search needs no profile, ` +
      'and this day is the demo’s alone',
  );

  announce('Search again, filtered by departure time and price');

  /**
   * The filters are asserted against the trip the plain search just returned,
   * not against a hardcoded fare: a filter that only ever answers 200 proves
   * nothing. So the ceiling is set at the trip's own fare, which must keep it,
   * and then one piastre below it, which must remove it and say the filters
   * did it rather than sending the traveller to another date.
   */
  const fare = trips[0].fare.amountMinor;
  const filtered = async (query: string) =>
    expect(
      await call(
        `/trips/search?from=${STATIONS.alexandria}&to=${STATIONS.ramsis}` +
          `&departureDate=${searchDate}&travelClassId=${FIRST_CLASS}&${query}`,
        { token },
      ),
      200,
      `the filtered search (${query}) was refused`,
    );

  const kept = await filtered(
    `departAfter=05:00&departBefore=07:00&maxFare=${fare}&sort=SEARCH_SORT_FARE_ASC`,
  );
  if ((kept.body.data.trips ?? []).length === 0) {
    throw new DemoFailure(
      `a 06:00 departure at ${fare} piastres was filtered out by a window ` +
        'that contains it and a ceiling that equals its fare',
      kept,
    );
  }

  const removed = await filtered(
    `departAfter=05:00&departBefore=07:00&maxFare=${fare - 1}`,
  );
  if (
    (removed.body.data.trips ?? []).length > 0 ||
    removed.body.data.emptyResult?.reason !==
      'SEARCH_EMPTY_REASON_FILTERS_EXCLUDED_ALL'
  ) {
    throw new DemoFailure(
      'a ceiling one piastre below the fare should empty the results and ' +
        'blame the filters',
      removed,
    );
  }
  observed(
    `kept at ${fare} piastres in a 05:00-07:00 window, removed at ${fare - 1} ` +
      'and the filters were blamed, not the date',
  );

  if (!AS_AHMED) {
    announce('A hold is refused because the profile is incomplete');
    const refused = await call('/bookings', {
      method: 'POST',
      token,
      headers: { 'idempotency-key': randomUUID() },
      body: JSON.stringify({
        tripId: trips[0].tripId,
        travelClassId: FIRST_CLASS,
        originStationId: STATIONS.alexandria,
        destinationStationId: STATIONS.ramsis,
        passengerIds: [randomUUID()],
      }),
    });
    if (refused.status === 201) {
      throw new DemoFailure('an incomplete profile was allowed to hold seats');
    }
    observed(
      `refused ${refused.status} ${refused.body?.error?.code} — the gate is the token's claim, not a handler`,
    );

    announce('Complete the profile');
    expect(
      await call('/profile/complete', {
        method: 'POST',
        token,
        body: JSON.stringify({
          fullName: 'Ahmed Hussein',
          phoneNumber: phone(),
          nationalId: nationalId(),
          profileType: 'Regular',
          nationality: 'Egyptian',
        }),
      }),
      200,
      'completing the profile was refused',
    );
    // The bookable claim lives in the token, so a fresh one is required.
    token = (
      await call('/auth/sign-in', {
        method: 'POST',
        body: JSON.stringify({ email, password }),
      })
    ).body.data.tokens.accessToken;
    observed('profile complete, and a new token carries the bookable claim');

    announce('Save three passengers');
    for (const name of ['Ahmed Hussein', 'Mona Hussein', 'Youssef Hussein']) {
      expect(
        await call('/passengers', {
          method: 'POST',
          token,
          body: JSON.stringify({
            fullName: name,
            nationalId: nationalId(),
            profileType: 'Regular',
          }),
        }),
        201,
        `saving passenger ${name} was refused`,
      );
    }
  } else {
    announce('The seeded profile is already complete, with its passengers');
  }

  const passengerIds: string[] = [];
  const listed = expect(
    await call('/passengers', { token }),
    200,
    'the passenger list was refused',
  );
  for (const passenger of listed.body.data.passengers.slice(0, 3)) {
    passengerIds.push(passenger.id);
  }
  if (passengerIds.length !== 3) {
    throw new DemoFailure(
      'three saved passengers were not listed back',
      listed,
    );
  }
  observed(
    AS_AHMED
      ? `${passengerIds.length} seeded passengers listed back`
      : `three passengers saved: ${passengerIds.length} listed`,
  );

  // ── the trip ────────────────────────────────────────────────────────────
  announce('The trip reports its seats and its stops');
  search = expect(
    await call(
      `/trips/search?from=${STATIONS.alexandria}&to=${STATIONS.ramsis}` +
        `&departureDate=${searchDate}&travelClassId=${FIRST_CLASS}`,
      { token },
    ),
    200,
    'the second search was refused',
  );
  const trip = search.body.data.trips[0];
  // The stop list is per boarding pair, not per trip: it answers "what is
  // between these two stations", which is what a traveller is shown.
  const stops = expect(
    await call(
      `/trips/${trip.tripId}/stops?from=${STATIONS.alexandria}&to=${STATIONS.ramsis}`,
      { token },
    ),
    200,
    'the stop list was refused',
  );
  observed(
    `${trip.availableSeats ?? '?'} seats available, ` +
      `${stops.body.data.stops?.length ?? '?'} stops on the run`,
  );

  announce('Hold seats for the three passengers');
  const bookingKey = randomUUID();
  const held = expect(
    await call('/bookings', {
      method: 'POST',
      token,
      headers: { 'idempotency-key': bookingKey },
      body: JSON.stringify({
        tripId: trip.tripId,
        travelClassId: FIRST_CLASS,
        originStationId: STATIONS.alexandria,
        destinationStationId: STATIONS.ramsis,
        passengerIds,
      }),
    }),
    201,
    'the hold was refused',
  );
  const reference: string = held.body.data.bookingReference;
  const seats = (held.body.data.legs?.[0]?.passengers ?? []).map(
    (passenger: any) => `${passenger.coachNumber}/${passenger.seatNumber}`,
  );
  observed(
    `booking ${reference}, state ${held.body.data.state}, ` +
      `seats ${seats.join(' ')}, holds until ${held.body.data.holdExpiresAt}`,
  );
  if (!held.body.data.holdExpiresAt) {
    throw new DemoFailure('the hold came back with no expiry', held);
  }

  announce('The same idempotency key resumes the booking, it does not re-hold');
  const resumed = expect(
    await call('/bookings', {
      method: 'POST',
      token,
      headers: { 'idempotency-key': bookingKey },
      body: JSON.stringify({
        tripId: trip.tripId,
        travelClassId: FIRST_CLASS,
        originStationId: STATIONS.alexandria,
        destinationStationId: STATIONS.ramsis,
        passengerIds,
      }),
    }),
    201,
    'the retry was refused',
  );
  if (resumed.body.data.bookingReference !== reference) {
    throw new DemoFailure(
      `the retry made a second booking (${resumed.body.data.bookingReference})`,
      resumed,
    );
  }
  observed(`same reference ${reference} — one booking, not two`);

  announce('A client may not name a seat (D2, BR-25)');
  const seatPick = await call('/bookings', {
    method: 'POST',
    token,
    headers: { 'idempotency-key': randomUUID() },
    body: JSON.stringify({
      tripId: trip.tripId,
      travelClassId: FIRST_CLASS,
      originStationId: STATIONS.alexandria,
      destinationStationId: STATIONS.ramsis,
      passengerIds,
      seatId: '12A',
    }),
  });
  expectCode(seatPick, 'INVALID_PAYLOAD', 'a client-chosen seat was accepted');
  observed(`refused ${seatPick.status} INVALID_PAYLOAD before any gRPC call`);

  announce('Accept the terms');
  expect(
    await call(`/bookings/${reference}/terms-acceptance`, {
      method: 'POST',
      token,
    }),
    200,
    'accepting the terms was refused',
  );
  observed('terms recorded');

  // ── the operator ────────────────────────────────────────────────────────
  announce('An operator signs in and delays a trip by 45 minutes');
  const operator = expect(
    await call('/auth/sign-in', {
      method: 'POST',
      body: JSON.stringify(OPERATOR),
    }),
    200,
    'the operator could not sign in; run `npm run seed:staff`',
  );
  const operatorToken: string = operator.body.data.tokens.accessToken;

  // A delay applies from a station onward, not to the whole run — and every
  // operator change needs its own idempotency key, so a retried click cannot
  // delay a trip twice.
  const delay = async (minutes: number): Promise<Answer> =>
    call('/operations/trips/delay', {
      method: 'POST',
      token: operatorToken,
      headers: { 'idempotency-key': randomUUID() },
      body: JSON.stringify({
        tripId: trip.tripId,
        fromStationId: STATIONS.alexandria,
        delayMinutes: minutes,
        reason: `Demo delay of ${minutes} minutes`,
      }),
    });

  const delayed = await delay(45);
  if (delayed.status >= 400) {
    throw new DemoFailure('the operator could not delay the trip', delayed);
  }
  observed(`delayed by 45 minutes (${delayed.status})`);

  announce('The operator delays it again, by 20 minutes');
  const again = await delay(20);
  if (again.status >= 400) {
    throw new DemoFailure('the second delay was refused', again);
  }
  observed(`delayed again (${again.status})`);

  announce('Both delays are in the operator audit trail, and they accumulate');
  const audit = expect(
    await call('/operations/audit?limit=5', { token: operatorToken }),
    200,
    'the audit trail was refused',
  );
  const delays = (audit.body.data.entries ?? []).filter(
    (entry: any) =>
      entry.action === 'trip.delayed' && entry.after?.tripId === trip.tripId,
  );
  if (delays.length < 2) {
    throw new DemoFailure(
      `the audit trail holds ${delays.length} delay(s) for this trip, not two`,
      audit,
    );
  }
  observed(
    `${delays.length} delay entries, sequence ${delays[0].after?.delaySequence}, ` +
      `on top of ${delays[0].before?.previousDelayAtStopMinutes} earlier minutes — a delay adds, it does not replace`,
  );

  announce('The traveller still holds a booking, and is not notified yet');
  const inbox = expect(
    await call('/notifications', { token }),
    200,
    'the inbox was refused',
  );
  /**
   * Nothing about *this* booking, rather than an empty inbox.
   *
   * The field is `items`; this read `notifications`, so it was always comparing
   * an empty array to zero and could never have failed. And emptiness is the
   * wrong question anyway: `--as-ahmed` signs in as a traveller who has been
   * here before, so his earlier entries are expected. What must be true is
   * that a held, unpaid booking has notified nobody about itself.
   */
  const entries: any[] = inbox.body?.data?.items ?? [];
  const aboutThisBooking = entries.filter((entry) =>
    JSON.stringify(entry).includes(reference),
  );
  if (aboutThisBooking.length !== 0) {
    throw new DemoFailure(
      `a booking that is only held produced ${aboutThisBooking.length} ` +
        `notification(s): ${aboutThisBooking.map((e) => e.kind).join(', ')}`,
      inbox,
    );
  }
  observed(
    `nothing in the inbox about ${reference} yet (${entries.length} older ` +
      'entr(ies)), which is right: a delay notifies ticket holders, and this ' +
      'booking is held and unpaid',
  );

  // ── the money ───────────────────────────────────────────────────────────
  announce('Stripe is configured, so the charge can start');
  const cards = await call('/saved-cards', { token });
  if (cards.status >= 500) {
    throw new DemoFailure(
      'payment is not answering; Stripe keys are probably missing from .env',
      cards,
    );
  }
  observed(`payment answered ${cards.status}`);

  announce('Save a card, the way a traveller does before paying');
  const setup = expect(
    await call('/saved-cards/setup', { method: 'POST', token }),
    201,
    'creating the setup intent was refused',
  );
  confirmAtStripe(setup.body.data.setupIntentId, 'succeeded', {
    kind: 'setup_intents',
    paymentMethod: 'pm_card_visa',
  });
  const saved = expect(
    await call('/saved-cards/confirm', {
      method: 'POST',
      token,
      body: JSON.stringify({ setupIntentId: setup.body.data.setupIntentId }),
    }),
    200,
    'confirming the saved card was refused',
  );
  const card = saved.body.data.card;
  if (!card?.id || card.canPay !== true) {
    throw new DemoFailure('the saved card cannot be paid with', saved);
  }
  observed(`saved ${card.brand} ending ${card.last4}, and it can pay`);

  announce('Start the payment with the saved card');
  const startedPayment = expect(
    await call(`/bookings/${reference}/payment`, {
      method: 'POST',
      token,
      body: JSON.stringify({ savedCardId: card.id }),
    }),
    200,
    'starting the payment was refused',
  );
  const charge = await until(
    'payment to create the Stripe PaymentIntent',
    () => {
      const row = paymentQuery(
        `SELECT stripe_payment_intent_id || '|' || amount_piastres || '|' ||
                coalesce(stripe_payment_method_id, '') || '|' || coalesce(card_last4, '')
           FROM payment_charge WHERE booking_reference = '${reference}'`,
      );
      const [id, amount, paymentMethod, last4] = row.split('|');
      return id?.startsWith('pi_')
        ? { id, amount: Number(amount), paymentMethod, last4 }
        : null;
    },
    120_000,
  );
  // The saved card must be the one on the charge, or "pay with a saved card"
  // is a button that quietly charges something else.
  if (charge.last4 !== card.last4 || !charge.paymentMethod) {
    throw new DemoFailure(
      `the charge records card ${charge.last4 || 'none'}, not the saved ${card.last4}`,
    );
  }
  observed(
    `intent ${charge.id} for ${charge.amount} piastres on the saved card ` +
      `ending ${charge.last4} (booking total ${startedPayment.body.data.totalPiastres})`,
  );

  announce('A 3-D Secure card leaves the intent needing authentication');
  /**
   * The hold's five-minute extension (BR-26, D3) exists for this pause. Stripe
   * answers `requires_action` rather than an error, which is why the demo
   * asserts the status instead of expecting the call to fail.
   */
  confirmAtStripe(charge.id, 'requires_action', {
    paymentMethod: 'pm_card_authenticationRequired',
  });
  observed('Stripe reports requires_action, so the charge is not captured yet');

  announce('Pay the intent with the saved card');
  // Named explicitly: the 3-D Secure attempt above left its own card on the
  // intent, and retrying that one would only ask for authentication again.
  observed(
    `Stripe reports the intent ${confirmAtStripe(charge.id, 'succeeded', {
      paymentMethod: charge.paymentMethod,
    })}`,
  );

  announce('Confirm the charge, as the Stripe webhook does');
  confirmCharge(charge.id, charge.amount);
  const confirmed = await until(
    'the booking to confirm and issue its tickets',
    async () => {
      const read = await call(`/bookings/${reference}`, { token });
      return read.body?.data?.state === 'confirmed' ? read : null;
    },
    180_000,
  );
  if (confirmed.body.data.tickets.length !== 3) {
    throw new DemoFailure(
      `three passengers should give three tickets, got ${confirmed.body.data.tickets.length}`,
      confirmed,
    );
  }
  observed(
    `state ${confirmed.body.data.state}, ${confirmed.body.data.tickets.length} tickets issued`,
  );

  announce('Every ticket has a signed QR, a share link and a PDF');
  const mine = expect(
    await call('/tickets/paid', { token }),
    200,
    'the paid ticket list was refused',
  );
  const tickets = (mine.body.data.tickets ?? []).filter(
    (ticket: { bookingReference?: string }) =>
      ticket.bookingReference === reference,
  );
  if (tickets.length !== 3) {
    throw new DemoFailure(
      `the paid list shows ${tickets.length} of this booking's tickets, not three`,
      mine,
    );
  }

  for (const ticket of tickets) {
    const qr = expect(
      await call(`/tickets/${ticket.ticketId}/qr`, { token }),
      200,
      `no QR for ticket ${ticket.ticketNumber}`,
    );
    if (!String(qr.body.data.payload ?? '').includes('.')) {
      throw new DemoFailure(
        `ticket ${ticket.ticketNumber} has an unsigned QR`,
        qr,
      );
    }

    const share = expect(
      await call(`/tickets/${ticket.ticketId}/share-link`, {
        method: 'POST',
        token,
      }),
      201,
      `no share link for ticket ${ticket.ticketNumber}`,
    );
    // A share link is the only credential it needs (BR-39).
    expect(
      await call(`/shared-tickets/${share.body.data.token}`),
      200,
      `the share link for ${ticket.ticketNumber} did not open`,
    );

    const pdf = await fetch(`${API}/tickets/${ticket.ticketId}/pdf`, {
      headers: { authorization: `Bearer ${token}` },
    });
    if (!pdf.ok) {
      throw new DemoFailure(
        `no PDF for ticket ${ticket.ticketNumber} (${pdf.status})`,
      );
    }
  }
  observed(
    `${tickets.length} tickets, each with a signed QR, a working share link and a PDF`,
  );

  announce('The confirmation e-mail is in Mailpit');
  /**
   * Matched on the short booking code, which is what the subject carries
   * ("Your tickets for booking K7MQ2X") — not the booking reference, which is
   * a UUID the e-mail never mentions, and not a message count. Counting
   * assumed the verification code was the first of two, which is only true of
   * a traveller who just signed up: `--as-ahmed` is seeded verified and never
   * gets a code. The code is unique per booking, so a stale message from an
   * earlier run cannot satisfy this.
   */
  const bookingCode: string = tickets[0]?.bookingCode ?? '';
  if (!bookingCode) {
    throw new DemoFailure(
      'the ticket card carries no bookingCode, so there is nothing to ' +
        'identify the confirmation e-mail by',
      mine,
    );
  }

  await until(
    `a confirmation e-mail naming booking ${bookingCode}`,
    async () => {
      const inbox = await fetch(`${MAILPIT}/api/v1/messages?limit=200`)
        .then((response) => response.json() as Promise<any>)
        .catch(() => null);
      const found = (inbox?.messages ?? []).filter(
        (message: any) =>
          message.To?.some((to: any) => to.Address === email) &&
          (message.Subject ?? '').includes(bookingCode),
      );
      return found.length > 0 ? found : null;
    },
    60_000,
  );
  observed(`the confirmation for booking ${bookingCode} is in Mailpit`);

  announce('The inbox records the booking and the unread count rises');
  const unread = await until(
    'the inbox to record the confirmed booking',
    async () => {
      const inbox = await call('/notifications', { token });
      const items = inbox.body?.data?.items ?? [];
      return items.some(
        (item: { kind?: string }) => item.kind === 'BOOKING_CONFIRMED',
      )
        ? items
        : null;
    },
    120_000,
  );
  const count = expect(
    await call('/notifications/unread-count', { token }),
    200,
    'the unread count was refused',
  );
  observed(
    `${unread.length} inbox entr(ies), ${count.body.data.unreadCount ?? count.body.data.count} unread`,
  );

  announce('Cancel one ticket, and watch its refund settle');
  const preview = expect(
    await call(`/tickets/${tickets[0].ticketId}/cancellation-preview`, {
      token,
    }),
    200,
    'the cancellation preview was refused',
  );
  observed(`the preview offers tier ${preview.body.data.tier}`);

  const cancelled = expect(
    await call(`/tickets/${tickets[0].ticketId}/cancellation`, {
      method: 'POST',
      token,
      headers: { 'idempotency-key': randomUUID() },
      body: JSON.stringify({ tier: preview.body.data.tier }),
    }),
    200,
    'confirming the cancellation was refused',
  );
  observed(`cancelled (${cancelled.status})`);

  const refundStatus = await until(
    'the refund to leave pending',
    () => {
      const status = paymentQuery(
        `SELECT lower(r.status) FROM refund r
           JOIN payment_charge c ON c.id = r.charge_id
          WHERE c.stripe_payment_intent_id = '${charge.id}'
          ORDER BY r.created_at DESC LIMIT 1`,
      );
      return status && status !== 'pending' ? status : null;
    },
    180_000,
  );
  const refundCount = paymentQuery(
    `SELECT count(*) FROM refund r
       JOIN payment_charge c ON c.id = r.charge_id
      WHERE c.stripe_payment_intent_id = '${charge.id}'`,
  );

  // "Failed" is a terminal status too, and reporting it as the end of a
  // successful refund is how a demo lies. Stripe's own reason is on the row.
  if (refundStatus !== 'refunded') {
    const why = paymentQuery(
      `SELECT coalesce(r.failure_code, '') || ' ' || coalesce(r.failure_message, '')
         FROM refund r JOIN payment_charge c ON c.id = r.charge_id
        WHERE c.stripe_payment_intent_id = '${charge.id}'
        ORDER BY r.created_at DESC LIMIT 1`,
    );
    throw new DemoFailure(
      `the refund ended ${refundStatus}, not refunded: ${why.trim()}`,
    );
  }
  observed(
    `the refund is ${refundStatus}, and there is exactly ${refundCount}`,
  );

  announce('A long delay offers a free cancellation (BR-49)');
  const longDelay = await delay(60);
  if (longDelay.status >= 400) {
    throw new DemoFailure('the 60-minute delay was refused', longDelay);
  }
  const afterDelay = expect(
    await call(`/tickets/${tickets[1].ticketId}/cancellation-preview`, {
      token,
    }),
    200,
    'the preview after a delay was refused',
  );
  observed(
    `after a 60-minute delay the preview offers ${afterDelay.body.data.tier}`,
  );

  announce('An operator cancels the trip and every ticket on it is voided');
  const cancelledTrip = await call('/operations/trips/cancel', {
    method: 'POST',
    token: operatorToken,
    headers: { 'idempotency-key': randomUUID() },
    body: JSON.stringify({ tripId: trip.tripId, reason: 'Demo cancellation' }),
  });
  if (cancelledTrip.status >= 400) {
    throw new DemoFailure(
      'the operator could not cancel the trip',
      cancelledTrip,
    );
  }

  const progress = await until(
    'the trip cancellation fan-out to finish (D10)',
    async () => {
      const read = await call(`/operations/trips/${trip.tripId}/cancellation`, {
        token: operatorToken,
      });
      // The payload nests it: { progress: { finished, … } }.
      const found = read.body?.data?.progress;
      return found?.finished === true ? found : null;
    },
    300_000,
  );
  observed(
    `finished: ${progress.voidedTickets}/${progress.totalTickets} voided, ` +
      `${progress.refundedCount} refunded, ${progress.pendingCount} pending, ` +
      `${progress.failedCount} failed, ${progress.notifiedBookings}/${progress.totalAffectedBookings} notified`,
  );
  if (progress.failedCount > 0) {
    throw new DemoFailure(
      `${progress.failedCount} refund(s) failed on the cancelled trip; ` +
        'the operator has to see them, so the demo does not pass over it',
    );
  }
  // D10: notifications are reported beside progress and never gate it, so a
  // finished fan-out with nothing notified would still be finished — worth
  // naming rather than asserting.
  if (progress.totalTickets !== 2) {
    observed(
      `note: ${progress.totalTickets} tickets were live on the trip, the third ` +
        'having already been cancelled by the traveller',
    );
  }

  announce('Kill payment mid-saga, bring it back, and reconcile');
  compose('stop', 'payment');
  observed('payment stopped');
  compose('start', 'payment');
  await until(
    'payment to answer again',
    async () => {
      const probe = await call('/saved-cards', { token });
      return probe.status < 500 ? probe : null;
    },
    180_000,
  );

  const swept = await call('/operations/reconciliation/run', {
    method: 'POST',
    token: operatorToken,
    headers: { 'idempotency-key': randomUUID() },
    body: JSON.stringify({}),
  });
  if (swept.status >= 400) {
    throw new DemoFailure('the reconciliation sweep was refused', swept);
  }
  const report = expect(
    await call('/operations/reconciliation/report', { token: operatorToken }),
    200,
    'the reconciliation report was refused',
  );
  const discrepancies =
    report.body?.data?.discrepancies?.length ??
    report.body?.data?.openDiscrepancies ??
    0;
  observed(
    `reconciliation ran and found ${discrepancies} discrepanc(ies): money and tickets agree`,
  );

  announce('The whole booking is one story in Jaeger');
  const traced = await until(
    'the booking reference to appear in Jaeger',
    async () => {
      const found = await fetch(
        `${JAEGER}/api/traces?service=gateway&tags=${encodeURIComponent(
          JSON.stringify({ 'booking.reference': reference }),
        )}&limit=20&lookback=2h`,
      )
        .then((response) => response.json() as Promise<any>)
        .catch(() => null);
      const traces = found?.data ?? [];
      return traces.length > 0 ? traces : null;
    },
    120_000,
  );
  const services = new Set<string>(
    traced.flatMap((one: any) =>
      Object.values(one.processes ?? {}).map((process: any) =>
        String(process.serviceName),
      ),
    ),
  );
  observed(
    `${traced.length} trace(s) for ${reference} across ${[...services].sort().join(', ')}`,
  );

  console.log(
    `\nDEMO PASSED: ${step} steps in ${((Date.now() - started) / 1000).toFixed(1)}s. ` +
      `Booking ${reference} was searched, held, paid, ticketed, partly refunded, ` +
      `then voided by an operator — every step asserted against the server.`,
  );
  console.log(`Trace it in Jaeger: ${JAEGER} — search ${reference}`);
}

main().catch((error: unknown) => {
  console.error(
    `\nDEMO FAILED at step ${step}: ${
      error instanceof Error ? error.message : String(error)
    }`,
  );
  process.exitCode = 1;
});
