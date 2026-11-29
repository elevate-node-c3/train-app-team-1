import { isISO8601, isUUID } from 'class-validator';
import {
  REFUND_COMPLETED_EVENT_TYPE,
  REFUND_COMPLETED_VERSION,
  REFUND_FAILED_EVENT_TYPE,
  REFUND_FAILED_VERSION,
  type EventEnvelope,
  type RefundCompletedPayloadV1,
  type RefundFailedPayloadV1,
  type RefundScope,
} from '@app/contracts';
import { PermanentEventError } from '@app/messaging/event-errors.js';

function invalid(message: string): never {
  throw new PermanentEventError(message, 'invalid-payload');
}

function isCairoDate(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

export function parseRefundCompletedEvent(
  envelope: EventEnvelope,
): RefundCompletedPayloadV1 {
  if (
    envelope.type !== REFUND_COMPLETED_EVENT_TYPE ||
    envelope.version !== REFUND_COMPLETED_VERSION ||
    envelope.producer !== 'payment' ||
    !isISO8601(envelope.occurredAt, { strict: true, strictSeparator: true })
  )
    invalid('Invalid payment.refund.completed envelope.');

  const value = envelope.payload;
  if (!value || typeof value !== 'object' || Array.isArray(value))
    invalid('Invalid payment.refund.completed payload.');
  const record = value as Record<string, unknown>;

  const scope = record.scope as RefundScope;
  if (scope !== 'ticket' && scope !== 'booking') invalid('Invalid scope.');

  const ticketId = record.ticketId;
  if (ticketId !== null && (typeof ticketId !== 'string' || !isUUID(ticketId))) invalid('Invalid ticketId.');

  if (
    typeof record.refundId !== 'string' ||
    !isUUID(record.refundId) ||
    (record.attemptId !== null && (typeof record.attemptId !== 'string' || !isUUID(record.attemptId))) ||
    !Number.isSafeInteger(record.attemptNumber) ||
    (record.attemptNumber as number) < 0 ||
    typeof record.bookingReference !== 'string' ||
    !isUUID(record.bookingReference) ||
    typeof record.accountId !== 'string' ||
    record.accountId.length === 0 ||
    !Number.isSafeInteger(record.amountPiastres) ||
    (record.amountPiastres as number) <= 0 ||
    !isCairoDate(record.refundedAtCairoDate) ||
    typeof record.reconciled !== 'boolean'
  )
    invalid('Invalid payment.refund.completed payload.');

  return {
    refundId: record.refundId as string,
    attemptId: record.attemptId as string | null,
    attemptNumber: record.attemptNumber as number,
    scope,
    ticketId: ticketId as string | null,
    bookingReference: record.bookingReference as string,
    accountId: record.accountId as string,
    amountPiastres: record.amountPiastres as number,
    refundedAtCairoDate: record.refundedAtCairoDate as string,
    reconciled: record.reconciled as boolean,
  };
}

export function parseRefundFailedEvent(
  envelope: EventEnvelope,
): RefundFailedPayloadV1 {
  if (
    envelope.type !== REFUND_FAILED_EVENT_TYPE ||
    envelope.version !== REFUND_FAILED_VERSION ||
    envelope.producer !== 'payment' ||
    !isISO8601(envelope.occurredAt, { strict: true, strictSeparator: true })
  )
    invalid('Invalid payment.refund.failed envelope.');

  const value = envelope.payload;
  if (!value || typeof value !== 'object' || Array.isArray(value))
    invalid('Invalid payment.refund.failed payload.');
  const record = value as Record<string, unknown>;

  const scope = record.scope as RefundScope;
  if (scope !== 'ticket' && scope !== 'booking') invalid('Invalid scope.');

  const ticketId = record.ticketId;
  if (ticketId !== null && (typeof ticketId !== 'string' || !isUUID(ticketId))) invalid('Invalid ticketId.');

  if (
    typeof record.refundId !== 'string' ||
    !isUUID(record.refundId) ||
    (record.attemptId !== null && (typeof record.attemptId !== 'string' || !isUUID(record.attemptId))) ||
    !Number.isSafeInteger(record.attemptNumber) ||
    (record.attemptNumber as number) < 0 ||
    typeof record.bookingReference !== 'string' ||
    !isUUID(record.bookingReference) ||
    typeof record.accountId !== 'string' ||
    record.accountId.length === 0 ||
    !Number.isSafeInteger(record.amountPiastres) ||
    (record.amountPiastres as number) <= 0 ||
    typeof record.failureCode !== 'string' ||
    typeof record.failureMessage !== 'string' ||
    typeof record.retryable !== 'boolean'
  )
    invalid('Invalid payment.refund.failed payload.');

  return {
    refundId: record.refundId as string,
    attemptId: record.attemptId as string | null,
    attemptNumber: record.attemptNumber as number,
    scope,
    ticketId: ticketId as string | null,
    bookingReference: record.bookingReference as string,
    accountId: record.accountId as string,
    amountPiastres: record.amountPiastres as number,
    failureCode: record.failureCode as string,
    failureMessage: record.failureMessage as string,
    retryable: record.retryable as boolean,
  };
}