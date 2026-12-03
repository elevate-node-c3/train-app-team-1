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
}
