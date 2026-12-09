import { hash } from 'bcryptjs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { bcryptCostFromEnv } from '../../config/password-settings.js';
import {
  encryptNationalId,
  nationalIdBlindIndex,
} from '../../config/national-id-vault.js';
import dataSource from '../data-source.js';
import { DEMO_PASSENGERS, DEMO_TRAVELLER } from './demo-traveller.js';
import { seedPassword } from './staff-accounts.seed.js';

/**
 * Seeds the demo traveller with a completed profile and his saved passengers,
 * so a reviewer signs in and can hold seats immediately.
 *
 * The National ID columns are encrypted and blind-indexed here the way
 * `encrypt-national-ids` does it, because the vault transformer and the hash
 * live in the repositories, which a seed process does not wire up.
 *
 * The account's saved card is Stripe's, not ours: it is attached by the demo
 * script through payment, since a card nobody can charge is worse than none.
 */
async function seed(): Promise<void> {
  const passwordHash = await hash(
    seedPassword(DEMO_TRAVELLER),
    bcryptCostFromEnv(),
  );

  let initialized = false;

  try {
    await dataSource.initialize();
    initialized = true;

    const now = new Date();

    const inserted = (await dataSource.query(
      `
        INSERT INTO account (
          id, email, language, status, created_at,
          password_hash, password_updated_at, email_verified_at,
          bookable, roles,
          full_name, phone_number, national_id, national_id_hash,
          profile_type, nationality, profile_completed_at
        )
        SELECT
          $1, $2, $3, 'active', $4,
          $5, $4, $4,
          true, ARRAY[]::text[],
          $6, $7, $8, $9,
          $10, $11, $4
        WHERE NOT EXISTS (
          SELECT 1 FROM account WHERE lower(email) = lower($2)
        )
        RETURNING id
      `,
      [
        DEMO_TRAVELLER.id,
        DEMO_TRAVELLER.email,
        DEMO_TRAVELLER.language,
        now,
        passwordHash,
        DEMO_TRAVELLER.fullName,
        DEMO_TRAVELLER.phoneNumber,
        encryptNationalId(DEMO_TRAVELLER.nationalId, 'account'),
        nationalIdBlindIndex(DEMO_TRAVELLER.nationalId),
        DEMO_TRAVELLER.profileType,
        DEMO_TRAVELLER.nationality,
      ],
    )) as Array<{ id: string }>;

    console.log(
      inserted.length > 0
        ? `seed: created ${DEMO_TRAVELLER.email} (bookable traveller)`
        : `seed: ${DEMO_TRAVELLER.email} already present`,
    );

    for (const passenger of DEMO_PASSENGERS) {
      // Matched on the hash, not the ciphertext: encryption is randomised, so
      // the same National ID encrypts differently on every run.
      const savedPassenger = (await dataSource.query(
        `
          INSERT INTO passenger (
            id, account_id, full_name, national_id, national_id_hash,
            profile_type, nationality, is_self, created_at, updated_at
          )
          SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $9
          WHERE NOT EXISTS (
            SELECT 1 FROM passenger
            WHERE account_id = $2 AND national_id_hash = $5
          )
          RETURNING id
        `,
        [
          passenger.id,
          DEMO_TRAVELLER.id,
          passenger.fullName,
          encryptNationalId(passenger.nationalId, 'passenger'),
          nationalIdBlindIndex(passenger.nationalId),
          DEMO_TRAVELLER.profileType,
          DEMO_TRAVELLER.nationality,
          passenger.isSelf,
          now,
        ],
      )) as Array<{ id: string }>;

      console.log(
        savedPassenger.length > 0
          ? `seed: saved passenger ${passenger.fullName}`
          : `seed: passenger ${passenger.fullName} already present`,
      );
    }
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
