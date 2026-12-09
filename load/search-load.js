/**
 * TA-117 search under load: a realistic mix of routes and dates through
 * `/trips/search`, at a steady arrival rate.
 *
 * Most traffic goes to a few popular routes and a few near dates, because that
 * is what makes the cache worth having; a long tail of rarer pairs keeps the
 * hit rate honest. The hit rate itself is not measured here — k6 cannot see
 * inside catalog — it is read from Redis afterwards by `npm run load:cache`.
 *
 * Run it a second time with Redis stopped (`docker compose stop redis`): the
 * run must still pass, only slower, which is §2.3 rule 7.
 */
import http from 'k6/http';
import { check } from 'k6';
import { Counter } from 'k6/metrics';

const GATEWAY_URL = __ENV.GATEWAY_URL || 'http://localhost:3000';
const API = `${GATEWAY_URL}/api/v1`;
const TRAVELLERS = JSON.parse(open('./travellers.json'));

const STATIONS = {
  alexandria: '00000003-0000-4000-8000-000000000001',
  tanta: '00000003-0000-4000-8000-000000000002',
  banha: '00000003-0000-4000-8000-000000000003',
  ramsis: '00000003-0000-4000-8000-000000000004',
  giza: '00000003-0000-4000-8000-000000000005',
  assiut: '00000003-0000-4000-8000-000000000006',
  aswan: '00000003-0000-4000-8000-000000000007',
};
const FIRST_CLASS = '00000005-0000-4000-8000-000000000001';
const SECOND_CLASS = '00000005-0000-4000-8000-000000000002';

/**
 * The weight is how many slots a route takes in the draw, so the three busy
 * routes carry most of the traffic and the tail is genuinely rare.
 */
const ROUTES = [
  { from: STATIONS.alexandria, to: STATIONS.ramsis, weight: 20 },
  { from: STATIONS.ramsis, to: STATIONS.aswan, weight: 12 },
  { from: STATIONS.ramsis, to: STATIONS.assiut, weight: 8 },
  { from: STATIONS.tanta, to: STATIONS.giza, weight: 3 },
  { from: STATIONS.banha, to: STATIONS.aswan, weight: 2 },
  { from: STATIONS.alexandria, to: STATIONS.assiut, weight: 1 },
  { from: STATIONS.giza, to: STATIONS.aswan, weight: 1 },
];

const DRAW = ROUTES.flatMap((route) =>
  new Array(route.weight).fill({ from: route.from, to: route.to }),
);

const emptyResults = new Counter('search_empty_results');
const refused = new Counter('search_refused');

export const options = {
  scenarios: {
    steady: {
      executor: 'constant-arrival-rate',
      rate: Number(__ENV.LOAD_SEARCH_RPS || 50),
      timeUnit: '1s',
      duration: __ENV.LOAD_SEARCH_DURATION || '2m',
      preAllocatedVUs: 50,
      maxVUs: 200,
    },
  },
  thresholds: {
    // Slower with Redis down is fine; refused is not. See load/targets.md.
    search_refused: ['count==0'],
    http_req_failed: ['rate<0.01'],
    http_req_duration: ['p(95)<800', 'p(99)<1500'],
  },
};

/** Dates cluster near the front of the booking window, as real traffic does. */
function departureDate(index) {
  const offsets = [3, 3, 3, 2, 4, 5, 7, 10];
  const days = offsets[index % offsets.length];
  return new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
}

export default function () {
  const traveller = TRAVELLERS[__ITER % TRAVELLERS.length];
  const route = DRAW[(__VU * 7 + __ITER) % DRAW.length];
  const travelClassId = __ITER % 4 === 0 ? SECOND_CLASS : FIRST_CLASS;

  const response = http.get(
    `${API}/trips/search?from=${route.from}&to=${route.to}` +
      `&departureDate=${departureDate(__ITER)}&travelClassId=${travelClassId}`,
    {
      headers: {
        'accept-language': 'en',
        authorization: `Bearer ${traveller.accessToken}`,
      },
      tags: { route: `${route.from.slice(-2)}-${route.to.slice(-2)}` },
    },
  );

  if (response.status !== 200) {
    refused.add(1, { status: String(response.status) });
    // Tags do not reach the summary unless a threshold names them. 401 here
    // means the tokens aged out mid-run: they live 15 minutes, so re-run
    // `npm run load:provision` before a long run.
    if (__ITER % 500 === 0) {
      const body = response.json();
      console.warn(
        `search refused ${response.status} ${(body && body.error && body.error.code) || '?'}`,
      );
    }
  } else {
    const body = response.json();
    const trips = (body && body.data && body.data.trips) || [];
    // An empty result is a valid answer, but a run that is all empty is not a
    // search load test, so the count belongs in the report.
    if (trips.length === 0) emptyResults.add(1);
  }

  check(response, { 'search answered': () => response.status === 200 });
}
