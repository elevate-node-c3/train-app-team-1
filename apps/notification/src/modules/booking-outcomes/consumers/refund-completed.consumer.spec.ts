import type { Channel, ConsumeMessage } from 'amqplib';
import { describe, expect, it, vi } from 'vitest';

import {
  REFUND_COMPLETED_EVENT_TYPE,
  REFUND_COMPLETED_VERSION,
  REFUND_FAILED_EVENT_TYPE,
  type EventEnvelope,
  type RefundCompletedPayloadV1,
} from '@app/contracts';
import {
  EventConsumerService,
  EventFailureRouter,
  MessageRepublisher,
} from '@app/messaging';
import { PermanentEventError } from '@app/messaging/event-errors.js';

import type { OutboundEmail } from '../../verification-emails/email-sender.js';
import { createBookingOutcomeSubscriptions } from '../booking-outcomes.module.js';
import { BookingRefundedConsumer } from './booking-refunded.consumer.js';
import { RefundCompletedConsumer } from './refund-completed.consumer.js';
import { SeatsChangedConsumer } from './seats-changed.consumer.js';
import { TicketCancelledConsumer } from './ticket-cancelled.consumer.js';

/** The inbox and push write is BookingOutcomeNotificationsService's own
 * concern, with its own spec; here it only has to be present. */
const outcomesStub = () => ({
  record: vi.fn().mockResolvedValue(true),
  noteFailure: vi.fn().mockResolvedValue(undefined),
});

const PAYLOAD: RefundCompletedPayloadV1 = {
  refundId: 'refund-1',
  attemptId: 'attempt-1',
  attemptNumber: 2,
  scope: 'ticket',
  ticketId: 'ticket-1',
  bookingReference: 'booking-1',
  accountId: 'account-1',
  amountPiastres: 7750,
  refundedAtCairoDate: '2026-11-29',
  reconciled: false,
};

function event(overrides: Partial<EventEnvelope> = {}): EventEnvelope {
  return {
    id: 'evt_refund_1',
    type: REFUND_COMPLETED_EVENT_TYPE,
    version: REFUND_COMPLETED_VERSION,
    occurredAt: '2026-11-29T10:00:00.000Z',
    correlationId: 'corr-1',
    producer: 'payment',
    payload: PAYLOAD,
    ...overrides,
  };
}

function harness(language: 'en' | 'ar' = 'en') {
  const recipients = {
    recipientFor: vi
      .fn()
      .mockResolvedValue({ email: 'traveller@example.com', language }),
  };
  const sender = { send: vi.fn().mockResolvedValue(undefined) };
  const consumer = new RefundCompletedConsumer(
    recipients as never,
    sender as never,
    outcomesStub() as never,
  );
  return { consumer, recipients, sender };
}

