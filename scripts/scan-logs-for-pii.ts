/**
 * Reads every service's logs and fails if personal data reached them
 * (requirements §2.4, TA-117).
 *
 *   npm run scan:logs            # the last 30 minutes
 *   npm run scan:logs -- --since 2h
 *
 * The patterns are the mirror image of `redactPii`: each one is a shape the
 * redactor claims to strip, so a hit means the redactor was bypassed — a value
 * logged under a key it does not recognise, or interpolated into a message.
 *
 * Boundaries are non-alphanumeric rather than non-digit, which is stricter
 * than the redactor's. A 32-character hex trace ID can hold fourteen digits
 * between two letters, and that is not a National ID.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** The seven services, each with its own logger. */
export const SERVICES = [
  'gateway',
  'identity',
  'catalog',
  'inventory',
  'booking',
  'payment',
  'notification',
] as const;

export interface PiiPattern {
  name: string;
  regex: RegExp;
  why: string;
}

export const PII_PATTERNS: readonly PiiPattern[] = [
  {
    name: 'national-id',
    // Western or Arabic-Indic digits, as BR-11 accepts both.
    regex: /(?<![0-9A-Za-z٠-٩])[0-9٠-٩]{14}(?![0-9A-Za-z٠-٩])/g,
    why: 'a 14-digit National ID (BR-11)',
  },
  {
    name: 'card-number',
    // Visa, Mastercard and Amex shapes only; any long digit run would be noise.
    regex:
      /(?<![0-9A-Za-z])(?:4[0-9]{12}(?:[0-9]{3})?|5[1-5][0-9]{14}|3[47][0-9]{13})(?![0-9A-Za-z])/g,
    why: 'a card number',
  },
  {
    name: 'email',
    // The redactor leaves `a***@domain`, so a local part without *** is a leak.
    regex:
      /\b[A-Za-z0-9_.+-]*[A-Za-z0-9_.+-][A-Za-z0-9_.+-]*@[A-Za-z0-9-]+\.[A-Za-z0-9.-]+\b/g,
    why: 'an unmasked e-mail address',
  },
  {
    name: 'phone-number',
    regex: /(?<![0-9A-Za-z])01[0-25][0-9]{8}(?![0-9A-Za-z])/g,
    why: 'a full Egyptian mobile number',
  },
  {
    name: 'access-token',
    regex: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
    why: 'a JWT',
  },
  {
    name: 'stripe-secret',
    regex: /\b(?:sk_(?:test|live)|whsec)_[A-Za-z0-9]{8,}/g,
    why: 'a Stripe secret or webhook signing key',
  },
  {
    name: 'payment-client-secret',
    regex: /\b(?:pi|seti)_[A-Za-z0-9]+_secret_[A-Za-z0-9]+/g,
    why: 'a Stripe client secret',
  },
  {
    name: 'verification-code-or-pin',
    // Only next to the word that gives it away; a bare six digits is noise.
    regex: /\b(?:code|otp|pin)\b[^0-9\n]{0,14}([0-9]{4,6})(?![0-9])/gi,
    why: 'a verification code or PIN beside its own label',
  },
] as const;

export interface PiiLeak {
  pattern: string;
  why: string;
  /** The line with the offending value masked, so the report leaks nothing. */
  masked: string;
}

/** Keeps the first character so a leak can be traced without reprinting it. */
function mask(value: string): string {
  return `${value.slice(0, 1)}***[${value.length}]`;
}

export function findPiiLeaks(line: string): PiiLeak[] {
  const leaks: PiiLeak[] = [];

  for (const pattern of PII_PATTERNS) {
    // Fresh lastIndex per line: these are global regexes shared across calls.
    pattern.regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.regex.exec(line)) !== null) {
      const found = match[1] ?? match[0];
      if (found.includes('***') || found.includes('REDACTED')) continue;
      leaks.push({
        pattern: pattern.name,
        why: pattern.why,
        masked: line.replace(found, mask(found)).trim().slice(0, 200),
      });
      // One finding per pattern per line is enough to fail and to point at it.
      break;
    }
  }

  return leaks;
}

async function logsOf(service: string, since: string): Promise<string> {
  try {
    const { stdout } = await run(
      'docker',
      [
        'compose',
        'logs',
        '--no-color',
        '--no-log-prefix',
        '--since',
        since,
        service,
      ],
      { maxBuffer: 256 * 1024 * 1024 },
    );
    return stdout;
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`could not read ${service} logs: ${message}`);
  }
}

async function main(): Promise<void> {
  const sinceFlag = process.argv.indexOf('--since');
  const since = sinceFlag > -1 ? (process.argv[sinceFlag + 1] ?? '30m') : '30m';

  let scannedLines = 0;
  let found = 0;

  for (const service of SERVICES) {
    const lines = (await logsOf(service, since)).split('\n');
    const perService = new Map<string, PiiLeak>();

    for (const line of lines) {
      if (!line.trim()) continue;
      scannedLines += 1;
      for (const leak of findPiiLeaks(line)) {
        // One example per pattern per service: the fix is the same for all.
        if (!perService.has(leak.pattern)) perService.set(leak.pattern, leak);
      }
    }

    if (perService.size === 0) continue;
    found += perService.size;
    console.error(`\nscan:logs: ${service}`);
    for (const leak of perService.values()) {
      console.error(`  ${leak.pattern}: ${leak.why}`);
      console.error(`    ${leak.masked}`);
    }
  }

  if (scannedLines === 0) {
    console.error(
      `scan:logs: no log lines in the last ${since}; run the demo first, or pass a longer --since`,
    );
    process.exitCode = 1;
    return;
  }

  if (found > 0) {
    console.error(
      `\nscan:logs: FAILED — ${found} pattern(s) matched across ${scannedLines} lines`,
    );
    process.exitCode = 1;
    return;
  }

  console.log(
    `scan:logs: PASSED — no personal data in ${scannedLines} lines from ${SERVICES.length} services (last ${since})`,
  );
}

main().catch((error: unknown) => {
  console.error(
    `scan:logs: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
});
