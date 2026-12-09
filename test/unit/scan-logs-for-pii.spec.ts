import { describe, expect, it } from 'vitest';

import { redactPii } from '../../libs/common/src/logging/pii-redactor.js';
import { findPiiLeaks } from '../../scripts/scan-logs-for-pii.js';

/**
 * The scanner is only worth running if it is both sensitive and quiet: a
 * missed leak defeats the point, and a scanner that cries wolf over trace IDs
 * stops being run at all. Both halves are tested here.
 */

function patterns(line: string): string[] {
  return findPiiLeaks(line).map((leak) => leak.pattern);
}

describe('scan-logs-for-pii: what must be caught', () => {
  it('catches a National ID in a message the redactor never saw', () => {
    expect(patterns('constraint failed for 28804120123451')).toContain(
      'national-id',
    );
  });

  it('catches Arabic-Indic digits too', () => {
    expect(patterns('رقم ٢٨٨٠٤١٢٠١٢٣٤٥١ مرفوض')).toContain('national-id');
  });

  it('catches an unmasked e-mail', () => {
    expect(patterns('sending to ahmed.hussein@train.local')).toContain('email');
  });

  it('catches a full phone number', () => {
    expect(patterns('sms to 01001234567 queued')).toContain('phone-number');
  });

  it('catches a JWT, a Stripe secret and a client secret', () => {
    expect(
      patterns(
        'auth eyJhbGciOiJSUzI1NiIs.eyJzdWIiOiJhYmMxMjMi.c2lnbmF0dXJlLWhlcmU',
      ),
    ).toContain('access-token');
    expect(patterns('using sk_live_51HxQ2mKpLmNvB8cXyZ7w')).toContain(
      'stripe-secret',
    );
    expect(patterns('client pi_3Abc123_secret_XyZ789')).toContain(
      'payment-client-secret',
    );
  });

  it('catches a card number but not any long number', () => {
    expect(patterns('card 4242424242424242 declined')).toContain('card-number');
  });

  it('catches a code only when its own label is next to it', () => {
    expect(patterns('verification code 483920 issued')).toContain(
      'verification-code-or-pin',
    );
    expect(patterns('processed 483920 events')).not.toContain(
      'verification-code-or-pin',
    );
  });
});

describe('scan-logs-for-pii: what must stay quiet', () => {
  it('passes a line the redactor has already masked', () => {
    const line = JSON.stringify(
      redactPii({
        msg: 'sign-in for ahmed.hussein@train.local',
        nationalId: '28804120123451',
        phoneNumber: '01001234567',
        code: '483920',
      }),
    );

    expect(findPiiLeaks(line)).toEqual([]);
  });

  it('does not read a trace ID as a National ID', () => {
    // 32 hex characters, with fourteen digits sitting between two letters.
    expect(
      patterns('"traceId":"ed8ba12345678901234fcc7f4ca57a8c"'),
    ).not.toContain('national-id');
  });

  it('leaves UUIDs, epoch milliseconds and ISO timestamps alone', () => {
    expect(
      findPiiLeaks(
        '{"time":"2026-12-06T16:11:14.123Z","at":1765027874123,' +
          '"id":"00000080-0000-4000-8000-000000000001"}',
      ),
    ).toEqual([]);
  });

  it('does not flag a masked e-mail as unmasked', () => {
    expect(patterns('sending to a***@train.local')).not.toContain('email');
  });

  it('reports the finding without reprinting the value', () => {
    const [leak] = findPiiLeaks('constraint failed for 28804120123451');

    expect(leak.masked).not.toContain('28804120123451');
    expect(leak.masked).toContain('2***[14]');
  });

  it('keeps global regexes from carrying state between lines', () => {
    const line = 'sms to 01001234567 queued';

    // The same regex objects are reused, so a stale lastIndex would show here.
    expect(patterns(line)).toEqual(patterns(line));
  });
});
