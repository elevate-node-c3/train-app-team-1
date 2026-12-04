import { Injectable } from '@nestjs/common';
import {
  ErrorCode,
  type GetReconciliationSnapshotRequest,
  type GetReconciliationSnapshotResponse,
  type ReconcilePaidBookingRequest,
  type ReconcilePaidBookingResponse,
} from '@app/contracts';

import { BookingFlowError } from '../booking-flow-error.js';
import { BookingFlowRepository } from '../repositories/booking-flow.repository.js';
import { BookingConfirmationService } from './booking-confirmation.service.js';

const MAX_SYNC_CONFIRMATION_STEPS = 5;

@Injectable()
export class BookingReconciliationService {
  constructor(
    private readonly repository: BookingFlowRepository,
    private readonly confirmation: BookingConfirmationService,
  ) {}

  async getReconciliationSnapshot(
    request: GetReconciliationSnapshotRequest,
  ): Promise<GetReconciliationSnapshotResponse> {
    const bookings = await this.repository.getReconciliationSnapshot({
      fromIso: request.fromIso,
      toIso: request.toIso,
      bookingReferences: request.bookingReferences,
    });
    return { bookings };
  }

  async reconcilePaidBooking(
    request: ReconcilePaidBookingRequest,
  ): Promise<ReconcilePaidBookingResponse> {
    if (request.currency !== 'EGP') {
      throw new BookingFlowError(
        ErrorCode.CONFLICT,
        [],
        `Unsupported currency ${request.currency}`,
      );
    }

    let draft = await this.repository.findById(request.bookingReference);
    if (!draft) {
      throw new BookingFlowError(
        ErrorCode.RESOURCE_NOT_FOUND,
        [],
        `Booking ${request.bookingReference} not found`,
      );
    }

    const flowStateBefore = draft.flowState ?? '';

    if (draft.flowState === 'confirmed') {
      const tickets = await this.repository.findTickets(draft.id);
      return {
        outcome: 'ALREADY_CONFIRMED',
        flowStateBefore,
        flowStateAfter: 'confirmed',
        ticketCount: tickets.length,
        refundId: '',
      };
    }

    if (draft.flowState === 'refunded') {
      return {
        outcome: 'ALREADY_REFUNDED',
        flowStateBefore,
        flowStateAfter: 'refunded',
        ticketCount: 0,
        refundId: draft.refundReference ?? '',
      };
    }

    if (
      typeof draft.totalPiastres === 'number' &&
      draft.totalPiastres !== request.amountPiastres
    ) {
      throw new BookingFlowError(
        ErrorCode.CONFLICT,
        [],
        `Amount mismatch: expected ${draft.totalPiastres}, got ${request.amountPiastres}`,
      );
    }

    if (draft.chargeCancelled) {
      throw new BookingFlowError(
        ErrorCode.CONFLICT,
        [],
        `Booking ${draft.id} charge was already cancelled`,
      );
    }

    if (draft.parkedAt && typeof this.repository.unparkBookingDraft === 'function') {
      await this.repository.unparkBookingDraft(draft.id);
    }

    if (!draft.paymentSucceededAt) {
      const paymentInput = {
        bookingReference: draft.id,
        paymentEventId: request.paymentEventId,
        paymentReference: request.paymentReference,
        amountPiastres: request.amountPiastres,
        currency: request.currency,
      };
      if (typeof this.repository.reconcileBeginConfirming === 'function') {
        await this.repository.reconcileBeginConfirming(paymentInput);
      } else {
        await this.repository.beginConfirming(paymentInput);
      }
      draft = (await this.repository.findById(draft.id)) ?? draft;
    }

    for (let step = 0; step < MAX_SYNC_CONFIRMATION_STEPS; step += 1) {
      if (
        draft.flowState === 'confirmed' ||
        draft.flowState === 'refunded' ||
        (draft.flowState === 'refunding' && draft.sagaStep === 'refund_pending')
      ) {
        break;
      }
      if (draft.flowState !== 'confirming' && draft.flowState !== 'refunding') {
        break;
      }
      await this.confirmation.run(draft.id);
      draft = (await this.repository.findById(draft.id)) ?? draft;
    }

    if (draft.flowState === 'confirmed') {
      const tickets = await this.repository.findTickets(draft.id);
      return {
        outcome: 'CONFIRMED',
        flowStateBefore,
        flowStateAfter: 'confirmed',
        ticketCount: tickets.length,
        refundId: '',
      };
    }

    if (draft.flowState === 'refunded') {
      return {
        outcome: 'REFUNDED',
        flowStateBefore,
        flowStateAfter: 'refunded',
        ticketCount: 0,
        refundId: draft.refundReference ?? '',
      };
    }

    if (draft.flowState === 'refunding' && draft.sagaStep === 'refund_pending') {
      return {
        outcome: 'REFUND_PENDING',
        flowStateBefore,
        flowStateAfter: 'refunding',
        ticketCount: 0,
        refundId: draft.refundReference ?? '',
      };
    }

    return {
      outcome: 'IN_PROGRESS',
      flowStateBefore,
      flowStateAfter: draft.flowState ?? '',
      ticketCount: 0,
      refundId: draft.refundReference ?? '',
    };
  }
}
