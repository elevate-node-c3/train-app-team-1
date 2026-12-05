import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DataSource } from 'typeorm';
import { ErrorCode } from '@app/contracts';
import { StripeService } from './stripe.service.js';

describe('StripeService', () => {
  let service: StripeService;
  let mockDataSource: {
    query: ReturnType<typeof vi.fn>;
    transaction: ReturnType<typeof vi.fn>;
  };

  const accountId = '11111111-1111-4111-8111-111111111111';

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  beforeEach(() => {
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_validForStripeServiceTests123');
    const query = vi.fn();
    mockDataSource = {
      query,
      transaction: vi.fn(
        async (work: (manager: { query: typeof query }) => Promise<unknown>) =>
          work({ query }),
      ),
    };
    service = new StripeService(mockDataSource as unknown as DataSource);
  });

  it('returns existing stripe customer from database if present', async () => {
    mockDataSource.query
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ stripe_customer_id: 'cus_existing_123' }]);

    const customerId = await service.getOrCreateCustomer(accountId);
    expect(customerId).toBe('cus_existing_123');
    expect(mockDataSource.query).toHaveBeenNthCalledWith(
      2,
      'SELECT stripe_customer_id FROM payment_customer WHERE account_id = $1',
      [accountId],
    );
    expect(mockDataSource.query).toHaveBeenNthCalledWith(
      1,
      'SELECT pg_advisory_xact_lock(hashtext($1))',
      [accountId],
    );
    expect(mockDataSource.transaction).toHaveBeenCalledTimes(1);
  });

  it('trips circuit breaker after 5 failures and fails fast with DEPENDENCY_UNAVAILABLE', async () => {
    // Mock stripe customer create to fail
    const stripeMock = (service as any).stripeClient;
    stripeMock.customers = {
      create: vi.fn().mockRejectedValue(new Error('Stripe API unreachable')),
    };

    mockDataSource.query.mockResolvedValue([]); // not in DB

    // Trigger 5 failures
    for (let i = 0; i < 5; i++) {
      await expect(
        service.getOrCreateCustomer(accountId),
      ).rejects.toMatchObject({
        code: ErrorCode.DEPENDENCY_UNAVAILABLE,
        retryAfterSeconds: 30,
      });
    }

    // 6th call should immediately fast-fail via open circuit breaker without calling stripe
    stripeMock.customers.create.mockClear();
    await expect(service.getOrCreateCustomer(accountId)).rejects.toMatchObject({
      code: ErrorCode.DEPENDENCY_UNAVAILABLE,
      retryAfterSeconds: 30,
    });
    expect(stripeMock.customers.create).not.toHaveBeenCalled();
  });

  // AC-7: the breaker has to close again, or a recovered Stripe stays shut out.
  it('probes half-open after the reset window and closes on success', async () => {
    const stripeMock = (service as any).stripeClient;
    stripeMock.customers = {
      create: vi.fn().mockRejectedValue(new Error('Stripe API unreachable')),
    };
    mockDataSource.query.mockResolvedValue([]);

    for (let i = 0; i < 5; i++) {
      await expect(service.getOrCreateCustomer(accountId)).rejects.toBeDefined();
    }

    // While open, Stripe is not called at all.
    stripeMock.customers.create.mockClear();
    await expect(service.getOrCreateCustomer(accountId)).rejects.toMatchObject({
      code: ErrorCode.DEPENDENCY_UNAVAILABLE,
    });
    expect(stripeMock.customers.create).not.toHaveBeenCalled();

    // Past the reset window, one probe is allowed through. Probe with a call
    // that touches no database, so this tests the breaker and nothing else.
    (service as any).nextAttempt = Date.now() - 1;
    const retrieve = vi
      .fn()
      .mockResolvedValue({ id: 'pm_1', customer: 'cus_expected' });
    const detach = vi.fn().mockResolvedValue({ id: 'pm_1' });
    stripeMock.paymentMethods = { retrieve, detach };

    await expect(
      service.detachPaymentMethod('pm_1', 'cus_expected'),
    ).resolves.toBeUndefined();

    // Closed again: Stripe was reached, twice, by the one call.
    expect(retrieve).toHaveBeenCalledTimes(1);
    expect(detach).toHaveBeenCalledTimes(1);

    // And a further call still goes straight through.
    await expect(
      service.detachPaymentMethod('pm_1', 'cus_expected'),
    ).resolves.toBeUndefined();
    expect(retrieve).toHaveBeenCalledTimes(2);
  });

  it('re-opens when the half-open probe fails, without a second probe', async () => {
    const stripeMock = (service as any).stripeClient;
    stripeMock.customers = {
      create: vi.fn().mockRejectedValue(new Error('Stripe API unreachable')),
    };
    mockDataSource.query.mockResolvedValue([]);

    for (let i = 0; i < 5; i++) {
      await expect(service.getOrCreateCustomer(accountId)).rejects.toBeDefined();
    }

    (service as any).nextAttempt = Date.now() - 1;
    stripeMock.customers.create.mockClear();

    // The probe is attempted and fails, so the breaker opens again.
    await expect(service.getOrCreateCustomer(accountId)).rejects.toMatchObject({
      code: ErrorCode.DEPENDENCY_UNAVAILABLE,
    });
    expect(stripeMock.customers.create).toHaveBeenCalledTimes(1);

    stripeMock.customers.create.mockClear();
    await expect(service.getOrCreateCustomer(accountId)).rejects.toMatchObject({
      code: ErrorCode.DEPENDENCY_UNAVAILABLE,
    });
    expect(stripeMock.customers.create).not.toHaveBeenCalled();
  });

  it('treats an already detached PaymentMethod as a successful retry', async () => {
    const stripeMock = (service as any).stripeClient;
    const detach = vi.fn();
    stripeMock.paymentMethods = {
      retrieve: vi
        .fn()
        .mockResolvedValue({ id: 'pm_detached', customer: null }),
      detach,
    };

    await expect(
      service.detachPaymentMethod('pm_detached', 'cus_expected'),
    ).resolves.toBeUndefined();
    expect(detach).not.toHaveBeenCalled();
  });

  it('creates browser-confirmable intents with durable correlation and stable key, without server confirmation', async () => {
    const stripeMock = (service as any).stripeClient;
    const create = vi.fn().mockResolvedValue({
      id: 'pi_1',
      status: 'requires_confirmation',
      client_secret: 'pi_1_secret_browser',
      amount: 6955,
      amount_received: 0,
      currency: 'egp',
      metadata: {},
    });
    stripeMock.paymentIntents = { create };
    await service.createOrRetrievePaymentIntent({
      bookingReference: accountId,
      paymentReference: 'charge_1',
      amountPiastres: 6955,
      currency: 'EGP',
      customerId: '',
      paymentMethodId: '',
      idempotencyKey: 'booking:key:charge',
    });
    expect(create).toHaveBeenCalledWith(
      {
        amount: 6955,
        currency: 'egp',
        metadata: { bookingReference: accountId, paymentReference: 'charge_1' },
        automatic_payment_methods: { enabled: true, allow_redirects: 'never' },
      },
      { idempotencyKey: 'booking:key:charge' },
    );
    expect(create.mock.calls[0][0]).not.toHaveProperty('confirm');
  });

  it.each(['succeeded', 'canceled', 'processing'])(
    'never returns the secret for Stripe %s',
    async (status) => {
      const stripeMock = (service as any).stripeClient;
      stripeMock.paymentIntents = {
        retrieve: vi.fn().mockResolvedValue({
          id: 'pi_1',
          status,
          client_secret: 'pi_1_secret_sensitive',
          amount: 6955,
          amount_received: 6955,
          currency: 'egp',
          metadata: {},
        }),
      };
      expect(await service.retrievePaymentIntent('pi_1')).toMatchObject({
        clientSecret: '',
        status,
        amountReceived: 6955,
      });
    },
  );
});

