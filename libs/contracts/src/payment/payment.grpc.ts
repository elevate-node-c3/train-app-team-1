import type { Metadata } from '@grpc/grpc-js';
import type { Observable } from 'rxjs';
import { getProtoPath } from '../proto-path.js';

export const PAYMENT_PACKAGE_NAME = 'train.payment.v1';
export const PAYMENT_SERVICE_NAME = 'PaymentService';

export function getPaymentProtoPath(): string {
  return getProtoPath('payment.proto');
}

export interface StartChargeRequest {
  bookingReference: string;
  amountPiastres: number;
  currency: string;
  idempotencyKey: string;
  accountId: string;
  savedCardId?: string;
}

export interface StartChargeResponse {
  paymentReference: string;
  status: string;
  /** The Stripe client secret for the browser; never logged. Empty until created. */
  clientSecret?: string;
}

export interface CancelChargeRequest {
  bookingReference: string;
  paymentReference: string;
  idempotencyKey: string;
}

export interface CancelChargeResponse {
  status: string;
}

/**
 * amountPiastres is booking's decision, e.g. one ticket's fare share (TA-109);
 * payment never recalculates it. TA-110 owns the Stripe call; until then payment
 * records the refund and returns a synthetic reference.
 */
export interface RefundChargeRequest {
  bookingReference: string;
  paymentReference: string;
  idempotencyKey: string;
  /** What booking decided to return, not the whole charge by default. */
  amountPiastres: number;
  accountId: string;
}

/** status is PENDING, ALREADY_PENDING, REFUNDED, or NOT_REFUNDABLE. */
export interface RefundChargeResponse {
  status: string;
  refundId: string | null;
  amountPiastres: number;
  failureCode: string;
  refundedAtCairoDate: string;
}

export interface ListFailedRefundsRequest {
  limit?: number;
}

export interface FailedRefundSummary {
  refundId: string;
  bookingReference: string;
  ticketId: string | null;
  scope: string;
  amountPiastres: number;
  failureCode: string;
  failureMessage: string;
  retryable: boolean;
  attemptNumber: number;
  createdAt: string;
}

export interface ListFailedRefundsResponse {
  refunds: FailedRefundSummary[];
}

export interface RetryRefundRequest {
  refundId: string;
}

export interface RetryRefundResponse {
  refundId: string;
  status: string;
  attemptNumber: number;
}

export interface CreateSetupIntentRequest {
  accountId: string;
}

export interface CreateSetupIntentResponse {
  setupIntentId: string;
  clientSecret: string;
  publishableKey: string;
}

export interface ConfirmSetupRequest {
  accountId: string;
  setupIntentId: string;
}

export interface ListSavedCardsRequest {
  accountId: string;
}

export interface SavedCardItem {
  id: string;
  brand: string;
  last4: string;
  expMonth: number;
  expYear: number;
  cardholderName: string;
  isDefault: boolean;
  canPay: boolean;
  isExpired: boolean;
  createdAt: string;
}

export interface ListSavedCardsResponse {
  cards: SavedCardItem[];
}

export interface SavedCardResponse {
  card: SavedCardItem;
}

export interface DeleteSavedCardRequest {
  accountId: string;
  cardId: string;
}

export interface DeleteSavedCardResponse {
  success: boolean;
}

export interface RunReconciliationRequest {
  window?: string;
  actorAccountId?: string;
}

export interface ReconciliationRunSummary {
  id: string;
  windowType: string;
  windowFrom: string;
  windowTo: string;
  graceCutoff: string;
  status: string;
  actorType: string;
  actorAccountId: string;
  correlationId: string;
  stripeIntentsScanned: number;
  stripeRefundsScanned: number;
  findingsCount: number;
  repairsCount: number;
  failureReason: string;
  startedAt: string;
  finishedAt: string;
}

export interface RunReconciliationResponse {
  run: ReconciliationRunSummary;
}

export interface GetReconciliationReportRequest {
  fromIso?: string;
  toIso?: string;
  category?: string;
  action?: string;
  actorType?: string;
  limit?: number;
}

export interface ReconciliationAuditItem {
  id: string;
  runId: string;
  discrepancyKey: string;
  category: string;
  action: string;
  bookingReference: string;
  paymentReference: string;
  refundId: string;
  stripeObjectId: string;
  reason: string;
  beforeStateJson: string;
  afterStateJson: string;
  actorType: string;
  actorAccountId: string;
  correlationId: string;
  occurredAt: string;
}

export interface ReconciliationFindingItem {
  id: string;
  discrepancyKey: string;
  category: string;
  status: string;
  bookingReference: string;
  paymentReference: string;
  refundId: string;
  stripeObjectId: string;
  reason: string;
  beforeStateJson: string;
  afterStateJson: string;
  actorType: string;
  actorAccountId: string;
  firstDetectedAt: string;
  lastDetectedAt: string;
  repairedAt: string;
}

export interface GetReconciliationReportResponse {
  runs: ReconciliationRunSummary[];
  entries: ReconciliationAuditItem[];
  findings: ReconciliationFindingItem[];
}

export interface GetRefundStatusRequest {
  refundId?: string;
  requestKey?: string;
  ticketId?: string;
}

export interface GetRefundStatusResponse {
  found: boolean;
  refundId: string;
  status: string;
  amountPiastres: number;
  refundedAtCairoDate: string;
  failureCode: string;
  attemptNumber: number;
}

export interface PaymentGrpcService {
  startCharge(
    request: StartChargeRequest,
    metadata?: Metadata,
    options?: Record<string, unknown>,
  ): Observable<StartChargeResponse>;
  cancelCharge(
    request: CancelChargeRequest,
    metadata?: Metadata,
    options?: Record<string, unknown>,
  ): Observable<CancelChargeResponse>;
  refundCharge(
    request: RefundChargeRequest,
    metadata?: Metadata,
    options?: Record<string, unknown>,
  ): Observable<RefundChargeResponse>;
  listFailedRefunds(
    request: ListFailedRefundsRequest,
    metadata?: Metadata,
    options?: Record<string, unknown>,
  ): Observable<ListFailedRefundsResponse>;
  retryRefund(
    request: RetryRefundRequest,
    metadata?: Metadata,
    options?: Record<string, unknown>,
  ): Observable<RetryRefundResponse>;
  createSetupIntent(
    request: CreateSetupIntentRequest,
    metadata?: Metadata,
    options?: Record<string, unknown>,
  ): Observable<CreateSetupIntentResponse>;
  confirmSetup(
    request: ConfirmSetupRequest,
    metadata?: Metadata,
    options?: Record<string, unknown>,
  ): Observable<SavedCardResponse>;
  listSavedCards(
    request: ListSavedCardsRequest,
    metadata?: Metadata,
    options?: Record<string, unknown>,
  ): Observable<ListSavedCardsResponse>;
  deleteSavedCard(
    request: DeleteSavedCardRequest,
    metadata?: Metadata,
    options?: Record<string, unknown>,
  ): Observable<DeleteSavedCardResponse>;
  runReconciliation(
    request: RunReconciliationRequest,
    metadata?: Metadata,
    options?: Record<string, unknown>,
  ): Observable<RunReconciliationResponse>;
  getReconciliationReport(
    request: GetReconciliationReportRequest,
    metadata?: Metadata,
    options?: Record<string, unknown>,
  ): Observable<GetReconciliationReportResponse>;
  getRefundStatus(
    request: GetRefundStatusRequest,
    metadata?: Metadata,
    options?: Record<string, unknown>,
  ): Observable<GetRefundStatusResponse>;
}
