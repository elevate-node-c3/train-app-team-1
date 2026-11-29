import {
  REFUND_COMPLETED_EVENT_TYPE,
  REFUND_COMPLETED_VERSION,
  REFUND_FAILED_EVENT_TYPE,
  REFUND_FAILED_VERSION,
  type RefundCompletedPayloadV1,
  type RefundFailedPayloadV1,
  type EventEnvelope,
} from '@app/contracts';
import { randomUUID } from 'node:crypto';

interface BuildProps<TPayload> {
  eventId: string;
  correlationId: string;
  occurredAt: Date;
  payload: TPayload;
}

export function buildRefundCompleted(props: BuildProps<RefundCompletedPayloadV1>): EventEnvelope<any> {
  return {
    id: props.eventId,
    type: REFUND_COMPLETED_EVENT_TYPE,
    version: REFUND_COMPLETED_VERSION,
    occurredAt: props.occurredAt.toISOString(),
    correlationId: props.correlationId,
    producer: 'payment',
    payload: props.payload,
  };
}

export function buildRefundFailed(props: BuildProps<RefundFailedPayloadV1>): EventEnvelope<any> {
  return {
    id: props.eventId,
    type: REFUND_FAILED_EVENT_TYPE,
    version: REFUND_FAILED_VERSION,
    occurredAt: props.occurredAt.toISOString(),
    correlationId: props.correlationId,
    producer: 'payment',
    payload: props.payload,
  };
}