import { createHash } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import Stripe from 'stripe';
import { v4 as uuid } from 'uuid';
import { DataSource } from 'typeorm';
import { ErrorCode } from '@app/contracts';
import { currentTraceparent } from '@app/common';
import { PaymentError } from '../../charges/payment-error.js';
import type { PaymentIntentSnapshot } from '../../charges/types/payment-intent.types.js';
import {
  StripeRateLimitedError,
  StripeRateLimiter,
} from '../stripe-rate-limiter.js';
import {
  stripeSettingsFromEnv,
  type StripeSettings,
} from '../../../config/stripe.settings.js';

const TIMEOUT_MS = 2000;
const FAILURE_THRESHOLD = 5;
const RESET_TIMEOUT_MS = 30000;

enum CircuitState {
  CLOSED,
  OPEN,
  HALF_OPEN,
}

/**
 * A request-level Stripe refusal: no Refund object exists, so there is no
 * webhook to wait for. Dispatch failures that may have reached Stripe stay
 * `DEPENDENCY_UNAVAILABLE` and follow the ambiguous replay path instead.
 */
export class StripeRefundRejectedError extends PaymentError {
  constructor(
    readonly failureCode: string,
    readonly failureMessage: string,
    readonly retryable: boolean,
  ) {
    super(ErrorCode.REFUND_NOT_RETRYABLE);
    this.name = 'StripeRefundRejectedError';
  }
}

const DEFINITIVE_REFUND_HTTP_STATUSES = [400, 401, 402, 403, 404, 409] as const;
const RETRYABLE_STRIPE_REFUND_CODES = [
  'card_declined',
  'expired_card',
  'incorrect_cvc',
  'insufficient_funds',
  'processing_error',
] as const;

function definitiveRefundRejection(
  error: unknown,
): StripeRefundRejectedError | null {
  if (!error || typeof error !== 'object') return null;
  const candidate = error as {
    statusCode?: unknown;
    code?: unknown;
    message?: unknown;
  };
  const status = Number(candidate.statusCode);
  if (
    !DEFINITIVE_REFUND_HTTP_STATUSES.some(
      (definitive) => definitive === status,
    )
  ) {
    // 429 and 5xx are transient; a request may still be in flight at Stripe.
    return null;
  }
  const failureCode =
    typeof candidate.code === 'string' && candidate.code.length > 0
      ? candidate.code
      : `stripe_http_${status}`;
  return new StripeRefundRejectedError(
    failureCode,
    typeof candidate.message === 'string'
      ? candidate.message
      : `Stripe rejected the refund request (HTTP ${status})`,
    (RETRYABLE_STRIPE_REFUND_CODES as readonly string[]).includes(failureCode),
  );
}

function rateLimitFromError(error: unknown): StripeRateLimitedError | null {
  if (!error || typeof error !== 'object') return null;
  const candidate = error as {
    statusCode?: unknown;
    code?: unknown;
    type?: unknown;
    headers?: Record<string, unknown>;
  };
  if (
    Number(candidate.statusCode) === 429 ||
    candidate.code === 'rate_limit' ||
    candidate.type === 'StripeRateLimitError'
  ) {
    const retryHeader = candidate.headers?.['retry-after'];
    const retrySeconds =
      typeof retryHeader === 'string' || typeof retryHeader === 'number'
        ? Number(retryHeader)
        : Number.NaN;
    const retryAfterMs =
      Number.isFinite(retrySeconds) && retrySeconds > 0
        ? Math.ceil(retrySeconds * 1000)
        : 1_000;
    return new StripeRateLimitedError(retryAfterMs);
  }
  return null;
}

@Injectable()
export class StripeService {
  private readonly logger = new Logger(StripeService.name);
  private stripe?: Stripe;
  private readonly settings: StripeSettings;
  private readonly refundRateLimiter: StripeRateLimiter;

  private circuitState = CircuitState.CLOSED;
  private failureCount = 0;
  private nextAttempt = 0;

  constructor(private readonly dataSource: DataSource) {
    this.settings = stripeSettingsFromEnv();
    this.refundRateLimiter = new StripeRateLimiter(
      this.settings.refundRps,
      this.settings.refundConcurrency,
    );
  }

