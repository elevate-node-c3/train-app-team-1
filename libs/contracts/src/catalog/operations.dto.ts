/** The shapes an ENR operator's publish travels in (TA-20); no rules live here. */

/** A naive Cairo wall-clock time plus a day offset, never an instant. */
export interface PublishTimetableStopInput {
  stationId: string;
  /** Strictly increasing along the route; not necessarily contiguous. */
  position: number;
  /** 0 for the departure day, 1 for an overnight leg. */
  dayOffset: number;
  /** Null at the first stop. */
  arrivalTime: string | null;
  /** Null at the last stop. */
  departureTime: string | null;
}

/** One coach of the composition the publish is validated against. */
export interface PublishTimetableCoachInput {
  position: number;
  coachNumber: number;
  travelClassId: string;
  coachLayoutId: string;
}

/** One fare the publish records, in integer piastres and excluding any fee. */
export interface PublishTimetableFareInput {
  travelClassId: string;
  originStationId: string;
  destinationStationId: string;
  amountPiastres: number;
}

/**
 * A whole timetable for one train. `trainNumber` is a string because it is
 * echoed verbatim in a refusal; catalog parses it to the integer column.
 */
export interface PublishTimetableRequest {
  trainNumber: string;
  /** 0 = Sunday, matching `Date.getUTCDay()`. */
  runningDays: number[];
  /** 'YYYY-MM-DD', a Cairo civil date. */
  effectiveFrom: string;
  stops: PublishTimetableStopInput[];
  coaches: PublishTimetableCoachInput[];
  fares: PublishTimetableFareInput[];
}

/** Changes counted from the diff computed before anything was written. */
export interface PublishTimetableResult {
  timetableId: string;
  version: number;
  /** Service dates that gained a trip. */
  created: number;
  /** Dated trips re-pointed in place, keeping their trip ids. */
  changed: number;
  /** Dated trips the new version no longer runs. */
  withdrawn: number;
}

export interface CancelTripRequest {
  tripId?: string;
  trainNumber?: number;
  serviceDate?: string;
  reason: string;
}

export interface TripCancellationProgress {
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

export interface CancelTripResponse {
  cancellationId: string;
  tripId: string;
  trainNumber: number;
  serviceDate: string;
  reason: string;
  alreadyCancelled: boolean;
  progress: TripCancellationProgress;
}

export interface GetTripCancellationRequest {
  tripId?: string;
  cancellationId?: string;
}

export interface TripCancellationProgressResponse {
  progress: TripCancellationProgress;
}

export interface DelayTripRequest {
  tripId?: string;
  trainNumber?: number;
  serviceDate?: string;
  fromStationId: string;
  delayMinutes: number;
  reason?: string;
}

export interface DelayedTripStopInfo {
  stationId: string;
  name: { en: string; ar: string };
  position: number;
  scheduledArrival?: import('./catalog.dto.js').CivilDateTime;
  scheduledDeparture?: import('./catalog.dto.js').CivilDateTime;
  effectiveArrival?: import('./catalog.dto.js').CivilDateTime;
  effectiveDeparture?: import('./catalog.dto.js').CivilDateTime;
  arrivalDelayMinutes: number;
  departureDelayMinutes: number;
}

export interface DelayTripResponse {
  delayId: string;
  auditId: string;
  tripId: string;
  trainNumber: number;
  serviceDate: string;
  delaySequence: number;
  fromStationId: string;
  appliedDelayMinutes: number;
  cumulativeDelayAtStopMinutes: number;
  stops: DelayedTripStopInfo[];
}

export interface GetTripOperationalStateRequest {
  tripId: string;
}

export interface TripOperationalStateResponse {
  tripId: string;
  status: string;
  cancellationId?: string;
  cancelledAt?: string;
  delaySequence: number;
}
