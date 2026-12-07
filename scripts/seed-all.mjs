// Clears the trip state it owns, then seeds. Running it again gives trips that
// are new, not trips that were skipped because they already existed.
// Separate processes let each seed use its own DATABASE_URL.

import { spawn } from 'node:child_process';

const ADMIN_USER = process.env.POSTGRES_USER ?? 'postgres';
const ADMIN_PASSWORD = process.env.POSTGRES_PASSWORD ?? 'postgres';
const HOST = process.env.POSTGRES_HOST ?? 'postgres';
const PORT = process.env.POSTGRES_PORT ?? '5432';

/** Admin access lets the seeder reach every service database. */
function adminUrl(database) {
  const user = encodeURIComponent(ADMIN_USER);
  const password = encodeURIComponent(ADMIN_PASSWORD);
  return `postgres://${user}:${password}@${HOST}:${PORT}/${database}`;
}

// Seed staff and the network before dependent data.
const SEEDS = [
  {
    name: 'identity: staff accounts',
    database: 'identity',
    script: 'dist/apps/identity/src/database/seeds/staff-accounts.seed.js',
  },
  {
    name: 'identity: demo traveller and saved passengers',
    database: 'identity',
    script: 'dist/apps/identity/src/database/seeds/demo-traveller.seed.js',
  },
  {
    name: 'catalog: network, timetable and generated trips',
    database: 'catalog',
    script: 'dist/apps/catalog/src/database/seeds/catalog.seed.js',
  },
  {
    name: "catalog: trips on today's dates",
    database: 'catalog',
    script: 'dist/apps/catalog/src/database/seeds/today-trips.seed.js',
  },
];

/**
 * Wait for service migrations so tables belong to the service, not the admin.
 */
async function waitForMigrations(database) {
  const deadline = Date.now() + 120_000;
  let lastError = 'no applied migrations';

  while (Date.now() < deadline) {
    try {
      const { rows } = await query(
        database,
        'SELECT count(*)::int AS applied FROM migrations',
      );
      if (rows[0].applied > 0) return;
    } catch (error) {
      lastError = error.message;
    }
    await new Promise((settle) => setTimeout(settle, 1000));
  }

  throw new Error(
    `${database} is not migrated after 120s (${lastError}); start the ${database} service first`,
  );
}

async function query(database, sql) {
  const { default: pg } = await import('pg');
  const client = new pg.Client({
    connectionString: adminUrl(database),
    connectionTimeoutMillis: 5000,
  });

  await client.connect();
  try {
    return await client.query(sql);
  } finally {
    await client.end();
  }
}

function run({ name, database, script }) {
  return new Promise((resolve, reject) => {
    console.log(`\nseed-all: ${name}`);

    const child = spawn('node', [script], {
      stdio: 'inherit',
      env: {
        ...process.env,
        DATABASE_URL: adminUrl(database),
        // Services run these jobs; seeds must not.
        OUTBOX_RELAY_ENABLED: 'false',
        TRIP_GENERATION_ENABLED: 'false',
      },
    });

    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${name} exited with ${code}`));
    });
  });
}


/**
 * Tables emptied before seeding, children before parents.
 *
 * The seeds themselves skip rows that already exist, so without this a trip an
 * operator cancelled stays cancelled and a delayed one keeps its delay — the
 * data is there, just spent.
 *
 * Both copies go, not only catalog's. A trip reaches inventory as an event
 * keyed on the trip id; inventory builds seats only when its apply returns
 * `created`, and the seed's event ids are fixed. So a trip id inventory
 * already holds comes back skipped, with its old seats and its closed flag,
 * and the republished event is recognised by `processed_event` before it is
 * even read. Clear catalog alone and catalog offers a fresh trip whose seats
 * are still closed — the one state worse than stale.
 *
 * Left alone on purpose:
 * - the network (stations, trains, timetables, fares): nothing spends it, and
 *   re-seeding it is idempotent;
 * - accounts: a reviewer's traveller survives a re-seed;
 * - bookings, tickets and refunds: deleting someone's ticket or a refund
 *   record to tidy up a fixture is not a trade a seed script gets to make.
 */
const CLEARED = [
  { database: 'catalog', tables: ['trip_stop', 'dated_trip', 'outbox_event'] },
  {
    database: 'inventory',
    tables: [
      'seat_hold_assignment',
      'seat_hold_leg',
      'seat_hold_passenger',
      'seat_hold_group',
      'seat_hold_owner_guard',
      'seat_occupation',
      'trip_seat',
      'trip_coach',
      'trip_stop',
      'inventory_trip',
      'processed_event',
      'outbox_event',
    ],
  },
];

/**
 * Deletes rather than truncates, so foreign keys decide the order rather than
 * CASCADE taking the network with it. A table the migrations have not created
 * yet is nothing to clear, and is not waited for either: on a first `up`,
 * inventory may not have migrated, and seeding should not stall for it.
 */
async function clearSeedData() {
  for (const { database, tables } of CLEARED) {
    const cleared = [];

    for (const table of tables) {
      try {
        const { rowCount } = await query(database, `DELETE FROM "${table}"`);
        if (rowCount > 0) cleared.push(`${table} ${rowCount}`);
      } catch (error) {
        if (!/does not exist/i.test(error.message)) throw error;
      }
    }

    console.log(
      cleared.length > 0
        ? `seed-all: cleared ${database} — ${cleared.join(', ')}`
        : `seed-all: ${database} had nothing to clear`,
    );
  }
}

async function main() {
  const waitedFor = new Set();

  await clearSeedData();

  for (const seed of SEEDS) {
    if (!waitedFor.has(seed.database)) {
      await waitForMigrations(seed.database);
      waitedFor.add(seed.database);
    }
    await run(seed);
  }

  console.log('\nseed-all: done. Every trip is new.');
}

main().catch((error) => {
  console.error(`\nseed-all: ${error.message}`);
  process.exitCode = 1;
});
