import { BadRequestException } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Stripe from 'stripe';
import { StripeWebhookController } from './stripe-webhook.controller.js';
import type { SavedCardsService } from '../services/saved-cards.service.js';
import { StripeService } from '../services/stripe.service.js';
import type { DataSource } from 'typeorm';
import type { RefundWebhookService } from '../../charges/services/refund-webhook.service.js';
import type { ChargeWebhookService } from '../../charges/services/charge-webhook.service.js';

describe('StripeWebhookController', () => {
  afterEach(() => vi.unstubAllEnvs());
  const event = {
    type: 'setup_intent.succeeded',
    data: { object: { id: 'seti_test' } },
  } as unknown as Stripe.Event;

  it('returns a bad request only when Stripe signature verification fails', async () => {
    const constructEvent = vi.fn(() => {
      throw new Error('invalid signature');
    });
    const handleWebhookEvent = vi.fn();
    const controller = new StripeWebhookController(
      { constructEvent } as unknown as StripeService,
      { handleWebhookEvent } as unknown as SavedCardsService,
      { record: vi.fn() } as unknown as ChargeWebhookService,
      { record: vi.fn() } as unknown as RefundWebhookService,
    );

    await expect(
      controller.handleStripeWebhook(
        { rawBody: Buffer.from('{}') } as never,
        'invalid',
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(handleWebhookEvent).not.toHaveBeenCalled();
  });

  it('rejoins the trace that created the intent, and names the booking', async () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'http://127.0.0.1:1';
    await import('@app/common/tracing/tracing.js');
    const { context, propagation, trace } = await import('@opentelemetry/api');
    const { BOOKING_REFERENCE_ATTRIBUTE } = await import('@app/common');

    const traceId = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
    const charged = {
      type: 'payment_intent.succeeded',
      data: {
        object: {
          id: 'pi_test',
          metadata: {
            bookingReference: 'ENR-5',
            traceparent: `00-${traceId}-ffffffffffffffff-01`,
          },
        },
      },
    } as unknown as Stripe.Event;

    let observed: { traceId?: string; reference?: string } = {};
    const controller = new StripeWebhookController(
      { constructEvent: () => charged } as unknown as StripeService,
      { handleWebhookEvent: vi.fn() } as unknown as SavedCardsService,
      {
        record: async () => {
          observed = {
            traceId: trace.getSpanContext(context.active())?.traceId,
            reference: propagation
              .getActiveBaggage()
              ?.getEntry(BOOKING_REFERENCE_ATTRIBUTE)?.value,
          };
        },
      } as unknown as ChargeWebhookService,
      { record: vi.fn() } as unknown as RefundWebhookService,
    );

    await expect(
      controller.handleStripeWebhook(
        { rawBody: Buffer.from('{}') } as never,
        'valid-signature',
      ),
    ).resolves.toEqual({ received: true });

    // Stripe's delivery is a new request; the work still belongs to the
    // booking's original trace.
    expect(observed.traceId).toBe(traceId);
    expect(observed.reference).toBe('ENR-5');
  });

  it('still records an event whose metadata carries no trace', async () => {
    const record = vi.fn();
    const controller = new StripeWebhookController(
      {
        constructEvent: () => ({
          type: 'payment_intent.succeeded',
          data: { object: { id: 'pi_test', metadata: {} } },
        }),
      } as unknown as StripeService,
      { handleWebhookEvent: vi.fn() } as unknown as SavedCardsService,
      { record } as unknown as ChargeWebhookService,
      { record: vi.fn() } as unknown as RefundWebhookService,
    );

    await expect(
      controller.handleStripeWebhook(
        { rawBody: Buffer.from('{}') } as never,
        'valid-signature',
      ),
    ).resolves.toEqual({ received: true });
    expect(record).toHaveBeenCalledTimes(1);
  });

  it('lets processing failures propagate so Stripe can retry delivery', async () => {
    const processingError = new Error('payment database unavailable');
    const constructEvent = vi.fn().mockReturnValue(event);
    const handleWebhookEvent = vi.fn().mockRejectedValue(processingError);
    const controller = new StripeWebhookController(
      { constructEvent } as unknown as StripeService,
      { handleWebhookEvent } as unknown as SavedCardsService,
      { record: vi.fn() } as unknown as ChargeWebhookService,
      { record: vi.fn() } as unknown as RefundWebhookService,
    );

    await expect(
      controller.handleStripeWebhook(
        { rawBody: Buffer.from('{}') } as never,
        'valid-signature',
      ),
    ).rejects.toBe(processingError);
  });

  it('uses the real SDK signature verifier before durably acknowledging a charge event', async () => {
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_validForSignatureTests');
    vi.stubEnv('STRIPE_WEBHOOK_SECRET', 'whsec_signaturetest');
    const service = new StripeService({} as DataSource);
    const record = vi.fn().mockResolvedValue('recorded');
    const controller = new StripeWebhookController(
      service,
      {} as SavedCardsService,
      { record } as unknown as ChargeWebhookService,
      { record: vi.fn() } as unknown as RefundWebhookService,
    );
    const payload = JSON.stringify({
      id: 'evt_verified',
      type: 'payment_intent.succeeded',
      data: {
        object: {
          id: 'pi_1',
          status: 'succeeded',
          amount: 6955,
          amount_received: 6955,
          currency: 'egp',
        },
      },
    });
    const signature = Stripe.webhooks.generateTestHeaderString({
      payload,
      secret: 'whsec_signaturetest',
    });
    await expect(
      controller.handleStripeWebhook(
        { rawBody: Buffer.from(payload) } as never,
        signature,
      ),
    ).resolves.toEqual({ received: true });
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'evt_verified' }),
    );
    record.mockClear();
    await expect(
      controller.handleStripeWebhook(
        { rawBody: Buffer.from(payload.replace('6955', '1')) } as never,
        signature,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(record).not.toHaveBeenCalled();
  });

  it('does not acknowledge a verified charge when durable inbox persistence fails', async () => {
    const error = new Error('inbox database unavailable');
    const controller = new StripeWebhookController(
      {
        constructEvent: () => ({ ...event, type: 'payment_intent.succeeded' }),
      } as unknown as StripeService,
      {} as SavedCardsService,
      {
        record: vi.fn().mockRejectedValue(error),
      } as unknown as ChargeWebhookService,
      { record: vi.fn() } as unknown as RefundWebhookService,
    );
    await expect(
      controller.handleStripeWebhook(
        { rawBody: Buffer.from('{}') } as never,
        'valid',
      ),
    ).rejects.toBe(error);
  });
});