describe('RefundCompletedConsumer', () => {
  it('sends the confirmed refund details in English', async () => {
    const { consumer, recipients, sender } = harness('en');

    await expect(consumer.handle(event())).resolves.toEqual({
      status: 'handled',
    });

    expect(recipients.recipientFor).toHaveBeenCalledWith('account-1');
    expect(sender.send).toHaveBeenCalledTimes(1);
    const email = sender.send.mock.calls[0][0] as OutboundEmail;
    expect(email.to).toBe('traveller@example.com');
    expect(email.subject).toBe(
      'Your refund for booking booking-1 is confirmed',
    );
    expect(email.text).toContain(
      'Stripe has confirmed your refund of 77.50 EGP for booking booking-1.',
    );
    expect(email.text).toContain('Ticket reference: ticket-1');
    expect(email.text).toContain('Refund amount: 77.50 EGP');
    expect(email.text).toContain('Refund date: 29 Nov, 2026');
    expect(email.text).toContain(
      'Your bank may take some time to show the refund on your statement.',
    );
    expect(email.html).toContain('dir="ltr"');
    expect(email.html).toContain('<strong>77.50 EGP</strong>');
  });

  it('renders the email in Arabic for an Arabic account', async () => {
    const { consumer, sender } = harness('ar');

    await consumer.handle(event());

    const email = sender.send.mock.calls[0][0] as OutboundEmail;
    expect(email.to).toBe('traveller@example.com');
    expect(sender.send).toHaveBeenCalledTimes(1);
    expect(email.subject).toBe('تأكيد استرداد مبلغ الحجز booking-1');
    expect(email.text).toContain(
      'أكد Stripe استرداد مبلغ 77.50 ج.م للحجز booking-1.',
    );
    expect(email.text).toContain('مرجع التذكرة: ticket-1');
    expect(email.text).toContain('المبلغ المسترد: 77.50 ج.م');
    expect(email.text).toContain('تاريخ الاسترداد: 29 نوفمبر 2026');
    expect(email.text).toContain(
      'قد يستغرق ظهور المبلغ المسترد في حسابك البنكي بعض الوقت.',
    );
    expect(email.html).toContain('dir="rtl"');
    expect(email.html).toContain('lang="ar"');
    expect(email.html).toContain('<strong>77.50 ج.م</strong>');
  });

  it('skips booking-scope refunds because booking sends its own email', async () => {
    const { consumer, recipients, sender } = harness();

    await expect(
      consumer.handle(
        event({
          payload: { ...PAYLOAD, scope: 'booking', ticketId: null },
        }),
      ),
    ).resolves.toEqual({
      status: 'skipped',
      skipReason: 'booking_scope_handled_by_booking_refunded',
    });
    expect(recipients.recipientFor).not.toHaveBeenCalled();
    expect(sender.send).not.toHaveBeenCalled();
  });

  it('never emails for a failed refund event', async () => {
    const { consumer, recipients, sender } = harness();

    await expect(
      consumer.handle(event({ type: REFUND_FAILED_EVENT_TYPE })),
    ).rejects.toThrow(PermanentEventError);
    expect(recipients.recipientFor).not.toHaveBeenCalled();
    expect(sender.send).not.toHaveBeenCalled();
  });

  it('dead-letters malformed envelopes and payloads instead of emailing', async () => {
    const { consumer, recipients, sender } = harness();
    const invalidPayloads: unknown[] = [
      { ...PAYLOAD, amountPiastres: 0 },
      { ...PAYLOAD, attemptNumber: 0 },
      { ...PAYLOAD, ticketId: null },
      { ...PAYLOAD, refundedAtCairoDate: '2026-13-01' },
      { ...PAYLOAD, reconciled: 'yes' },
    ];

    for (const payload of invalidPayloads) {
      await expect(consumer.handle(event({ payload }))).rejects.toThrow(
        PermanentEventError,
      );
    }
    await expect(consumer.handle(event({ version: 2 }))).rejects.toThrow(
      PermanentEventError,
    );
    await expect(
      consumer.handle(event({ producer: 'booking' })),
    ).rejects.toThrow(PermanentEventError);

    expect(recipients.recipientFor).not.toHaveBeenCalled();
    expect(sender.send).not.toHaveBeenCalled();
  });

  it('keeps recipient recovery retryable', async () => {
    const recipients = {
      recipientFor: vi
        .fn()
        .mockRejectedValueOnce(new Error('recipient pending'))
        .mockResolvedValue({ email: 'traveller@example.com', language: 'en' }),
    };
    const sender = { send: vi.fn().mockResolvedValue(undefined) };
    const consumer = new RefundCompletedConsumer(
      recipients as never,
      sender as never,
      outcomesStub() as never,
    );

    await expect(consumer.handle(event())).rejects.toThrow('recipient pending');
    expect(sender.send).not.toHaveBeenCalled();
    await expect(consumer.handle(event())).resolves.toEqual({
      status: 'handled',
    });
    expect(sender.send).toHaveBeenCalledTimes(1);
  });

  it('keeps SMTP failure retryable', async () => {
    const recipients = {
      recipientFor: vi
        .fn()
        .mockResolvedValue({ email: 'traveller@example.com', language: 'en' }),
    };
    const sender = {
      send: vi
        .fn()
        .mockRejectedValueOnce(new Error('SMTP unavailable'))
        .mockResolvedValue(undefined),
    };
    const consumer = new RefundCompletedConsumer(
      recipients as never,
      sender as never,
      outcomesStub() as never,
    );

    await expect(consumer.handle(event())).rejects.toThrow('SMTP unavailable');
    await expect(consumer.handle(event())).resolves.toEqual({
      status: 'handled',
    });
    expect(sender.send).toHaveBeenCalledTimes(2);
  });

  it('subscribes the completed refund event with indefinite retry', () => {
    const handler = {} as RefundCompletedConsumer;
    const subscriptions = createBookingOutcomeSubscriptions(
      {} as SeatsChangedConsumer,
      {} as BookingRefundedConsumer,
      {} as TicketCancelledConsumer,
      handler,
    );

    expect(subscriptions).toHaveLength(4);
    expect(subscriptions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          eventType: REFUND_COMPLETED_EVENT_TYPE,
          version: REFUND_COMPLETED_VERSION,
          queueName: 'notification.payment.refund.completed',
          handler,
          retryIndefinitely: true,
        }),
      ]),
    );
  });
});

