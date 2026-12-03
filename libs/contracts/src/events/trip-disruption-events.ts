import type { CivilDateTime, LocalizedName } from '../catalog/catalog.dto.js';
import type { EventEnvelope } from './event-envelope.js';
import { EVENT_TYPES } from './event-types.js';

export interface StationPairV1 {
  originStationId: string;
  destinationStationId: string;
}

export const TRIP_CANCELLED_EVENT_TYPE = EVENT_TYPES.tripCancelled;
export const TRIP_CANCELLED_VERSION = 1;

export interface TripCancelledPayloadV1 {
  cancellationId: string;
  auditId: string;
  tripId: string;
  trainId: string;
  trainNumber: number;
  serviceDate: string;
  reason: string;
  cancelledAt: string;
  orderedPairs: StationPairV1[];
}

export type TripCancelledEvent = EventEnvelope<
  typeof TRIP_CANCELLED_EVENT_TYPE,
  TripCancelledPayloadV1
>;

export const TRIP_DELAYED_EVENT_TYPE = EVENT_TYPES.tripDelayed;
export const TRIP_DELAYED_VERSION = 1;

export interface TripDelayedStopV1 {
  stationId: string;
  position: number;
  arrivalDelayMinutes: number;
  departureDelayMinutes: number;
  scheduledArrivalAt: string | null;
  scheduledDepartureAt: string | null;
  effectiveArrivalAt: string | null;
  effectiveDepartureAt: string | null;
}

export interface TripDelayedPayloadV1 {
  delayId: string;
  auditId: string;
  tripId: string;
  trainId: string;
  trainNumber: number;
  serviceDate: string;
  delaySequence: number;
  fromStationId: string;
  fromPosition: number;
  deltaMinutes: number;
  cumulativeDelayAtStopMinutes: number;
  reason: string;
  delayedAt: string;
  orderedPairs: StationPairV1[];
  affectedStops: TripDelayedStopV1[];
}

export type TripDelayedEvent = EventEnvelope<
  typeof TRIP_DELAYED_EVENT_TYPE,
  TripDelayedPayloadV1
>;

export const TRIP_SEATS_CLOSED_EVENT_TYPE = EVENT_TYPES.tripSeatsClosed;
export const TRIP_SEATS_CLOSED_VERSION = 1;

export interface TripSeatsClosedPayloadV1 {
  tripId: string;
  cancellationId: string;
  closedAt: string;
}

export type TripSeatsClosedEvent = EventEnvelope<
  typeof TRIP_SEATS_CLOSED_EVENT_TYPE,
  TripSeatsClosedPayloadV1
>;

export const TRIP_CANCELLATION_BOOKING_VOIDED_EVENT_TYPE =
  EVENT_TYPES.tripCancellationBookingVoided;
export const TRIP_CANCELLATION_BOOKING_VOIDED_VERSION = 1;

export interface VoidedTicketSummaryV1 {
  ticketId: string;
  ticketNumber: string;
  passengerName: string;
  boardingStation: LocalizedName;
  alightingStation: LocalizedName;
  scheduledDeparture: CivilDateTime;
  farePiastres: number;
  feeSharePiastres: number;
  refundPiastres: number;
}

export interface TripCancellationBookingVoidedPayloadV1 {
  cancellationId: string;
  tripId: string;
  trainNumber: number;
  serviceDate: string;
  bookingReference: string;
  bookingCode: string;
  accountId: string;
  paymentReference: string;
  reason: string;
  isRoundTrip: boolean;
  otherLegValid: boolean;
  tickets: VoidedTicketSummaryV1[];
  totalRefundPiastres: number;
}

export type TripCancellationBookingVoidedEvent = EventEnvelope<
  typeof TRIP_CANCELLATION_BOOKING_VOIDED_EVENT_TYPE,
  TripCancellationBookingVoidedPayloadV1
>;

export const BOOKING_AFFECTED_BY_DELAY_EVENT_TYPE =
  EVENT_TYPES.bookingAffectedByDelay;
export const BOOKING_AFFECTED_BY_DELAY_VERSION = 1;

export interface DelayedTicketSummaryV1 {
  ticketId: string;
  ticketNumber: string;
  passengerName: string;
  boardingStation: LocalizedName;
  alightingStation: LocalizedName;
  scheduledBoarding: CivilDateTime;
  effectiveBoarding: CivilDateTime;
  scheduledAlighting: CivilDateTime;
  effectiveAlighting: CivilDateTime;
  boardingDelayMinutes: number;
  alightingDelayMinutes: number;
  freeCancellationOpen: boolean;
}

export interface BookingAffectedByDelayPayloadV1 {
  tripId: string;
  trainNumber: number;
  serviceDate: string;
  delaySequence: number;
  bookingReference: string;
  bookingCode: string;
  accountId: string;
  deltaMinutes: number;
  reason: string;
  tickets: DelayedTicketSummaryV1[];
}

export type BookingAffectedByDelayEvent = EventEnvelope<
  typeof BOOKING_AFFECTED_BY_DELAY_EVENT_TYPE,
  BookingAffectedByDelayPayloadV1
>;

export const TRIP_DELAY_COUNTED_EVENT_TYPE = EVENT_TYPES.tripDelayCounted;
export const TRIP_DELAY_COUNTED_VERSION = 1;

export interface TripDelayCountedPayloadV1 {
  auditId: string;
  tripId: string;
  delaySequence: number;
  ticketsAffected: number;
}

export type TripDelayCountedEvent = EventEnvelope<
  typeof TRIP_DELAY_COUNTED_EVENT_TYPE,
  TripDelayCountedPayloadV1
>;

export const TRIP_CANCELLATION_FINISHED_EVENT_TYPE =
  EVENT_TYPES.tripCancellationFinished;
export const TRIP_CANCELLATION_FINISHED_VERSION = 1;

export interface TripCancellationFinishedPayloadV1 {
  cancellationId: string;
  auditId: string;
  tripId: string;
  totalTickets: number;
  totalBookings: number;
  voidedTickets: number;
  refundedCount: number;
  failedCount: number;
  finishedAt: string;
}

export type TripCancellationFinishedEvent = EventEnvelope<
  typeof TRIP_CANCELLATION_FINISHED_EVENT_TYPE,
  TripCancellationFinishedPayloadV1
>;

export const TRIP_CANCELLATION_NOTIFIED_EVENT_TYPE =
  EVENT_TYPES.tripCancellationNotified;
export const TRIP_CANCELLATION_NOTIFIED_VERSION = 1;

export interface TripCancellationNotifiedPayloadV1 {
  cancellationId: string;
  tripId: string;
  bookingReference: string;
  notifiedAt: string;
}

export type TripCancellationNotifiedEvent = EventEnvelope<
  typeof TRIP_CANCELLATION_NOTIFIED_EVENT_TYPE,
  TripCancellationNotifiedPayloadV1
>;

