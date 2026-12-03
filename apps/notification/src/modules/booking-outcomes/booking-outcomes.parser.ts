import {
  BOOKING_REFUNDED_EVENT_TYPE,
  BOOKING_REFUNDED_VERSION,
  BOOKING_SEATS_CHANGED_EVENT_TYPE,
  BOOKING_SEATS_CHANGED_VERSION,
  REFUND_COMPLETED_EVENT_TYPE,
  REFUND_COMPLETED_VERSION,
  TICKET_CANCELLED_EVENT_TYPE,
  TICKET_CANCELLED_VERSION,
  type BookingRefundedPayloadV1,
  type BookingSeatsChangedPayloadV1,
  type EventEnvelope,
  type RefundCompletedPayloadV1,
  type RefundScope,
  type RefundSource,
  type TicketCancelledPayloadV1,
} from '@app/contracts';
import { PermanentEventError } from '@app/messaging/event-errors.js';

function invalid(message: string): never {
  throw new PermanentEventError(message, 'invalid-payload');
}

const CAIRO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function isCairoCivilDate(value: unknown): value is string {
  if (typeof value !== 'string' || !CAIRO_DATE.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

export function parseBookingSeatsChangedEvent(
  envelope: EventEnvelope,
): BookingSeatsChangedPayloadV1 {
  if (
    envelope.type !== BOOKING_SEATS_CHANGED_EVENT_TYPE ||
    envelope.version !== BOOKING_SEATS_CHANGED_VERSION ||
    envelope.producer !== 'booking'
  )
    invalid('Invalid booking.seats-changed envelope.');

  const payload = envelope.payload;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload))
    invalid('Invalid booking.seats-changed payload.');
  const record = payload as Record<string, unknown>;

  if (
    typeof record.bookingReference !== 'string' ||
    typeof record.accountId !== 'string' ||
    !Array.isArray(record.seats) ||
    record.seats.length === 0
  )
    invalid('Invalid booking.seats-changed payload.');

  const seats = record.seats.map((value: unknown) => {
    if (!value || typeof value !== 'object' || Array.isArray(value))
      invalid('Invalid booking.seats-changed seat.');
    const seat = value as Record<string, unknown>;
    if (
      typeof seat.passengerRef !== 'string' ||
      typeof seat.tripId !== 'string' ||
      !Number.isSafeInteger(seat.coachNumber) ||
      typeof seat.seatNumber !== 'string'
    )
      invalid('Invalid booking.seats-changed seat.');
    return {
      passengerRef: seat.passengerRef,
      tripId: seat.tripId,
      coachNumber: seat.coachNumber as number,
      seatNumber: seat.seatNumber,
    };
  });

  return {
    bookingReference: record.bookingReference,
    accountId: record.accountId,
    seats,
  };
}

export function parseBookingRefundedEvent(
  envelope: EventEnvelope,
): BookingRefundedPayloadV1 {
  if (
    envelope.type !== BOOKING_REFUNDED_EVENT_TYPE ||
    envelope.version !== BOOKING_REFUNDED_VERSION ||
    envelope.producer !== 'booking'
  )
    invalid('Invalid booking.refunded envelope.');

  const payload = envelope.payload;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload))
    invalid('Invalid booking.refunded payload.');
  const record = payload as Record<string, unknown>;

  if (
    typeof record.bookingReference !== 'string' ||
    typeof record.accountId !== 'string' ||
    !Number.isSafeInteger(record.amountPiastres) ||
    (record.amountPiastres as number) <= 0 ||
    record.reasonKey !== 'REASON_NO_SEATS_AFTER_LATE_PAYMENT'
  )
    invalid('Invalid booking.refunded payload.');

  return {
    bookingReference: record.bookingReference,
    accountId: record.accountId,
    amountPiastres: record.amountPiastres as number,
    reasonKey: 'REASON_NO_SEATS_AFTER_LATE_PAYMENT',
  };
}

