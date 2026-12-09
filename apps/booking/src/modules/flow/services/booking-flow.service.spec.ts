import { afterEach, describe, expect, it, vi } from 'vitest';
import { Logger } from '@nestjs/common';
import type { ClsService } from 'nestjs-cls';
import type { OutboxPort } from '@app/messaging';
import type { UnitOfWorkPort } from '@app/common/persistence/unit-of-work.port.js';
import { BookingDraftEntity } from '../../draft/entities/booking-draft.entity.js';
import type { BookingDraftService } from '../../draft/booking-draft.service.js';
import type { BookingFlowRepository } from '../repositories/booking-flow.repository.js';
import type { FlowGrpcClientsService } from './flow-grpc-clients.service.js';
import { BookingFlowService } from './booking-flow.service.js';

afterEach(() => vi.restoreAllMocks());

function fixture() {
  vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  const draft: BookingDraftEntity = Object.assign(new BookingDraftEntity(), {
    id: 'booking',
    userId: 'owner',
    holdId: 'hold',
    holdReleased: false,
    flowState: 'abandoned',
    paymentSucceededAt: null,
    compensationStatus: 'pending',
    compensationAttempts: 0,
    paymentAttempted: true,
    paymentReference: 'payment',
  });
  const repository = {
    findById: vi.fn().mockResolvedValue(draft),
    markHoldReleased: vi.fn(),
    recordCompensationFailure: vi.fn(),
    completeCompensation: vi.fn(),
    markChargeCancelled: vi.fn(),
  };
  const drafts = { releaseHold: vi.fn() };
  const clients = {
    cancelCharge: vi.fn().mockResolvedValue({ status: 'CANCELLED' }),
  };
  const service = new BookingFlowService(
    repository as unknown as BookingFlowRepository,
    drafts as unknown as BookingDraftService,
    clients as unknown as FlowGrpcClientsService,
    {} as ClsService,
    {} as UnitOfWorkPort,
    {} as OutboxPort,
  );
  return { draft, repository, drafts, clients, service };
}

/**
 * The recovery a timed-out checkout depends on. The gateway's deadline can
 * expire on a hold that inventory then completes, so the traveller is told the
 * submission failed while owning a hold. Retrying with the same idempotency
 * key must hand that same booking back rather than hold a second set of seats.
 */
describe('BookingFlowService submit resumes its own retry', () => {
  const CLASS = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const LEG = {
    tripId: '11111111-1111-4111-8111-111111111111',
    originStationId: '22222222-2222-4222-8222-222222222222',
    destinationStationId: '33333333-3333-4333-8333-333333333333',
  };
  const REQUEST = {
    idempotencyKey: '55555555-5555-4555-8555-555555555555',
    travelClassId: CLASS,
    legs: [LEG],
    passengerIds: ['p1'],
  };

  function resumeFixture() {
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    const existing: BookingDraftEntity = Object.assign(
      new BookingDraftEntity(),
      {
        id: 'booking',
        userId: 'owner',
        holdId: 'hold',
        flowState: 'seats_held',
        // travelClassId and bookingLegs are getters over holdIntent.
        holdIntent: {
          legs: [{ ...LEG, travelClassId: CLASS }],
          passengerRefs: ['p1'],
        },
      },
    );
    const repository = {
      findByIdempotencyKey: vi.fn().mockResolvedValue(existing),
      startFlow: vi.fn(),
      findPassengerAlreadyBooked: vi.fn().mockResolvedValue(null),
      findById: vi.fn().mockResolvedValue(existing),
      findTickets: vi.fn().mockResolvedValue([]),
    };
    const service = new BookingFlowService(
      repository as unknown as BookingFlowRepository,
      {} as BookingDraftService,
      {} as FlowGrpcClientsService,
      { get: () => 'owner' } as unknown as ClsService,
      {} as UnitOfWorkPort,
      {} as OutboxPort,
    );
    // advance() drives the hold; a resume must not re-drive it here.
    vi.spyOn(service, 'advance').mockResolvedValue(undefined);
    return { existing, repository, service };
  }

  it('returns the booking it already made without starting a second flow', async () => {
    const { repository, service } = resumeFixture();

    const response = await service.submit(REQUEST);

    expect(repository.startFlow).not.toHaveBeenCalled();
    expect(repository.findByIdempotencyKey).toHaveBeenCalledWith(
      'owner',
      REQUEST.idempotencyKey,
    );
    expect(response.bookingReference).toBe('booking');
  });

  it('does not re-check whether the passengers are already booked', async () => {
    const { repository, service } = resumeFixture();

    await service.submit(REQUEST);

    // The retry's own hold would otherwise look like a double booking.
    expect(repository.findPassengerAlreadyBooked).not.toHaveBeenCalled();
  });

  it('refuses the key when it was reused for a different submission', async () => {
    const { repository, service } = resumeFixture();

    await expect(
      service.submit({ ...REQUEST, passengerIds: ['someone-else'] }),
    ).rejects.toMatchObject({ code: 'BOOKING_KEY_CONFLICT' });
    expect(repository.startFlow).not.toHaveBeenCalled();
  });
});

describe('BookingFlowService compensation fencing', () => {
  it('does not record an ambiguous hold release as completed or cancel payment before cleanup', async () => {
    const { repository, drafts, clients, service } = fixture();
    drafts.releaseHold.mockResolvedValue({
      holdState: 'HELD',
      reconciliationPending: true,
    });
    await service.compensate('booking');
    expect(repository.markHoldReleased).not.toHaveBeenCalled();
    expect(clients.cancelCharge).not.toHaveBeenCalled();
    expect(repository.completeCompensation).not.toHaveBeenCalled();
    expect(repository.recordCompensationFailure).toHaveBeenCalledWith(
      'booking',
      2_000,
      'Hold release has not been acknowledged',
    );
  });

  it('stands down after verified payment wins while release is in flight', async () => {
    const { draft, repository, drafts, clients, service } = fixture();
    drafts.releaseHold.mockImplementation(async () => {
      draft.flowState = 'refunding';
      draft.paymentSucceededAt = new Date();
      draft.compensationStatus = 'none';
      return { holdState: 'RELEASED', reconciliationPending: false };
    });
    await service.compensate('booking');
    expect(clients.cancelCharge).not.toHaveBeenCalled();
    expect(repository.completeCompensation).not.toHaveBeenCalled();
    expect(repository.recordCompensationFailure).not.toHaveBeenCalled();
  });
});
