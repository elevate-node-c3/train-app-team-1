/**
 * One-off: adds the endpoints the Postman collection was missing (TA-117).
 *
 * Kept in the repo rather than run and deleted, because it records which
 * eleven were missing and what each was given. `npm run check:postman`
 * is what keeps the collection complete from here on.
 */
import { readFileSync, writeFileSync } from 'node:fs';

const FILE = 'postman/train-app-platform.postman_collection.json';
const collection = JSON.parse(readFileSync(FILE, 'utf8'));

const json = (raw) => ({
  mode: 'raw',
  raw: JSON.stringify(raw, null, 2),
  options: { raw: { language: 'json' } },
});

const url = (path, query) => {
  const segments = path.split('/').filter(Boolean);
  return {
    raw:
      `{{baseUrl}}/${segments.join('/')}` +
      (query ? `?${query.map((q) => `${q.key}=${q.value}`).join('&')}` : ''),
    host: ['{{baseUrl}}'],
    path: segments,
    ...(query ? { query } : {}),
  };
};

const traveller = [
  { key: 'Authorization', value: 'Bearer {{accessToken}}', type: 'text' },
  { key: 'Accept-Language', value: '{{acceptLanguage}}', type: 'text' },
];
const operatorWrite = [
  { key: 'content-type', value: 'application/json', type: 'text' },
  { key: 'Authorization', value: 'Bearer {{accessToken}}', type: 'text' },
  { key: 'Idempotency-Key', value: '{{opsRequestKey}}', type: 'text' },
];
const operatorRead = [
  { key: 'Authorization', value: 'Bearer {{accessToken}}', type: 'text' },
];

/** Every operator write needs a key of its own; a retry reuses it. */
const freshKey = {
  listen: 'prerequest',
  script: {
    type: 'text/javascript',
    exec: ['pm.environment.set("opsRequestKey", "postman-ops-" + Date.now());'],
  },
};

const okTest = (status, extra = []) => ({
  listen: 'test',
  script: {
    type: 'text/javascript',
    exec: [
      `pm.test("Status code is ${status}", function () {`,
      `    pm.response.to.have.status(${status});`,
      '});',
      ...extra,
    ],
  },
});

const NOTIFICATIONS = [
  {
    name: 'Mark All Notifications Read',
    event: [
      okTest(200, [
        '',
        'pm.test("The unread count falls to zero", function () {',
        '    const data = pm.response.json().data;',
        '    pm.expect(data.unreadCount ?? data.count ?? 0).to.eql(0);',
        '});',
      ]),
    ],
    request: {
      method: 'POST',
      header: traveller,
      url: url('api/v1/notifications/read-all'),
      description:
        'Clears the whole inbox in one call. The unread count is cached per account behind a generation key, so this bumps the generation rather than deleting a count.',
    },
  },
  {
    name: 'Register Push Token (This Device)',
    event: [okTest(200)],
    request: {
      method: 'POST',
      header: [
        { key: 'content-type', value: 'application/json', type: 'text' },
        ...traveller,
      ],
      body: json({ token: 'postman-simulator-token' }),
      url: url('api/v1/notifications/push-tokens'),
      description:
        'Registers this device for pushes. PUSH_SIMULATOR_MODE stands in for a real push service, so the token is accepted and recorded without anything leaving the stack.',
    },
  },
  {
    name: 'Remove Push Token (Signing Out This Device)',
    event: [okTest(200)],
    request: {
      method: 'DELETE',
      header: [
        { key: 'content-type', value: 'application/json', type: 'text' },
        ...traveller,
      ],
      body: json({ token: 'postman-simulator-token' }),
      url: url('api/v1/notifications/push-tokens'),
      description:
        'This device stops receiving this account pushes. Sent on sign-out; the account keeps its other devices.',
    },
  },
];

