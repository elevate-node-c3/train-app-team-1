import {
  civilDateTimeOf,
  type BookingConfirmedTicketV1,
  type SharedTicket,
  type TicketActions,
  type TicketCard,
} from '@app/contracts';

import type {
  TicketEntity,
  TicketSnapshot,
} from '../flow/entities/ticket.entity.js';
import { BOOKING_CURRENCY } from '../flow/booking-total.js';
import { quoteCancellation } from '../flow/services/ticket-cancellation-policy.js';

/** A ticket issued with its snapshot; older rows have nothing to print. */
export type IssuedTicket = TicketEntity & {
  ownerId: string;
  snapshot: TicketSnapshot;
  departsAt: Date;
  arrivesAt: Date;
  qrPayload: string;
};

export function isIssued(
  ticket: TicketEntity | null | undefined,
): ticket is IssuedTicket {
  return Boolean(
    ticket?.ownerId &&
    ticket.snapshot &&
    ticket.departsAt &&
    ticket.arrivesAt &&
    ticket.qrPayload,
  );
}

export function effectiveDepartsAt(ticket: IssuedTicket): Date {
  const delay = ticket.boardingDelayMinutes ?? 0;
  return delay > 0
    ? new Date(ticket.departsAt.getTime() + delay * 60_000)
    : ticket.departsAt;
}

export function effectiveArrivesAt(ticket: IssuedTicket): Date {
  const delay = ticket.alightingDelayMinutes ?? 0;
  return delay > 0
    ? new Date(ticket.arrivesAt.getTime() + delay * 60_000)
    : ticket.arrivesAt;
}

/**
 * A ticket stays upcoming until the passenger arrives (using delayed arrival
 * after a delay), so a journey in progress keeps its QR and share link.
 */
export function isUpcoming(ticket: IssuedTicket, now: Date): boolean {
  return ticket.status === 'active' && effectiveArrivesAt(ticket) > now;
}

/**
 * The one answer to "what may be done with this ticket", used both to tell
 * the client and to refuse a call that ignores it (BR-39).
 */
export function allowedActionsOf(
  ticket: IssuedTicket,
  now: Date,
): TicketActions {
  const upcoming = isUpcoming(ticket, now);
  return {
    share: upcoming,
    qr: upcoming,
    // A completed journey's ticket is still a receipt; a cancelled one is not.
    download: ticket.status === 'active',
    cancel: canCancel(ticket, now),
  };
}

/** Cancellation uses BOOK-4's policy with the ticket's boarding delay. */
function canCancel(ticket: IssuedTicket, now: Date): boolean {
  return (
    ticket.status === 'active' &&
    quoteCancellation({
      departsAt: ticket.departsAt,
      now,
      farePiastres: ticket.snapshot.farePiastres,
      delayMinutes: ticket.boardingDelayMinutes ?? 0,
      tripCancelled: false,
    }).allowed
  );
}

/**
 * PAY-3 traveller-facing refund projection. The traveller never sees "Failed".
 */
function refundProjection(ticket: IssuedTicket): {
  refundStatus: string;
  refundDate: string;
  refundDelayMessageCode: string;
} {
  const status = ticket.refundStatus ?? null;
  if (status === 'pending') {
    return { refundStatus: 'In Progress', refundDate: 'Pending', refundDelayMessageCode: '' };
  }
  if (status === 'refunded') {
    return {
      refundStatus: 'Refunded',
      refundDate: ticket.refundedAtCairoDate ?? '',
      refundDelayMessageCode: '',
    };
  }
  if (status === 'failed') {
    return { refundStatus: 'In Progress', refundDate: 'Pending', refundDelayMessageCode: 'REFUND_DELAYED' };
  }
  return { refundStatus: '', refundDate: '', refundDelayMessageCode: '' };
}

export function toTicketCard(ticket: IssuedTicket, now: Date): TicketCard {
  const { snapshot } = ticket;
  const boardingDelayMinutes = ticket.boardingDelayMinutes ?? 0;
  const alightingDelayMinutes = ticket.alightingDelayMinutes ?? 0;
  return {
    ticketId: ticket.id,
    ticketNumber: ticket.ticketNumber,
    bookingReference: ticket.bookingReference,
    bookingCode: snapshot.bookingCode,
    passengerName: snapshot.passengerName,
    trainNumber: snapshot.trainNumber,
    trainType: snapshot.trainType,
    travelClass: snapshot.travelClass,
    coachNumber: ticket.coachNumber,
    seatNumber: ticket.seatNumber,
    boarding: snapshot.boarding,
    alighting: snapshot.alighting,
    durationMinutes: snapshot.durationMinutes,
    farePiastres: snapshot.farePiastres,
    currency: BOOKING_CURRENCY,
    status: ticket.status,
    statusReason: ticket.statusReason ?? '',
    ...refundProjection(ticket),
    allowedActions: allowedActionsOf(ticket, now),
    boardingDelayMinutes,
    alightingDelayMinutes,
    ...(boardingDelayMinutes > 0
      ? { effectiveBoardingAt: civilDateTimeOf(effectiveDepartsAt(ticket)) }
      : {}),
    ...(alightingDelayMinutes > 0
      ? { effectiveAlightingAt: civilDateTimeOf(effectiveArrivesAt(ticket)) }
      : {}),
  };
}

/** Read-only: no National ID, no booking identifiers, no actions. */
export function toSharedTicket(ticket: IssuedTicket): SharedTicket {
  const { snapshot } = ticket;
  const boardingDelayMinutes = ticket.boardingDelayMinutes ?? 0;
  const alightingDelayMinutes = ticket.alightingDelayMinutes ?? 0;
  const isDelayed = boardingDelayMinutes > 0 || alightingDelayMinutes > 0;
  return {
    ticketNumber: ticket.ticketNumber,
    passengerName: snapshot.passengerName,
    trainNumber: snapshot.trainNumber,
    trainType: snapshot.trainType,
    travelClass: snapshot.travelClass,
    coachNumber: ticket.coachNumber,
    seatNumber: ticket.seatNumber,
    boarding: snapshot.boarding,
    alighting: snapshot.alighting,
    durationMinutes: snapshot.durationMinutes,
    expiresAt: effectiveArrivesAt(ticket).toISOString(),
    ...(isDelayed
      ? {
          boardingDelayMinutes,
          alightingDelayMinutes,
          effectiveBoardingAt: civilDateTimeOf(effectiveDepartsAt(ticket)),
          effectiveAlightingAt: civilDateTimeOf(effectiveArrivesAt(ticket)),
        }
      : {}),
  };
}

/** A ticket as booking.confirmed carries it to the confirmation email. */
export function toConfirmedTicket(
  ticket: IssuedTicket,
): BookingConfirmedTicketV1 {
  const { snapshot } = ticket;
  return {
    ticketNumber: ticket.ticketNumber,
    passengerRef: ticket.passengerRef,
    tripId: ticket.tripId,
    coachNumber: ticket.coachNumber,
    seatNumber: ticket.seatNumber,
    ticketId: ticket.id,
    passengerName: snapshot.passengerName,
    trainNumber: snapshot.trainNumber,
    travelClass: snapshot.travelClass.name,
    boarding: snapshot.boarding,
    alighting: snapshot.alighting,
    durationMinutes: snapshot.durationMinutes,
    farePiastres: snapshot.farePiastres,
    qr: ticket.qrPayload,
  };
}
