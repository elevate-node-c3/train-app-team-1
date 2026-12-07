#!/usr/bin/env node
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import {
  mkdirSync,
  existsSync,
  readFileSync,
  statSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

const force = process.argv.includes('--force');

/**
 * Secrets with no development fallback, which `.env.example` therefore ships
 * blank. A service that cannot read one of these refuses to boot by design —
 * so a clean clone that only copies the example cannot start identity, and
 * cannot hold a seat. Generating them here is what makes `cp .env.example
 * .env && npm run keys:generate && docker compose up` actually work.
 *
 * Each is filled only when it is missing or empty, so running this again
 * leaves a working stack alone.
 */
const SECRETS = [
  {
    name: 'NATIONAL_ID_ENCRYPTION_KEYS',
    // Versioned, because the vault rotates: {"<version>":"<32 bytes>"}.
    generate: () => JSON.stringify({ 1: randomBytes(32).toString('base64') }),
  },
  {
    name: 'NATIONAL_ID_BLIND_INDEX_KEY',
    generate: () => randomBytes(32).toString('base64'),
  },
  {
    name: 'HOLD_PASSENGER_TOKEN_KEYS',
    generate: () => JSON.stringify({ 1: randomBytes(32).toString('base64') }),
  },
  {
    name: 'BOOKING_IDENTITY_SERVICE_KEY',
    generate: () => randomBytes(32).toString('hex'),
  },
  {
    name: 'BOOKING_INVENTORY_SERVICE_KEY',
    generate: () => randomBytes(32).toString('hex'),
  },
  {
    name: 'NOTIFICATION_IDENTITY_SERVICE_KEY',
    generate: () => randomBytes(32).toString('hex'),
  },
];

function fillBlankSecrets() {
  const path = join(process.cwd(), '.env');
  if (!existsSync(path)) {
    console.log(
      'No .env yet, so no secrets were generated. Run `cp .env.example .env` first, then this again.',
    );
    return;
  }

  let text = readFileSync(path, 'utf8');
  const filled = [];

  for (const secret of SECRETS) {
    // Matches the line whether it is blank or already set.
    const line = new RegExp(`^${secret.name}=(.*)$`, 'm');
    const found = line.exec(text);

    if (found && found[1].trim() !== '' && !force) continue;

    const value = secret.generate();
    text = found
      ? text.replace(line, `${secret.name}=${value}`)
      : `${text.replace(/\n*$/, '\n')}${secret.name}=${value}\n`;
    filled.push(secret.name);
  }

  if (filled.length === 0) {
    console.log(
      'Every no-fallback secret in .env already has a value (--force replaces them).',
    );
    return;
  }

  writeFileSync(path, text, { mode: 0o600 });
  console.log(
    `Generated ${filled.length} development secret(s) in .env: ${filled.join(', ')}`,
  );
}

/**
 * Each development pair, and who holds its private half:
 * - JWT (RSA): identity signs access tokens, the gateway verifies them.
 * - Ticket signing (Ed25519, TA-108): booking signs ticket QRs and share
 *   links; conductors only ever get the public half.
 *
 * A pair that already exists is kept unless --force is given, so re-running
 * after a new pair is added creates only the missing one.
 */
const PAIRS = [
  {
    name: 'JWT',
    dir: join(process.cwd(), 'config', 'jwt'),
    generate: () =>
      generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      }),
  },
  {
    name: 'ticket signing',
    dir: join(process.cwd(), 'config', 'ticket-signing'),
    generate: () =>
      generateKeyPairSync('ed25519', {
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      }),
  },
];

const isDirectory = (path) => {
  try {
    return existsSync(path) && statSync(path).isDirectory();
  } catch {
    return false;
  }
};

for (const pair of PAIRS) {
  const privatePath = join(pair.dir, 'dev-private.pem');
  const publicPath = join(pair.dir, 'dev-public.pem');

  // Docker automatically creates empty directories on the host if the mounted
  // files do not exist before `docker compose up`. Clean them up so they don't
  // block key generation.
  if (isDirectory(privatePath)) {
    rmSync(privatePath, { recursive: true, force: true });
  }
  if (isDirectory(publicPath)) {
    rmSync(publicPath, { recursive: true, force: true });
  }

  if (!force && (existsSync(privatePath) || existsSync(publicPath))) {
    console.log(
      `Keeping existing development ${pair.name} keys in ${pair.dir} (--force replaces them).`,
    );
    continue;
  }

  const { privateKey, publicKey } = pair.generate();
  mkdirSync(pair.dir, { recursive: true });
  writeFileSync(privatePath, privateKey, { mode: 0o600 });
  writeFileSync(publicPath, publicKey, { mode: 0o644 });
  console.log(`Generated development ${pair.name} keys in ${pair.dir}`);
}

fillBlankSecrets();

console.log(
  'Keep dev-private.pem files out of git; *.pem and .env are both ignored.',
);