describe('StripeService.createRefund', () => {
  let service: StripeService;
  let mockDataSource: { query: ReturnType<typeof vi.fn>; transaction: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_validForStripeServiceTests123');
    const query = vi.fn();
    mockDataSource = {
      query,
      transaction: vi.fn(
        async (work: (manager: { query: typeof query }) => Promise<unknown>) =>
          work({ query }),
      ),
    };
    service = new StripeService(mockDataSource as unknown as DataSource);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('calls stripe.refunds.create with payment_intent, amount, metadata, and idempotencyKey', async () => {
    const stripeMock = (service as any).stripeClient;
    stripeMock.refunds = {
      create: vi.fn().mockResolvedValue({ id: 're_1', status: 'succeeded' }),
    };

    const result = await service.createRefund({
      paymentIntentId: 'pi_123',
      amountPiastres: 7750,
      idempotencyKey: 'ticket:t1:refund:1',
      metadata: {
        refund_id: 'r-1',
        attempt_id: 'a-1',
        booking_reference: 'b-1',
        scope: 'ticket',
        ticket_id: 't-1',
      },
    });

    expect(result).toEqual({ stripeRefundId: 're_1', status: 'succeeded' });
    expect(stripeMock.refunds.create).toHaveBeenCalledWith(
      {
        payment_intent: 'pi_123',
        amount: 7750,
        metadata: {
          refund_id: 'r-1',
          attempt_id: 'a-1',
          booking_reference: 'b-1',
          scope: 'ticket',
          ticket_id: 't-1',
        },
      },
      { idempotencyKey: 'ticket:t1:refund:1' },
    );
  });

  it('forwards a null ticket_id as an empty string', async () => {
    const stripeMock = (service as any).stripeClient;
    stripeMock.refunds = {
      create: vi.fn().mockResolvedValue({ id: 're_2', status: 'pending' }),
    };

    const result = await service.createRefund({
      paymentIntentId: 'pi_123',
      amountPiastres: 5000,
      idempotencyKey: 'booking:b:refund:1',
      metadata: {
        refund_id: 'r-2',
        attempt_id: 'a-2',
        booking_reference: 'b-2',
        scope: 'booking',
        ticket_id: null,
      },
    });

    expect(result).toEqual({ stripeRefundId: 're_2', status: 'pending' });
    expect(stripeMock.refunds.create).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({ ticket_id: '' }),
      }),
      { idempotencyKey: 'booking:b:refund:1' },
    );
  });

  it('propagates Stripe errors as PaymentError DEPENDENCY_UNAVAILABLE', async () => {
    const stripeMock = (service as any).stripeClient;
    stripeMock.refunds = {
      create: vi.fn().mockRejectedValue(new Error('Stripe API unreachable')),
    };

    await expect(
      service.createRefund({
        paymentIntentId: 'pi_123',
        amountPiastres: 1000,
        idempotencyKey: 'k',
        metadata: {
          refund_id: 'r',
          attempt_id: 'a',
          booking_reference: 'b',
          scope: 'ticket',
          ticket_id: 't',
        },
      }),
    ).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
  });
});