  private get stripeClient(): Stripe {
    if (!this.stripe) {
      if (!this.settings.secretKey) {
        throw new Error(
          "Missing required environment variable 'STRIPE_SECRET_KEY'",
        );
      }
      this.stripe = new Stripe(this.settings.secretKey, {
        apiVersion: '2026-11-18.endive',
        timeout: TIMEOUT_MS,
        maxNetworkRetries: 1,
      });
    }
    return this.stripe;
  }

  private async executeWithBreaker<T>(action: () => Promise<T>): Promise<T> {
    const now = Date.now();
    if (this.circuitState === CircuitState.OPEN) {
      if (now < this.nextAttempt) {
        throw new PaymentError(ErrorCode.DEPENDENCY_UNAVAILABLE, 30);
      }
      this.circuitState = CircuitState.HALF_OPEN;
    }

    let timeoutId: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutId = setTimeout(() => {
        reject(new Error('Stripe call timed out'));
      }, TIMEOUT_MS);
    });

    try {
      const result = await Promise.race([action(), timeoutPromise]);
      if (timeoutId) clearTimeout(timeoutId);
      this.onSuccess();
      return result;
    } catch (error: unknown) {
      if (timeoutId) clearTimeout(timeoutId);
      if (error instanceof StripeRefundRejectedError) throw error;
      if (error instanceof StripeRateLimitedError) throw error;
      const rateLimited = rateLimitFromError(error);
      if (rateLimited) throw rateLimited;
      this.onFailure();
      this.logger.error('Stripe call failed');
      throw new PaymentError(ErrorCode.DEPENDENCY_UNAVAILABLE, 30);
    }
  }

  private onSuccess(): void {
    this.failureCount = 0;
    this.circuitState = CircuitState.CLOSED;
  }

  private onFailure(): void {
    this.failureCount++;
    if (
      this.failureCount >= FAILURE_THRESHOLD ||
      this.circuitState === CircuitState.HALF_OPEN
    ) {
      this.circuitState = CircuitState.OPEN;
      this.nextAttempt = Date.now() + RESET_TIMEOUT_MS;
      this.logger.warn(
        `Stripe circuit breaker tripped OPEN until ${new Date(this.nextAttempt).toISOString()}`,
      );
    }
  }

  async getOrCreateCustomer(accountId: string): Promise<string> {
    const idempotencyKey = `enr_cust_${createHash('sha256')
      .update(`customer:${accountId}`)
      .digest('hex')
      .slice(0, 32)}`;

    return await this.dataSource.transaction(async (manager) => {
      await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        accountId,
      ]);

      const existing = (await manager.query(
        'SELECT stripe_customer_id FROM payment_customer WHERE account_id = $1',
        [accountId],
      )) as Array<{ stripe_customer_id: string }>;
      if (existing[0]?.stripe_customer_id) {
        return existing[0].stripe_customer_id;
      }

      const stripeCustomer = await this.executeWithBreaker(async () => {
        return await this.stripeClient.customers.create(
          { metadata: { accountId } },
          { idempotencyKey },
        );
      });

      const inserted = (await manager.query(
        `INSERT INTO payment_customer (id, account_id, stripe_customer_id)
         VALUES ($1, $2, $3)
         ON CONFLICT (account_id) DO UPDATE SET account_id = EXCLUDED.account_id
         RETURNING stripe_customer_id`,
        [uuid(), accountId, stripeCustomer.id],
      )) as Array<{ stripe_customer_id: string }>;

      return inserted[0].stripe_customer_id;
    });
  }

  async createSetupIntent(stripeCustomerId: string): Promise<{
    setupIntentId: string;
    clientSecret: string;
    publishableKey: string;
  }> {
    const setupIntent = await this.executeWithBreaker(async () => {
      return await this.stripeClient.setupIntents.create({
        customer: stripeCustomerId,
        usage: 'off_session',
        automatic_payment_methods: {
          enabled: true,
          allow_redirects: 'never',
        },
      });
    });

    if (!setupIntent.client_secret) {
      throw new PaymentError(ErrorCode.DEPENDENCY_UNAVAILABLE, 30);
    }

    return {
      setupIntentId: setupIntent.id,
      clientSecret: setupIntent.client_secret,
      publishableKey: this.settings.publishableKey,
    };
  }

  async retrieveSetupIntent(
    setupIntentId: string,
  ): Promise<Stripe.SetupIntent> {
    return await this.executeWithBreaker(async () => {
      return await this.stripeClient.setupIntents.retrieve(setupIntentId, {
        expand: ['payment_method'],
      });
    });
  }

  async detachPaymentMethod(
    paymentMethodId: string,
    stripeCustomerId: string,
  ): Promise<void> {
    const paymentMethod = await this.executeWithBreaker(async () => {
      return await this.stripeClient.paymentMethods.retrieve(paymentMethodId);
    });
    const currentCustomerId =
      typeof paymentMethod.customer === 'string'
        ? paymentMethod.customer
        : paymentMethod.customer?.id;
    if (!currentCustomerId) return;
    if (currentCustomerId !== stripeCustomerId) {
      throw new PaymentError(ErrorCode.RESOURCE_NOT_FOUND);
    }

    await this.executeWithBreaker(async () => {
      return await this.stripeClient.paymentMethods.detach(paymentMethodId);
    });
  }

  /**
   * Replay a creation request using the booking-derived key. The durable
   * PaymentIntentService owns recovery once Stripe's key may have expired.
   */
  async createOrRetrievePaymentIntent(input: {
    bookingReference: string;
    paymentReference: string;
    amountPiastres: number;
    currency: string;
    customerId: string;
    paymentMethodId: string;
    idempotencyKey: string;
  }): Promise<PaymentIntentSnapshot> {
    // Stripe's webhook arrives as a brand-new request, so the trace that
    // created the intent travels with the intent to be linked back to
    // (TA-116). Omitted when nothing is traced: Stripe rejects a null value.
    const traceparent = currentTraceparent();

    const intent = await this.executeWithBreaker(async () => {
      const created = await this.stripeClient.paymentIntents.create(
        {
          amount: input.amountPiastres,
          currency: input.currency.toLowerCase(),
          ...(input.customerId ? { customer: input.customerId } : {}),
          metadata: {
            bookingReference: input.bookingReference,
            paymentReference: input.paymentReference,
            ...(traceparent ? { traceparent } : {}),
          },
          automatic_payment_methods: {
            enabled: true,
            allow_redirects: 'never',
          },
          ...(input.paymentMethodId
            ? { payment_method: input.paymentMethodId }
            : {}),
        },
        { idempotencyKey: input.idempotencyKey },
      );
      return created;
    });

    return this.paymentIntentSnapshot(intent);
  }

  async retrievePaymentIntent(
    intentId: string,
  ): Promise<PaymentIntentSnapshot> {
    const intent = await this.executeWithBreaker(
      async () => await this.stripeClient.paymentIntents.retrieve(intentId),
    );

    return this.paymentIntentSnapshot(intent);
  }

  async findPaymentIntentsForBooking(
    bookingReference: string,
  ): Promise<PaymentIntentSnapshot[]> {
    const result = await this.executeWithBreaker(() =>
      this.stripeClient.paymentIntents.search({
        query: `metadata['bookingReference']:'${bookingReference}'`,
        limit: 2,
      }),
    );
    return result.data.map((intent) => this.paymentIntentSnapshot(intent));
  }

  async cancelPaymentIntent(
    intentId: string,
    bookingReference: string,
  ): Promise<PaymentIntentSnapshot> {
    const intent = await this.executeWithBreaker(() =>
      this.stripeClient.paymentIntents.cancel(
        intentId,
        {},
        { idempotencyKey: `booking:${bookingReference}:cancel` },
      ),
    );
    return this.paymentIntentSnapshot(intent);
  }

  private paymentIntentSnapshot(
    intent: Stripe.PaymentIntent,
  ): PaymentIntentSnapshot {
    const active = [
      'requires_payment_method',
      'requires_confirmation',
      'requires_action',
    ].includes(intent.status);
    return {
      id: intent.id,
      clientSecret: active ? (intent.client_secret ?? '') : '',
      status: intent.status,
      amount: intent.amount,
      currency: intent.currency,
      amountReceived: intent.amount_received,
      metadata: intent.metadata ?? {},
    };
  }

  constructEvent(payload: Buffer | string, signature: string): Stripe.Event {
    return this.stripeClient.webhooks.constructEvent(
      payload,
      signature,
      this.settings.webhookSecret,
    );
  }

  async retrieveRefund(refundId: string): Promise<Stripe.Refund> {
    return await this.executeWithBreaker(async () => {
      return await this.stripeClient.refunds.retrieve(refundId);
    });
  }

  async listRefundsByCharge(
    chargeId: string,
    startingAfter?: string,
  ): Promise<{ data: Stripe.Refund[]; hasMore: boolean }> {
    const result = await this.executeWithBreaker(async () => {
      return await this.stripeClient.refunds.list({
        charge: chargeId,
        limit: 100,
        ...(startingAfter ? { starting_after: startingAfter } : {}),
      });
    });
    return { data: result.data, hasMore: result.has_more };
  }

  async listPaymentIntentsWindow(input: {
    createdGte: number;
    createdLte: number;
    startingAfter?: string;
    limit?: number;
  }): Promise<{ data: Stripe.PaymentIntent[]; hasMore: boolean }> {
    const result = await this.executeWithBreaker(async () => {
      return await this.stripeClient.paymentIntents.list({
        created: { gte: input.createdGte, lte: input.createdLte },
        limit: input.limit ?? 100,
        ...(input.startingAfter ? { starting_after: input.startingAfter } : {}),
      });
    });
    return { data: result.data, hasMore: result.has_more };
  }

  async listRefundsWindow(input: {
    createdGte: number;
    createdLte: number;
    startingAfter?: string;
    limit?: number;
  }): Promise<{ data: Stripe.Refund[]; hasMore: boolean }> {
    const result = await this.executeWithBreaker(async () => {
      return await this.stripeClient.refunds.list({
        created: { gte: input.createdGte, lte: input.createdLte },
        limit: input.limit ?? 100,
        ...(input.startingAfter ? { starting_after: input.startingAfter } : {}),
      });
    });
    return { data: result.data, hasMore: result.has_more };
  }

  async listRefundsByPaymentIntent(
    paymentIntentId: string,
    startingAfter?: string,
  ): Promise<{ data: Stripe.Refund[]; hasMore: boolean }> {
    const result = await this.executeWithBreaker(async () => {
      return await this.stripeClient.refunds.list({
        payment_intent: paymentIntentId,
        limit: 100,
        ...(startingAfter ? { starting_after: startingAfter } : {}),
      });
    });
    return { data: result.data, hasMore: result.has_more };
  }

  async createRefund(input: {
    paymentIntentId: string;
    amountPiastres: number;
    idempotencyKey: string;
    metadata: {
      refund_id: string;
      attempt_id: string;
      booking_reference: string;
      scope: string;
      ticket_id: string | null;
    };
  }): Promise<{ stripeRefundId: string; status: string }> {
    const release = await this.refundRateLimiter.acquire();
    try {
      const refund = await this.executeWithBreaker(async () => {
        try {
          return await this.stripeClient.refunds.create(
            {
              payment_intent: input.paymentIntentId,
              amount: input.amountPiastres,
              metadata: {
                refund_id: input.metadata.refund_id,
                attempt_id: input.metadata.attempt_id,
                booking_reference: input.metadata.booking_reference,
                scope: input.metadata.scope,
                ticket_id: input.metadata.ticket_id ?? '',
              },
            },
            { idempotencyKey: input.idempotencyKey },
          );
        } catch (error: unknown) {
          const rateLimited = rateLimitFromError(error);
          if (rateLimited) throw rateLimited;
          const rejected = definitiveRefundRejection(error);
          if (rejected) throw rejected;
          throw error;
        }
      });
      return { stripeRefundId: refund.id, status: refund.status ?? 'pending' };
    } finally {
      release();
    }
  }
}
