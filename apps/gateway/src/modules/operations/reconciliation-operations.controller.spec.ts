import 'reflect-metadata';
import { HttpException, HttpStatus } from '@nestjs/common';
import { ErrorCode } from '@app/contracts';
import { STAFF_ROLE_KEY } from '@app/common';
import { describe, expect, it, vi } from 'vitest';

import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard.js';
import { OperationsController } from './operations.controller.js';
import type { DeadLetterOperationsService } from './services/dead-letter-operations.service.js';
import type { ReconciliationOperationsService } from './services/reconciliation-operations.service.js';

describe('OperationsController reconciliation, sagas, and dead-letters (TDD)', () => {
  const makeController = () => {
    const operations: any = {};
    const refunds: any = {};
    const reconciliationOps: Record<string, any> = {
      runReconciliation: vi.fn().mockResolvedValue({ run: { id: 'run-1' } }),
      getReport: vi
        .fn()
        .mockResolvedValue({ reconciliation: {}, sweeps: {} }),
      runSagaSweep: vi.fn().mockResolvedValue({ sweepRunId: 'sweep-1' }),
      listParkedSagas: vi.fn().mockResolvedValue({ items: [] }),
      unparkSaga: vi.fn().mockResolvedValue({ status: 'unparked' }),
    };
    const deadLetterOps: Record<string, any> = {
      listDeadLetters: vi.fn().mockResolvedValue({ items: [] }),
      replayOne: vi.fn().mockResolvedValue({ status: 'replayed' }),
      replayQueue: vi.fn().mockResolvedValue({ replayedCount: 2 }),
    };

    const controller = new OperationsController(
      operations,
      refunds,
      reconciliationOps as unknown as ReconciliationOperationsService,
      deadLetterOps as unknown as DeadLetterOperationsService,
    );

    return { controller, reconciliationOps, deadLetterOps };
  };

  it('delegates reconciliation, saga sweep, parked sagas, unpark, and dead-letter routes', async () => {
    const { controller, reconciliationOps, deadLetterOps } = makeController();

    await controller.runReconciliation({ window: 'daily' }, { accountId: 'op-1' } as any);
    expect(reconciliationOps.runReconciliation).toHaveBeenCalledWith(
      'daily',
      'op-1',
    );

    await controller.getReconciliationReport({ limit: 50 });
    expect(reconciliationOps.getReport).toHaveBeenCalledWith({ limit: 50 });

    await controller.runSagaSweep({ accountId: 'op-1' } as any);
    expect(reconciliationOps.runSagaSweep).toHaveBeenCalledWith('op-1');

    await controller.listParkedSagas({ limit: 25 });
    expect(reconciliationOps.listParkedSagas).toHaveBeenCalledWith(25);

    await controller.unparkSaga(
      { targetId: '11111111-1111-4111-8111-111111111111' },
      { targetType: 'booking_draft' },
      { accountId: 'op-1' } as any,
    );
    expect(reconciliationOps.unparkSaga).toHaveBeenCalledWith(
      '11111111-1111-4111-8111-111111111111',
      'booking_draft',
      'op-1',
    );

    await controller.listDeadLetters({ service: 'booking', limit: 20 });
    expect(deadLetterOps.listDeadLetters).toHaveBeenCalledWith({
      service: 'booking',
      limit: 20,
    });

    await controller.replayDeadLetter(
      {
        service: 'booking',
        id: '22222222-2222-4222-8222-222222222222',
      },
      { accountId: 'op-1' } as any,
    );
    expect(deadLetterOps.replayOne).toHaveBeenCalledWith(
      'booking',
      '22222222-2222-4222-8222-222222222222',
      'op-1',
    );

    await controller.replayDeadLetterQueue(
      { service: 'notification', queueName: 'notification.booking.confirmed' },
      { accountId: 'op-1' } as any,
    );
    expect(deadLetterOps.replayQueue).toHaveBeenCalledWith(
      'notification',
      'notification.booking.confirmed',
      'op-1',
    );
  });

  it('requires operator role on all reconciliation, saga, and dead-letter endpoints and rejects traveller tokens', async () => {
    const methods = [
      'runReconciliation',
      'getReconciliationReport',
      'runSagaSweep',
      'listParkedSagas',
      'unparkSaga',
      'listDeadLetters',
      'replayDeadLetter',
      'replayDeadLetterQueue',
    ] as const;

    for (const method of methods) {
      const handler = OperationsController.prototype[method];
      const roles = Reflect.getMetadata(STAFF_ROLE_KEY, handler);
      expect(roles, `${method} must require operator role`).toEqual(['operator']);
    }

    const cls: any = { set: vi.fn(), get: vi.fn() };
    const reflector: any = {
      getAllAndOverride: vi.fn((key: unknown) =>
        key === STAFF_ROLE_KEY ? ['operator'] : undefined,
      ),
    };
    const verifier: any = {
      verify: vi.fn().mockResolvedValue({
        sub: 'traveller-1',
        sid: 'sid-1',
        jti: 'jti-1',
        lvl: 'bookable',
        roles: [],
        bkbl: true,
        exp: Math.floor(Date.now() / 1000) + 3600,
      }),
    };
    const revocations: any = {
      isRevoked: vi.fn().mockResolvedValue(false),
    };
    const guard = new JwtAuthGuard(reflector, cls, verifier, revocations);
    const context: any = {
      getHandler: () => OperationsController.prototype.getReconciliationReport,
      getClass: () => OperationsController,
      switchToHttp: () => ({
        getRequest: () => ({
          headers: { authorization: 'Bearer fake-traveller-token' },
        }),
      }),
    };

    const caught = await guard.canActivate(context).catch((e: unknown) => e);
    expect(caught).toBeInstanceOf(HttpException);
    expect((caught as HttpException).getStatus()).toBe(HttpStatus.FORBIDDEN);
    expect((caught as HttpException).getResponse()).toEqual({
      code: ErrorCode.FORBIDDEN,
    });
  });
});
