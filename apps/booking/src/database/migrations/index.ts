import { CreateBookingDraftTables1793500000000 } from './1793500000000-create-booking-draft-tables.js';
import { BookingHoldIntent1794764000000 } from './1794764000000-booking-hold-intent.js';
import { BookingCheckoutFlow1795000000002 } from './1795000000002-booking-checkout-flow.js';
import { BookingConfirmationSaga1797200000001 } from './1797200000001-booking-confirmation-saga.js';
import { PaymentEventIdIsText1797200000002 } from './1797200000002-payment-event-id-is-text.js';
import { TicketNumberSequence1797300000001 } from './1797300000001-ticket-number-sequence.js';
import { BookingSagaRecovery1797400000001 } from './1797400000001-booking-saga-recovery.js';
import { TicketSnapshot1797500000001 } from './1797500000001-ticket-snapshot.js';
import { TicketCancellation1797600000001 } from './1797600000001-ticket-cancellation.js';
import { BookingRefundOutcome1797900000001 } from './1797900000001-booking-refund-outcome.js';
import { BookingTripDisruption1798000000003 } from './1798000000003-booking-trip-disruption.js';
import { CreateBookingDeadLetter1798100000001 } from './1798100000001-create-booking-dead-letter.js';
import { BookingSagaSweeperAndParking1798100000002 } from './1798100000002-booking-saga-sweeper-and-parking.js';
import { AddBookingOutboxTraceparent1798200000001 } from './1798200000001-add-booking-outbox-traceparent.js';

export const migrations = [
  CreateBookingDraftTables1793500000000,
  BookingHoldIntent1794764000000,
  BookingCheckoutFlow1795000000002,
  BookingConfirmationSaga1797200000001,
  PaymentEventIdIsText1797200000002,
  TicketNumberSequence1797300000001,
  BookingSagaRecovery1797400000001,
  TicketSnapshot1797500000001,
  TicketCancellation1797600000001,
  BookingRefundOutcome1797900000001,
  BookingTripDisruption1798000000003,
  CreateBookingDeadLetter1798100000001,
  BookingSagaSweeperAndParking1798100000002,
  AddBookingOutboxTraceparent1798200000001,
];