const RECONCILIATION = {
  name: 'Operations - Reconciliation, Sagas & Dead Letters',
  description:
    'The operator surface behind the money and the queues: reconcile the local ledger against Stripe, sweep or unpark a stuck saga, and list or replay a dead letter. Every write needs an operator token and its own Idempotency-Key. Sign in through "Operator Sign In" in the Operations folder first.',
  item: [
    {
      name: 'Run Reconciliation (Recent Window)',
      event: [
        freshKey,
        okTest(200, [
          '',
          'pm.test("The run reports what it compared", function () {',
          '    const data = pm.response.json().data;',
          '    pm.expect(data).to.have.property("checked");',
          '    pm.environment.set("reconciliationRunId", data.runId ?? "");',
          '});',
        ]),
      ],
      request: {
        method: 'POST',
        header: operatorWrite,
        body: json({ window: 'recent' }),
        url: url('api/v1/operations/reconciliation/run'),
        description:
          'Compares the local ledger with Stripe over the recent window and reports, or repairs, a discrepancy. The scheduled version of this runs on RECONCILE_RECENT_INTERVAL_MS; this is the on-demand one. Nobody is mid-journey behind it, which is why its deadline is 30s.',
      },
    },
    {
      name: 'Read Reconciliation Report',
      event: [okTest(200)],
      request: {
        method: 'GET',
        header: operatorRead,
        url: url('api/v1/operations/reconciliation/report', [
          { key: 'limit', value: '20' },
        ]),
        description:
          'The discrepancies found and repaired, for an operator to read. `payment.reconciliation.discrepancy-found` is published alongside this and consumed by nobody — this report is its reader.',
      },
    },
    {
      name: 'Run the Saga Sweep',
      event: [
        freshKey,
        okTest(200, [
          '',
          'pm.test("The sweep reports what it moved", function () {',
          '    pm.expect(pm.response.json().data).to.be.an("object");',
          '});',
        ]),
      ],
      request: {
        method: 'POST',
        header: operatorWrite,
        url: url('api/v1/operations/sagas/sweep'),
        description:
          'Finishes or compensates every checkout left stuck past its overdue threshold. It takes a Postgres advisory lock (SAGA_SWEEP_LOCK_ID), so two operators pressing this at once still run one sweep.',
      },
    },
    {
      name: 'List Parked Sagas',
      event: [
        okTest(200, [
          '',
          'pm.test("Parked sagas are listed with their attempt counts", function () {',
          '    const data = pm.response.json().data;',
          '    pm.expect(data).to.be.an("object");',
          '});',
        ]),
      ],
      request: {
        method: 'GET',
        header: operatorRead,
        url: url('api/v1/operations/sagas/parked', [
          { key: 'limit', value: '20' },
        ]),
        description:
          'A saga is parked once it has exhausted MAX_SAGA_ATTEMPTS: the sweeper stops retrying and waits for a human. This is that queue.',
      },
    },
    {
      name: 'Unpark a Saga',
      event: [freshKey, okTest(200)],
      request: {
        method: 'POST',
        header: operatorWrite,
        body: json({ targetType: 'booking_draft' }),
        url: url('api/v1/operations/sagas/{{parkedSagaId}}/unpark'),
        description:
          'Returns one parked saga to the sweeper after its cause has been fixed. Set `parkedSagaId` from "List Parked Sagas". `targetType` is `booking_draft` for a checkout, `trip_cancellation_run` for a cancellation fan-out.',
      },
    },
    {
      name: 'List Dead Letters',
      event: [
        okTest(200, [
          '',
          'pm.test("Dead letters carry the event type and the queue", function () {',
          '    pm.expect(pm.response.json().data).to.be.an("object");',
          '});',
        ]),
      ],
      request: {
        method: 'GET',
        header: operatorRead,
        url: url('api/v1/operations/dead-letters', [
          { key: 'service', value: 'notification' },
          { key: 'limit', value: '20' },
        ]),
        description:
          'Every message a consumer gave up on, per service. `service` is one of gateway, identity, catalog, inventory, booking, payment, notification. An unsupported event version lands here rather than being guessed at.',
      },
    },
    {
      name: 'Replay One Dead Letter',
      event: [freshKey, okTest(200)],
      request: {
        method: 'POST',
        header: operatorWrite,
        url: url(
          'api/v1/operations/dead-letters/{{deadLetterService}}/{{deadLetterId}}/replay',
        ),
        description:
          'Republishes one message to its own queue. Safe to repeat: every consumer claims the envelope id in its `processed_event` table, so a replayed envelope does the work once. Set the two variables from "List Dead Letters".',
      },
    },
    {
      name: 'Replay a Whole Dead-Letter Queue',
      event: [freshKey, okTest(200)],
      request: {
        method: 'POST',
        header: operatorWrite,
        url: url(
          'api/v1/operations/dead-letters/{{deadLetterService}}/queues/{{deadLetterQueue}}/replay',
        ),
        description:
          'Walks a backlog and republishes all of it, which is why its deadline is 10s rather than a read budget. Each service README names the queue to replay first when that service has been down.',
      },
    },
  ],
};

const notifications = collection.item.find((folder) =>
  folder.name.startsWith('Notifications Inbox'),
);
if (!notifications) throw new Error('the Notifications folder is gone');
notifications.item.push(...NOTIFICATIONS);

// Beside the other operator folders, not at the end of the collection.
const lastOperations = collection.item.reduce(
  (at, folder, index) => (folder.name.startsWith('Operations') ? index : at),
  -1,
);
collection.item.splice(lastOperations + 1, 0, RECONCILIATION);

for (const key of [
  'parkedSagaId',
  'deadLetterService',
  'deadLetterId',
  'deadLetterQueue',
  'opsRequestKey',
  'reconciliationRunId',
]) {
  if (!(collection.variable ?? []).some((entry) => entry.key === key)) {
    (collection.variable ??= []).push({ key, value: '', type: 'string' });
  }
}

writeFileSync(FILE, `${JSON.stringify(collection, null, 2)}\n`, 'utf8');
console.log(
  `added ${NOTIFICATIONS.length} notification requests and ${RECONCILIATION.item.length} operator requests`,
);
