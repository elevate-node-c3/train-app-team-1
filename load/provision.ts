/**
 * Signs in the seeded load travellers and writes the tokens k6 will use.
 *
 * Sign-in goes through the real gateway: its rate-limit bucket is keyed on
 * (IP, email), so hundreds of distinct travellers each spend their own budget
 * and nothing is throttled. The passenger IDs are not listed over HTTP —
 * `GET /passengers` carries no email, so every caller from this machine shares
 * one 30-a-minute bucket — they are recomputed from the same seed generator.
 *
 * travellers.json holds live access tokens. It is gitignored; never commit it.
 */
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  loadTravellerCount,
  loadTravellerPassword,
} from '../apps/identity/src/config/seed-settings.js';
import { loadTravellers } from '../apps/identity/src/database/seeds/load-travellers.js';

const GATEWAY_URL = process.env.GATEWAY_URL ?? 'http://localhost:3000';
/**
 * Low on purpose. Sign-in verifies a bcrypt hash at cost 12, which blocks
 * identity's event loop, so concurrent sign-ins queue rather than overlap:
 * at 20 the queue outlived the gateway's gRPC deadline and 399 of 400
 * travellers came back 504. Provisioning is setup, not the thing being
 * measured, so it can afford to be slow.
 */
const CONCURRENCY = Number(process.env.LOAD_PROVISION_CONCURRENCY ?? 4);
const OUTPUT = join(dirname(fileURLToPath(import.meta.url)), 'travellers.json');

export interface ProvisionedTraveller {
  email: string;
  accessToken: string;
  passengerIds: string[];
}

async function signIn(
  email: string,
  password: string,
  attempt = 1,
): Promise<string | null> {
  const response = await fetch(`${GATEWAY_URL}/api/v1/auth/sign-in`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'accept-language': 'en' },
    body: JSON.stringify({ email, password }),
  });
  const body = (await response.json().catch(() => null)) as {
    data?: { tokens?: { accessToken?: string } };
    error?: { code?: string };
  } | null;

  const token = body?.data?.tokens?.accessToken;
  if (token) return token;

  // A queued bcrypt can outlive the deadline; one retry costs a second.
  if (response.status >= 500 && attempt === 1) {
    await new Promise((settle) => setTimeout(settle, 1000));
    return signIn(email, password, 2);
  }

  console.error(
    `provision: ${email} could not sign in (${response.status} ${body?.error?.code ?? 'no code'})`,
  );
  return null;
}

/** A fixed pool of workers, so the gateway sees steady load and not a burst. */
async function inParallel<T, R>(
  items: T[],
  limit: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;

  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await work(items[index]);
      }
    }),
  );

  return results;
}

async function main(): Promise<void> {
  const travellers = loadTravellers(loadTravellerCount());
  const password = loadTravellerPassword();

  const provisioned = (
    await inParallel(travellers, CONCURRENCY, async (traveller) => {
      const accessToken = await signIn(traveller.email, password);
      if (!accessToken) return null;
      return {
        email: traveller.email,
        accessToken,
        passengerIds: traveller.passengers.map((passenger) => passenger.id),
      };
    })
  ).filter((entry): entry is ProvisionedTraveller => entry !== null);

  if (provisioned.length === 0) {
    throw new Error(
      'no traveller signed in; run `npm run seed:load` against a migrated identity database first',
    );
  }

  writeFileSync(OUTPUT, JSON.stringify(provisioned, null, 2));
  console.log(
    `provision: ${provisioned.length}/${travellers.length} travellers -> load/travellers.json`,
  );

  // A partial run still writes the file, but the report must say so.
  if (provisioned.length < travellers.length) {
    process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  console.error(
    `provision: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
});
