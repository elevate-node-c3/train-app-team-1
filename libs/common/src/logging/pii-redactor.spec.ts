import { describe, expect, it } from 'vitest';

import { maskEmail, redactPii } from './pii-redactor.js';

/**
 * The redactor has two halves, and only one of them was covered.
 *
 * By **key**: anything named like a password, a token, a code or a National ID
 * is replaced wholesale. That half is easy and was already exercised
 * indirectly by every test that logs an object.
 *
 * By **value**: a National ID, an e-mail or a Stripe secret interpolated into
 * a message string, where there is no field name to go on. That is the half
 * that matters most — a driver error quoting the failing row, a log line built
 * with a template — and it had no test at all until the mutation check broke
 * the regex and nothing failed.
 */

describe('redactPii: by value, where there is no field name', () => {
  it('masks a National ID inside a message', () => {
    const line = redactPii({
      msg: 'duplicate key value violates unique constraint: 28804120123451',
    });

    expect(line.msg).not.toContain('28804120123451');
    expect(line.msg).toContain('[REDACTED]');
  });

  it('masks a National ID written in Arabic-Indic digits', () => {
    const line = redactPii({ msg: 'رقم ٢٨٨٠٤١٢٠١٢٣٤٥١ مرفوض' });

    expect(line.msg).not.toContain('٢٨٨٠٤١٢٠١٢٣٤٥١');
    expect(line.msg).toContain('[REDACTED]');
  });

  it('leaves a thirteen- or fifteen-digit number alone', () => {
    // Epoch milliseconds are thirteen digits; a National ID is exactly
    // fourteen, so the boundary is the rule rather than "a long number".
    const line = redactPii({ msg: 'at 1765027874123 and 288041201234512' });

    expect(line.msg).toContain('1765027874123');
    expect(line.msg).toContain('288041201234512');
  });

  /**
   * The boundary is non-digit, not non-alphanumeric, so fourteen digits
   * between two hex letters are redacted too. That is deliberate and it is the
   * right way round: losing part of a trace id to over-redaction costs a
   * debugging session, and leaking a National ID costs a person. The log
   * *scanner* uses the stricter boundary, because there a hex trace id would
   * be a false alarm rather than a leak.
   */
  it('would rather over-redact a trace id than risk a National ID', () => {
    const line = redactPii({ msg: 'trace ed8ba12345678901234fcc7f4ca57a8c' });

    expect(line.msg).toBe('trace ed8ba[REDACTED]fcc7f4ca57a8c');
  });

  it('masks an e-mail down to its first character and domain', () => {
    expect(maskEmail('ahmed.hussein@train.local')).toBe('a***@train.local');
    expect(redactPii({ msg: 'sent to ahmed.hussein@train.local' }).msg).toBe(
      'sent to a***@train.local',
    );
  });

  it('masks a Stripe secret, a webhook secret and a client secret', () => {
    const line = redactPii({
      msg: 'sk_live_51HxQ2mKpLmNvB8cXyZ7w whsec_abc123def456 pi_3Abc_secret_XyZ',
    });

    expect(line.msg).not.toContain('sk_live_51HxQ2mKpLmNvB8cXyZ7w');
    expect(line.msg).not.toContain('whsec_abc123def456');
    expect(line.msg).not.toContain('pi_3Abc_secret_XyZ');
  });

  it('masks a card tail', () => {
    expect(redactPii({ msg: '**********4242' }).msg).toBe('[REDACTED]');
  });
});

describe('redactPii: by key', () => {
  it('replaces every sensitive field whatever its value', () => {
    const redacted = redactPii({
      password: 'Str0ng!Passw0rd',
      verificationCode: '483920',
      pin: '1234',
      accessToken: 'eyJhbGciOiJSUzI1NiIs.payload.signature',
      nationalId: '28804120123451',
      phoneNumber: '01001234567',
      fullName: 'Ahmed Hussein',
      cardNumber: '4242424242424242',
      tripId: '00000080-0000-4000-8000-000000000001',
    });

    for (const key of [
      'password',
      'verificationCode',
      'pin',
      'accessToken',
      'nationalId',
      'phoneNumber',
      'fullName',
      'cardNumber',
    ] as const) {
      expect(redacted[key], key).toBe('[REDACTED]');
    }

    // Not everything is a secret; an id a reviewer needs must survive.
    expect(redacted.tripId).toBe('00000080-0000-4000-8000-000000000001');
  });

  it('reaches into arrays and nested objects', () => {
    const redacted = redactPii({
      passengers: [{ fullName: 'Mona Hussein', seat: '44' }],
    });

    expect(redacted.passengers[0].fullName).toBe('[REDACTED]');
    expect(redacted.passengers[0].seat).toBe('44');
  });

  it('survives a cycle rather than hanging the logger', () => {
    const cyclic: Record<string, unknown> = { msg: 'hello' };
    cyclic.self = cyclic;

    expect(() => redactPii(cyclic)).not.toThrow();
  });

  it('passes null, undefined and primitives straight through', () => {
    expect(redactPii(null)).toBeNull();
    expect(redactPii(undefined)).toBeUndefined();
    expect(redactPii(42)).toBe(42);
    expect(redactPii(true)).toBe(true);
  });
});
