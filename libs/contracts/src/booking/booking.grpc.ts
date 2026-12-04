import type { Metadata } from '@grpc/grpc-js';
import type { Observable } from 'rxjs';
import { getProtoPath } from '../proto-path.js';
import type { BookingLeg } from '../catalog/booking.grpc.js';
import type {
  LocalizedName,
  TravelClass,
  TripEndpoint,
} from '../catalog/catalog.dto.js';
import type {
  AllocationOutcome,
  SplitNoticePayload,
} from '../inventory/seat-allocation.dto.js';

export const BOOKING_PACKAGE_NAME = 'train.booking.v1';
export const BOOKING_SERVICE_NAME = 'BookingService';

export function getBookingProtoPath(): string {
  return getProtoPath('booking.proto');
}

export interface SubmitBookingRequest {
  idempotencyKey: string;
  legs: BookingLeg[];
  travelClassId: string;
  passengerIds: string[];
}

export interface ContinueBookingRequest {
  bookingReference: string;
}

export interface ContinueToPaymentRequest {
  bookingReference: string;
  savedCardId?: string;
}

/** A passenger as reviewed at the hold; the National ID never leaves booking. */
export interface BookedPassenger {
  passengerId: string;
  fullName: string;
  coachNumber: number;
  seatNumber: string;
  seatLabel: string;
  farePiastres: number;
}

export interface BookedLeg {
  tripId: string;
  trainNumber: number;
  trainType: LocalizedName;
  departure: TripEndpoint;
  arrival: TripEndpoint;
  farePiastres: number;
  allocationOutcome: AllocationOutcome | '';
  splitNotice?: SplitNoticePayload;
  passengers: BookedPassenger[];
}

/** Issued only once the booking reaches 'confirmed'. */
export interface Ticket {
  ticketNumber: string;
  passengerRef: string;
  tripId: string;
  coachNumber: number;
  seatNumber: string;
}

/** Everything the Review Tickets step needs, in one response. */
export interface BookingResponse {
  bookingReference: string;
  state: string;
  totalPiastres: number;
  currency: string;
  holdExpiresAt: string;
  paymentReference: string;
  /** Only exposed to the owner while awaiting SDK confirmation; never logged. */
  clientSecret?: string;
  serverTime: string;
  travelClass?: TravelClass;
  legs: BookedLeg[];
  fareTotalPiastres: number;
  bookingFeePiastres: number;
  bookingFeePercent: number;
  termsAcceptedAt: string;
  tickets: Ticket[];
  /** A late payment forced a reallocation; the traveller's seats moved. */
  seatsChanged: boolean;
}

export interface GetTripCancellationProgressRequest {
  tripId?: string;
  cancellationId?: string;
}

export interface BookingTripCancellationProgress {
  cancellationId: string;
  tripId: string;
  status: string;
  totalTickets?: number;
  totalBookings?: number;
  voidedTickets: number;
  refundedCount: number;
  pendingCount: number;
  failedCount: number;
  notifiedBookings: number;
  totalAffectedBookings?: number;
  seatsClosed: boolean;
  finished: boolean;
  reason: string;
  cancelledAt: string;
  finishedAt?: string;
}

export interface GetTripCancellationProgressResponse {
  progress: BookingTripCancellationProgress;
}

export interface GetReconciliationSnapshotRequest {
  fromIso: string;
  toIso: string;
  bookingReferences: string[];
}

export interface BookingReconciliationRecord {
  bookingReference: string;
  accountId: string;
  flowState: string;
  status: string;
  totalPiastres: number;
  currency: string;
  paymentReference: string;
  paymentSucceededAt: string;
  sagaStep: string;
  ticketCount: number;
  activeTicketCount: number;
  parked: boolean;
  parkedReason: string;
  createdAt: string;
  updatedAt: string;
  chargeCancelled: boolean;
}

export interface GetReconciliationSnapshotResponse {
  bookings: BookingReconciliationRecord[];
}

export interface ReconcilePaidBookingRequest {
  bookingReference: string;
  paymentEventId: string;
  paymentReference: string;
  amountPiastres: number;
  currency: string;
  correlationId: string;
}

export interface ReconcilePaidBookingResponse {
  outcome: string;
  flowStateBefore: string;
  flowStateAfter: string;
  ticketCount: number;
  refundId: string;
}

export interface RunSagaSweepRequest {
  actorAccountId?: string;
}

export interface SagaSweepItem {
  targetType: string;
  targetId: string;
  action: string;
  flowStateBefore: string;
  flowStateAfter: string;
  reason: string;
}

export interface RunSagaSweepResponse {
  sweepRunId: string;
  resumedCount: number;
  compensatedCount: number;
  parkedCount: number;
  items: SagaSweepItem[];
}

export interface ListParkedSagasRequest {
  limit?: number;
}

export interface ParkedSagaSummary {
  targetType: string;
  targetId: string;
  flowState: string;
  sagaStep: string;
  attempts: number;
  parkedAt: string;
  parkedReason: string;
  accountId: string;
}

export interface ListParkedSagasResponse {
  items: ParkedSagaSummary[];
}

export interface UnparkSagaRequest {
  targetId: string;
  targetType?: string;
  actorAccountId?: string;
}

export interface UnparkSagaResponse {
  targetType: string;
  targetId: string;
  status: string;
  flowState: string;
}

export interface GetSagaSweepReportRequest {
  fromIso?: string;
  toIso?: string;
  action?: string;
  actorType?: string;
  limit?: number;
}

export interface SagaSweepAuditEntry {
  id: string;
  sweepRunId: string;
  targetType: string;
  targetId: string;
  flowStateBefore: string;
  sagaStepBefore: string;
  flowStateAfter: string;
  sagaStepAfter: string;
  action: string;
  reason: string;
  attempts: number;
  actorType: string;
  actorAccountId: string;
  correlationId: string;
  occurredAt: string;
}

export interface GetSagaSweepReportResponse {
  sweeps: SagaSweepAuditEntry[];
  parked: ParkedSagaSummary[];
}

export interface BookingGrpcService {
  getReconciliationSnapshot(
    request: GetReconciliationSnapshotRequest,
    metadata?: Metadata,
    options?: Record<string, unknown>,
  ): Observable<GetReconciliationSnapshotResponse>;
  reconcilePaidBooking(
    request: ReconcilePaidBookingRequest,
    metadata?: Metadata,
    options?: Record<string, unknown>,
  ): Observable<ReconcilePaidBookingResponse>;
  runSagaSweep(
    request: RunSagaSweepRequest,
    metadata?: Metadata,
    options?: Record<string, unknown>,
  ): Observable<RunSagaSweepResponse>;
  listParkedSagas(
    request: ListParkedSagasRequest,
    metadata?: Metadata,
    options?: Record<string, unknown>,
  ): Observable<ListParkedSagasResponse>;
  unparkSaga(
    request: UnparkSagaRequest,
    metadata?: Metadata,
    options?: Record<string, unknown>,
  ): Observable<UnparkSagaResponse>;
  getSagaSweepReport(
    request: GetSagaSweepReportRequest,
    metadata?: Metadata,
    options?: Record<string, unknown>,
  ): Observable<GetSagaSweepReportResponse>;
}
