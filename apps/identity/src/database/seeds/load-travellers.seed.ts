import { hash } from 'bcryptjs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { bcryptCostFromEnv } from '../../config/password-settings.js';
import {
  encryptNationalId,
  nationalIdBlindIndex,
} from '../../config/national-id-vault.js';
import {
  loadTravellerCount,
  loadTravellerPassword,
} from '../../config/seed-settings.js';
import dataSource from '../data-source.js';
import { loadTravellers, type LoadTraveller } from './load-travellers.js';

/**
 * Seeds the k6 load travellers: verified, bookable, profile complete, three
 * saved passengers each. `ON CONFLICT DO NOTHING` covers every unique index on
 * the table, so running this again changes nothing.
 *
 * National IDs are encrypted and blind-indexed the way `encrypt-national-ids`
 * does it, because the vault transformer lives in the repositories and a seed
 * process does not wire them up.
 */

const BATCH = 100;

function chunk<T>(items: T[], size: number): T[][] {
  const batches: T[][] = [];
  for (let start = 0; start < items.length; start += size) {
    batches.push(items.slice(start, start + size));
  }
  return batches;
}

async function insertAccounts(
  travellers: LoadTraveller[],
  passwordHash: string,
  now: Date,
): Promise<void> {
  for (const batch of chunk(travellers, BATCH)) {
    // $1 and $2 are shared by every row; per-row parameters follow them.
    const values: unknown[] = [now, passwordHash];
    const rows = batch.map((traveller) => {
      const at = values.length;
      values.push(
        traveller.id,
        traveller.email,
        traveller.fullName,
        traveller.phoneNumber,
        encryptNationalId(traveller.nationalId, 'account'),
        nationalIdBlindIndex(traveller.nationalId),
      );
      return `($${at + 1}, $${at + 2}, 'en', 'active', $1,
        $2, $1, $1,
        true, ARRAY[]::text[],
        $${at + 3}, $${at + 4}, $${at + 5}, $${at + 6},
        'Regular', 'Egyptian', $1)`;
    });

    await dataSource.query(
      `
        INSERT INTO account (
          id, email, language, status, created_at,
          password_hash, password_updated_at, email_verified_at,
          bookable, roles,
          full_name, phone_number, national_id, national_id_hash,
          profile_type, nationality, profile_completed_at
        )
        VALUES ${rows.join(', ')}
        ON CONFLICT DO NOTHING
      `,
      values,
    );
  }
}

async function insertPassengers(
  travellers: LoadTraveller[],
  now: Date,
): Promise<void> {
  const pairs = travellers.flatMap((traveller) =>
    traveller.passengers.map((passenger) => ({ traveller, passenger })),
  );

  for (const batch of chunk(pairs, BATCH)) {
    // $1 is the shared timestamp; per-row parameters follow it.
    const values: unknown[] = [now];
    const rows = batch.map(({ traveller, passenger }) => {
      const at = values.length;
      values.push(
        passenger.id,
        traveller.id,
        passenger.fullName,
        encryptNationalId(passenger.nationalId, 'passenger'),
        nationalIdBlindIndex(passenger.nationalId),
      );
      return `($${at + 1}, $${at + 2}, $${at + 3}, $${at + 4}, $${at + 5},
        'Regular', 'Egyptian', false, $1, $1)`;
    });

    await dataSource.query(
      `
        INSERT INTO passenger (
          id, account_id, full_name, national_id, national_id_hash,
          profile_type, nationality, is_self, created_at, updated_at
        )
        VALUES ${rows.join(', ')}
        ON CONFLICT DO NOTHING
      `,
      values,
    );
  }
}

async function seed(): Promise<void> {
  const travellers = loadTravellers(loadTravellerCount());

  // One hash for all of them: bcrypt at cost 12 is ~300ms, and hashing the
  // same password 400 times would dominate the seed.
  const passwordHash = await hash(loadTravellerPassword(), bcryptCostFromEnv());

  let initialized = false;
  try {
    await dataSource.initialize();
    initialized = true;

    const now = new Date();
    await insertAccounts(travellers, passwordHash, now);
    await insertPassengers(travellers, now);

    console.log(
      `seed: ${travellers.length} load travellers ready ` +
        `(${travellers[0].email} .. ${travellers[travellers.length - 1].email})`,
    );
  } finally {
    if (initialized && dataSource.isInitialized) {
      await dataSource.destroy();
    }
  }
}

function isEntrypoint(): boolean {
  const entry = process.argv[1];
  return (
    entry !== undefined &&
    import.meta.url === pathToFileURL(resolve(entry)).href
  );
}

if (isEntrypoint()) {
  seed().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`seed: ${message}`);
    process.exitCode = 1;
  });
}
