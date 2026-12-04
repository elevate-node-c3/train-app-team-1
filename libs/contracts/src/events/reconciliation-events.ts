import type { EventEnvelope } from './event-envelope.js';
import { EVENT_TYPES } from './event-types.js';

export type ReconciliationDiscrepancyCategory =
  | 'CHARGED_WITHOUT_TICKETS'
  | 'TICKETS_WITHOUT_CHARGE'
  | 'REFUND_MISSING_AT_STRIPE'
  | 'REFUND_WEBHOOK_LOST'
  | 'UNMATCHED_STRIPE_REFUND'
  | 'UNMATCHED_STRIPE_CHARGE'
  | 'CHARGE_AMOUNT_MISMATCH'
  | 'REFUND_AMOUNT_MISMATCH'
  | 'REFUND_IDEMPOTENCY_EXPIRED';

export type ReconciliationActorType = 'job' | 'operator';

export interface ReconciliationDiscrepancyFoundPayloadV1 {
  runId: string;
  discrepancyKey: string;
  category: ReconciliationDiscrepancyCategory;
  severity: 'info' | 'warning' | 'critical';
  bookingReference?: string | null;
  paymentReference?: string | null;
  refundId?: string | null;
  stripeObjectId?: string | null;
  reason: string;
  beforeStateJson: string;
  occurredAt: string;
}

export const RECONCILIATION_DISCREPANCY_FOUND_EVENT_TYPE =
  EVENT_TYPES.reconciliationDiscrepancyFound;
export const RECONCILIATION_DISCREPANCY_FOUND_VERSION = 1;
export const RECONCILIATION_DISCREPANCY_FOUND_PAYLOAD_KEYS = [
  'runId',
  'discrepancyKey',
  'category',
  'severity',
  'reason',
  'beforeStateJson',
  'occurredAt',
] as const;

export type ReconciliationDiscrepancyFoundEvent = EventEnvelope<
  typeof RECONCILIATION_DISCREPANCY_FOUND_EVENT_TYPE,
  ReconciliationDiscrepancyFoundPayloadV1
>;

export interface ReconciliationDiscrepancyRepairedPayloadV1 {
  runId: string;
  discrepancyKey: string;
  category: ReconciliationDiscrepancyCategory;
  bookingReference?: string | null;
  paymentReference?: string | null;
  refundId?: string | null;
  stripeObjectId?: string | null;
  reason: string;
  beforeStateJson: string;
  afterStateJson: string;
  actorType: ReconciliationActorType;
  actorAccountId?: string | null;
  occurredAt: string;
}

export const RECONCILIATION_DISCREPANCY_REPAIRED_EVENT_TYPE =
  EVENT_TYPES.reconciliationDiscrepancyRepaired;
export const RECONCILIATION_DISCREPANCY_REPAIRED_VERSION = 1;
export const RECONCILIATION_DISCREPANCY_REPAIRED_PAYLOAD_KEYS = [
  'runId',
  'discrepancyKey',
  'category',
  'reason',
  'beforeStateJson',
  'afterStateJson',
  'actorType',
  'occurredAt',
] as const;

export type ReconciliationDiscrepancyRepairedEvent = EventEnvelope<
  typeof RECONCILIATION_DISCREPANCY_REPAIRED_EVENT_TYPE,
  ReconciliationDiscrepancyRepairedPayloadV1
>;
