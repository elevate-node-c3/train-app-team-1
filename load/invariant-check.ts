/**
 * The seat guarantee, checked against inventory's database rather than its API
 * (TA-117): no seat may be held or sold twice on overlapping segments.
 *
 * `excl_seat_occupation_overlap` already enforces this inside Postgres, so a
 * finding here means either the constraint was dropped or `released_at` is
 * being written when the seat is still really taken. The check is independent
 * of that constraint on purpose — it reads the rows and compares them itself.
 *
 * It also reports how many live occupations it looked at: a check that passes
 * over an empty table proves nothing, so a run with no contention fails.
 */
import pg from 'pg';

const DATABASE_URL =
  process.env.INVENTORY_TEST_DATABASE_URL ??
  `postgres://inventory:${process.env.INVENTORY_DB_PASSWORD ?? 'inventory_dev'}@127.0.0.1:${
    process.env.POSTGRES_HOST_PORT ?? '15432'
  }/inventory`;

/** A contention run that held nothing was not a contention run. */
const MINIMUM_LIVE_OCCUPATIONS = Number(process.env.LOAD_MIN_OCCUPATIONS ?? 1);

interface Overlap {
  trip_id: string;
  trip_seat_id: string;
  left_id: string;
  right_id: string;
  left_segment: string;
  right_segment: string;
  left_state: string;
  right_state: string;
}

async function main(): Promise<void> {
  const client = new pg.Client({
    connectionString: DATABASE_URL,
    connectionTimeoutMillis: 5000,
  });
  await client.connect();

  try {
    const { rows: counts } = await client.query<{
      live: number;
      held: number;
      sold: number;
      trips: number;
    }>(`
      SELECT
        count(*)::int AS live,
        count(*) FILTER (WHERE state = 'held')::int AS held,
        count(*) FILTER (WHERE state = 'sold')::int AS sold,
        count(DISTINCT trip_id)::int AS trips
      FROM seat_occupation
      WHERE released_at IS NULL AND state IN ('held', 'sold')
    `);
    const { live, held, sold, trips } = counts[0];

    // a.id < b.id reports each overlapping pair once, not twice.
    const { rows: overlaps } = await client.query<Overlap>(`
      SELECT
        a.trip_id,
        a.trip_seat_id,
        a.id AS left_id,
        b.id AS right_id,
        a.segment::text AS left_segment,
        b.segment::text AS right_segment,
        a.state AS left_state,
        b.state AS right_state
      FROM seat_occupation a
      JOIN seat_occupation b
        ON b.trip_seat_id = a.trip_seat_id
       AND b.id > a.id
       AND b.segment && a.segment
      WHERE a.released_at IS NULL
        AND b.released_at IS NULL
        AND a.state IN ('held', 'sold')
        AND b.state IN ('held', 'sold')
      ORDER BY a.trip_id, a.trip_seat_id
      LIMIT 50
    `);

    console.log(
      `invariant: ${live} live occupations (${held} held, ${sold} sold) across ${trips} trip(s)`,
    );

    if (overlaps.length > 0) {
      console.error(
        `invariant: FAILED — ${overlaps.length} seat(s) taken twice on overlapping segments`,
      );
      for (const overlap of overlaps) {
        console.error(
          `  seat ${overlap.trip_seat_id} on trip ${overlap.trip_id}: ` +
            `${overlap.left_state} ${overlap.left_segment} overlaps ` +
            `${overlap.right_state} ${overlap.right_segment}`,
        );
      }
      process.exitCode = 1;
      return;
    }

    if (live < MINIMUM_LIVE_OCCUPATIONS) {
      console.error(
        `invariant: INCONCLUSIVE — only ${live} live occupation(s), expected at least ` +
          `${MINIMUM_LIVE_OCCUPATIONS}; run the contention test first`,
      );
      process.exitCode = 1;
      return;
    }

    console.log(
      'invariant: PASSED — no seat is held or sold twice on overlapping segments',
    );
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  console.error(
    `invariant: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
});
