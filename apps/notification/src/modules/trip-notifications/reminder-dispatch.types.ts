/**
 * Row shapes the reminder repository reads and the dispatcher renders.
 * They live outside the repository so it stays a concrete class (§2.5).
 *
 * The nullable fields are nullable in the table: a ticket can reach a reminder
 * before its passenger name or seat is known.
 */

export interface ReminderPassenger {
  ticketId: string;
  passengerRef: string | null;
  passengerName: string | null;
  coachNumber: number | null;
  seatNumber: string | null;
}

export interface ReminderDispatchSnapshot {
  id: string;
  bookingReference: string;
  bookingCode: string | null;
  tripId: string;
  accountId: string;
  boardingStationId: string;
  destinationStationId: string;
  trainNumber: number | null;
  scheduledDepartureAt: Date;
  effectiveDepartureAt: Date;
  remindAt: Date;
  leadHours: 24 | 2;
  attempts: number;
  originNameEn: string | null;
  originNameAr: string | null;
  destinationNameEn: string | null;
  destinationNameAr: string | null;
  passengers: ReminderPassenger[];
}