/**
 * The real consumer runtime over a fake channel, with a processed-event store
 * that behaves like the persistent table: a handled event is never claimed
 * again.
 */
function runtime(send: (email: OutboundEmail) => Promise<void>) {
  const state = new Map<string, { attempts: number; handled: boolean }>();
  const store = {
    claim: vi.fn(async ({ eventId }: { eventId: string }) => {
      const row = state.get(eventId) ?? { attempts: 0, handled: false };
      if (row.handled) return null;
      row.attempts += 1;
      state.set(eventId, row);
      return row.attempts;
    }),
    markHandled: vi.fn(async (eventId: string) => {
      state.get(eventId)!.handled = true;
    }),
    markSkipped: vi.fn(),
    markFailed: vi.fn(async () => {}),
  };
  const confirmChannel = {
    publish: vi.fn(
      (
        _exchange: string,
        _key: string,
        _body: Buffer,
        _o: unknown,
        cb: (e: null) => void,
      ) => {
        cb(null);
        return true;
      },
    ),
    waitForConfirms: vi.fn(async () => {}),
  };
  const amqp = {
    ensureChannel: async () => ({}),
    ensureConfirmChannel: async () => confirmChannel,
    onReconnect: () => () => {},
    registerLivenessProbe: () => () => {},
  } as never;
  const recipients = {
    recipientFor: vi
      .fn()
      .mockResolvedValue({ email: 'traveller@example.com', language: 'en' }),
  };
  const handler = new RefundCompletedConsumer(
    recipients as never,
    { send } as never,
    outcomesStub() as never,
  );
  const subscriptions = createBookingOutcomeSubscriptions(
    {} as SeatsChangedConsumer,
    {} as BookingRefundedConsumer,
    {} as TicketCancelledConsumer,
    handler,
  );
  const subscription = subscriptions.find(
    (entry) => entry.eventType === REFUND_COMPLETED_EVENT_TYPE,
  )!;
  const consumer = new EventConsumerService(
    [subscription],
    amqp,
    store as never,
    { run: async (fn: () => Promise<unknown>) => fn(), set: vi.fn() } as never,
    new EventFailureRouter(new MessageRepublisher(amqp), store as never),
  );
  const channel = { ack: vi.fn(), nack: vi.fn() };
  const deliver = (redelivered = false) =>
    consumer.handleMessage(
      subscription,
      {
        content: Buffer.from(JSON.stringify(event())),
        fields: { redelivered },
        properties: { headers: {}, messageId: 'evt_refund_1' },
      } as unknown as ConsumeMessage,
      channel as unknown as Channel,
    );
  return { deliver, channel };
}

describe('payment.refund.completed delivery', () => {
  it('sends exactly one email when the same event arrives twice', async () => {
    const send = vi.fn(async (_email: OutboundEmail) => {});
    const { deliver, channel } = runtime(send);

    await deliver();
    await deliver(true);

    expect(send).toHaveBeenCalledTimes(1);
    expect(channel.ack).toHaveBeenCalledTimes(2);
  });
});
