import { describe, expect, it } from 'vitest';
import {
  HttpException,
  HttpStatus,
  type ExecutionContext,
} from '@nestjs/common';
import { ErrorCode } from '@app/contracts';
import { CardDataSanitizationGuard } from './card-data-sanitization.guard.js';

describe('CardDataSanitizationGuard', () => {
  const guard = new CardDataSanitizationGuard();

  function mockContext(body: unknown, query: unknown = {}): ExecutionContext {
    return {
      switchToHttp: () => ({
        getRequest: () => ({ body, query }),
      }),
    } as unknown as ExecutionContext;
  }

  it('allows safe payloads without card details', () => {
    const ctx = mockContext({ setupIntentId: 'seti_123', holderName: 'Ahmed' });
    expect(guard.canActivate(ctx)).toBe(true);
  });

  it('allows non-card codes such as email verification and password reset', () => {
    expect(
      guard.canActivate(
        mockContext({
          email: 'traveller@example.com',
          code: '123456',
          newPassword: 'Str0ng!Passw0rd',
        }),
      ),
    ).toBe(true);
  });

  it('still rejects card-specific code aliases', () => {
    expect(() => guard.canActivate(mockContext({ cardCode: '123' }))).toThrow(
      HttpException,
    );
    expect(() =>
      guard.canActivate(mockContext({ securityCode: '123' })),
    ).toThrow(HttpException);
  });

  it('rejects payload containing cardNumber without echoing the value', () => {
    const sensitiveNumber = '4242424242424242';
    const ctx = mockContext({ cardNumber: sensitiveNumber });

    try {
      guard.canActivate(ctx);
      expect.fail('Expected guard to throw');
    } catch (err) {
      expect(err).toBeInstanceOf(HttpException);
      const httpErr = err as HttpException;
      expect(httpErr.getStatus()).toBe(HttpStatus.BAD_REQUEST);
      const response = httpErr.getResponse() as Record<string, unknown>;
      expect(response.code).toBe(ErrorCode.INVALID_PAYLOAD);
      expect(JSON.stringify(response)).not.toContain(sensitiveNumber);
    }
  });

  it('rejects payload containing cvv in body or query without echoing value', () => {
    const sensitiveCvv = '123';
    const ctxBody = mockContext({ cvv: sensitiveCvv });

    expect(() => guard.canActivate(ctxBody)).toThrow(HttpException);

    const ctxQuery = mockContext({}, { cvv: sensitiveCvv });
    expect(() => guard.canActivate(ctxQuery)).toThrow(HttpException);
  });

  it('rejects payload containing pan or expiration fields', () => {
    expect(() => guard.canActivate(mockContext({ pan: '1234' }))).toThrow();
    expect(() => guard.canActivate(mockContext({ exp_month: 12 }))).toThrow();
    expect(() => guard.canActivate(mockContext({ expiry: '12/28' }))).toThrow();
  });

  it('rejects card-data aliases and Stripe secrets without echoing their values', () => {
    const secret = 'seti_123_secret_client_secret';
    const cases = [
      { expiryMonth: 12 },
      { security_code: '123' },
      { card_number: 4242424242424242 },
      { clientSecret: secret },
      { setupIntentId: secret },
      { setupIntentId: '4242424242424242' },
    ];

    for (const body of cases) {
      try {
        guard.canActivate(mockContext(body));
        expect.fail('Expected sensitive payload to be rejected');
      } catch (error) {
        expect(error).toBeInstanceOf(HttpException);
        expect(
          JSON.stringify((error as HttpException).getResponse()),
        ).not.toContain(secret);
        expect(
          JSON.stringify((error as HttpException).getResponse()).includes(
            '4242424242424242',
          ),
        ).toBe(false);
      }
    }
  });

  // A 14-digit National ID sits inside the PAN shape, so the guard used to
  // refuse every profile completion and passenger.
  it('accepts a National ID, which is 14 digits by definition', () => {
    for (const body of [
      {
        fullName: 'Drill Traveller',
        phoneNumber: '01001234599',
        nationalId: '28804120123451',
        profileType: 'Regular',
        nationality: 'Egyptian',
      },
      { fullName: 'Mona Hussein', nationalId: '29009232134567' },
      // Arabic-Indic digits reach the validator before normalisation.
      { nationalId: '٢٨٨٠٤١٢٠١٢٣٤٥١' },
    ]) {
      expect(guard.canActivate(mockContext(body))).toBe(true);
    }
  });

  it('accepts a National ID nested in a passenger list', () => {
    const ctx = mockContext({
      passengers: [
        { fullName: 'A', nationalId: '28804120123451' },
        { fullName: 'B', nationalId: '29009232134567' },
      ],
    });
    expect(guard.canActivate(ctx)).toBe(true);
  });

  it('still refuses card data, whatever the National ID exemption allows', () => {
    for (const body of [
      // The exemption is by field name, so a PAN under a card name still fails.
      { cardNumber: '4242424242424242' },
      { nationalId: '28804120123451', cardNumber: '4242424242424242' },
      { pan: '4242 4242 4242 4242' },
      { number: 4242424242424242 },
      { cvv: '123' },
      // A bare digit string under any other field keeps the shape check.
      { reference: '4242424242424242' },
    ]) {
      expect(() => guard.canActivate(mockContext(body))).toThrow(HttpException);
    }
  });

  it('rejects Stripe client secrets used as query, path, or header values', () => {
    const secret = 'seti_123_secret_client_secret';
    for (const request of [
      { body: {}, query: { setupIntentId: secret } },
      { body: {}, query: {}, params: { setupIntentId: secret } },
      {
        body: {},
        query: {},
        params: {},
        headers: { 'x-client-secret': secret },
      },
    ]) {
      expect(() =>
        guard.canActivate({
          switchToHttp: () => ({ getRequest: () => request }),
        } as unknown as ExecutionContext),
      ).toThrow(HttpException);
    }
  });
});
