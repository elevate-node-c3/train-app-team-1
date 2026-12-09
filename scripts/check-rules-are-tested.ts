/**
 * Breaks a business rule on purpose and insists a test notices (TA-117).
 *
 *   npm run check:rules-are-tested
 *
 * A green suite proves the code does what the tests say. It does not prove the
 * tests say anything about the rules. So each rule below is edited to be
 * wrong, its tests are run, and the run must **fail**. A rule whose mutation
 * leaves the suite green is a rule nobody is checking.
 *
 * Safety: every mutation is reverted from git, and a file with uncommitted
 * changes is refused rather than edited, so a run can never eat work in
 * progress. A crash mid-run leaves at most one file modified; `git diff` shows
 * it and `git checkout --` undoes it.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(import.meta.url), '../..');

interface Mutation {
  /** The ruling or rule this breaks, for the report. */
  rule: string;
  file: string;
  /** Must appear exactly once in the file. */
  from: string;
  to: string;
  /** The tests that are supposed to care. */
  tests: string[];
}

const MUTATIONS: readonly Mutation[] = [
  {
    rule: 'D8/BR-31 — the booking fee is 7%',
    file: 'apps/booking/src/modules/flow/booking-total.ts',
    from: 'export const BOOKING_FEE_PERCENT = 7;',
    to: 'export const BOOKING_FEE_PERCENT = 8;',
    tests: ['apps/booking/src/modules/flow/booking-total.spec.ts'],
  },
  {
    rule: 'D5/BR-28 — one to four passengers',
    file: 'apps/booking/src/modules/flow/booking-flow.validator.ts',
    from: 'export const MAX_PASSENGERS = 4;',
    to: 'export const MAX_PASSENGERS = 5;',
    tests: ['apps/booking/src/modules/flow/booking-flow.validator.spec.ts'],
  },
  {
    rule: 'D9/BR-42 — a full refund needs 24 hours',
    file: 'apps/booking/src/modules/flow/services/ticket-cancellation-policy.ts',
    from: 'if (msUntilBoarding >= 24 * HOUR_MS) {',
    to: 'if (msUntilBoarding >= 12 * HOUR_MS) {',
    tests: [
      'apps/booking/src/modules/flow/services/ticket-cancellation-policy.spec.ts',
    ],
  },
  {
    rule: 'D3/BR-26 — a hold lasts 15 minutes',
    file: 'apps/inventory/src/modules/seat-hold/hold-expiry.policy.ts',
    from: 'export const MAX_HOLD_DURATION_MS = 15 * 60 * 1000;',
    to: 'export const MAX_HOLD_DURATION_MS = 30 * 60 * 1000;',
    tests: ['apps/inventory/src/modules/seat-hold/hold-expiry.policy.spec.ts'],
  },
  {
    rule: 'D3/BR-26 — the 3-D Secure extension is 5 minutes, once',
    file: 'apps/inventory/src/modules/seat-hold/hold-expiry.policy.ts',
    from: 'export const EXTENSION_DURATION_MS = 5 * 60 * 1000;',
    to: 'export const EXTENSION_DURATION_MS = 9 * 60 * 1000;',
    tests: ['apps/inventory/src/modules/seat-hold/hold-expiry.policy.spec.ts'],
  },
  {
    // Dropping 'seatId' from the key list is not enough: a second, normalised
    // check catches it anyway. Disabling the pipe's throw is the real break.
    rule: 'D2/BR-25 — a client may not name a seat',
    file: 'apps/gateway/src/modules/booking/dto/create-booking.dto.ts',
    from: '      if (forbiddenKey) {',
    to: '      if (false) {',
    tests: ['apps/gateway/src/modules/booking/booking-validation.spec.ts'],
  },
  {
    rule: '§2.4 — a National ID never reaches a log',
    file: 'libs/common/src/logging/pii-redactor.ts',
    from: ']{14}',
    to: ']{99}',
    tests: [
      'libs/common/src/logging/pii-redactor.spec.ts',
      'test/unit/scan-logs-for-pii.spec.ts',
    ],
  },
];

function git(args: string[]): string {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' });
}

/** True when the file has no uncommitted change, so reverting is lossless. */
function isClean(file: string): boolean {
  return git(['status', '--porcelain', '--', file]).trim() === '';
}

/** Vitest exits non-zero when a test fails, which is what we are hoping for. */
function testsFail(tests: readonly string[]): boolean {
  try {
    execFileSync('npx', ['vitest', 'run', ...tests], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: 'pipe',
      shell: process.platform === 'win32',
    });
    return false;
  } catch {
    return true;
  }
}

function main(): void {
  const results: { rule: string; noticed: boolean; note: string }[] = [];

  for (const mutation of MUTATIONS) {
    const path = join(ROOT, mutation.file);

    if (!isClean(mutation.file)) {
      results.push({
        rule: mutation.rule,
        noticed: false,
        note: `skipped: ${mutation.file} has uncommitted changes`,
      });
      continue;
    }

    const original = readFileSync(path, 'utf8');
    const occurrences = original.split(mutation.from).length - 1;
    if (occurrences !== 1) {
      results.push({
        rule: mutation.rule,
        noticed: false,
        note: `the text to break appears ${occurrences} times in ${mutation.file}; the mutation needs updating`,
      });
      continue;
    }

    process.stdout.write(`breaking ${mutation.rule} … `);
    writeFileSync(path, original.replace(mutation.from, mutation.to), 'utf8');

    let noticed = false;
    try {
      noticed = testsFail(mutation.tests);
    } finally {
      // From git, not from the string we held: a revert must not depend on
      // this process still believing what it read.
      git(['checkout', '--', mutation.file]);
    }

    console.log(noticed ? 'a test failed — good' : 'NOBODY NOTICED');
    results.push({
      rule: mutation.rule,
      noticed,
      note: noticed ? mutation.tests.join(', ') : 'no test failed',
    });
  }

  const unnoticed = results.filter((result) => !result.noticed);

  console.log('');
  for (const result of results) {
    console.log(`${result.noticed ? 'PASS' : 'FAIL'}  ${result.rule}`);
    console.log(`      ${result.note}`);
  }

  if (unnoticed.length > 0) {
    console.error(
      `\n${unnoticed.length} of ${results.length} broken rules went unnoticed.`,
    );
    process.exitCode = 1;
    return;
  }

  console.log(`\nAll ${results.length} broken rules were caught by a test.`);
}

main();