export function parseRefundCompletedEvent(
  envelope: EventEnvelope,
): RefundCompletedPayloadV1 {
  if (
    envelope.type !== REFUND_COMPLETED_EVENT_TYPE ||
    envelope.version !== REFUND_COMPLETED_VERSION ||
    envelope.producer !== 'payment'
  )
    invalid('Invalid payment.refund.completed envelope.');

  const payload = envelope.payload;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload))
    invalid('Invalid payment.refund.completed payload.');
  const record = payload as Record<string, unknown>;

  const scope = record.scope;
  const attemptId = record.attemptId;
  const ticketId = record.ticketId;
  const source = record.source;
  if (
    typeof record.refundId !== 'string' ||
    record.refundId.length === 0 ||
    (attemptId !== null &&
      (typeof attemptId !== 'string' || attemptId.length === 0)) ||
    !Number.isSafeInteger(record.attemptNumber) ||
    (record.attemptNumber as number) < 1 ||
    (scope !== 'ticket' && scope !== 'booking') ||
    (ticketId !== null &&
      (typeof ticketId !== 'string' || ticketId.length === 0)) ||
    (scope === 'ticket' && ticketId === null) ||
    typeof record.bookingReference !== 'string' ||
    record.bookingReference.length === 0 ||
    typeof record.accountId !== 'string' ||
    record.accountId.length === 0 ||
    !Number.isSafeInteger(record.amountPiastres) ||
    (record.amountPiastres as number) <= 0 ||
    !isCairoCivilDate(record.refundedAtCairoDate) ||
    typeof record.reconciled !== 'boolean' ||
    (source !== undefined &&
      source !== 'ticket_cancellation' &&
      source !== 'trip_cancellation' &&
      source !== 'booking_refund')
  )
    invalid('Invalid payment.refund.completed payload.');

  return {
    refundId: record.refundId,
    attemptId: attemptId as string | null,
    attemptNumber: record.attemptNumber as number,
    scope: scope as RefundScope,
    ticketId: ticketId as string | null,
    bookingReference: record.bookingReference,
    accountId: record.accountId,
    amountPiastres: record.amountPiastres as number,
    refundedAtCairoDate: record.refundedAtCairoDate,
    reconciled: record.reconciled,
    ...(source === undefined ? {} : { source: source as RefundSource }),
  };
}

export function parseTicketCancelledEvent(
  envelope: EventEnvelope,
): TicketCancelledPayloadV1 {
  if (
    envelope.type !== TICKET_CANCELLED_EVENT_TYPE ||
    envelope.version !== TICKET_CANCELLED_VERSION ||
    envelope.producer !== 'booking'
  )
    invalid('Invalid ticket.cancelled envelope.');

  const payload = envelope.payload;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload))
    invalid('Invalid ticket.cancelled payload.');
  const record = payload as Record<string, unknown>;

  if (
    typeof record.ticketId !== 'string' ||
    record.ticketId.length === 0 ||
    typeof record.bookingReference !== 'string' ||
    record.bookingReference.length === 0 ||
    typeof record.passengerRef !== 'string' ||
    record.passengerRef.length === 0 ||
    typeof record.tripId !== 'string' ||
    record.tripId.length === 0 ||
    !Number.isSafeInteger(record.coachNumber) ||
    (record.coachNumber as number) <= 0 ||
    typeof record.seatNumber !== 'string' ||
    record.seatNumber.length === 0 ||
    typeof record.accountId !== 'string' ||
    record.accountId.length === 0 ||
    !Number.isSafeInteger(record.refundPiastres) ||
    (record.refundPiastres as number) <= 0 ||
    typeof record.paymentReference !== 'string' ||
    record.paymentReference.length === 0
  )
    invalid('Invalid ticket.cancelled payload.');

  return {
    ticketId: record.ticketId,
    bookingReference: record.bookingReference,
    passengerRef: record.passengerRef,
    tripId: record.tripId,
    coachNumber: record.coachNumber as number,
    seatNumber: record.seatNumber,
    accountId: record.accountId,
    refundPiastres: record.refundPiastres as number,
    paymentReference: record.paymentReference,
  };
}
