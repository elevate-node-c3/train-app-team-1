import { describe, expect, it, vi } from 'vitest';
import { ErrorCode } from '@app/contracts';

import type { NotificationInboxRepository } from '../notification-inbox.repository.js';
import { PushSimulatorService } from '../push-simulator.js';
import { DevicePushTokenService } from './device-push-token.service.js';

const ACCOUNT_A = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const ACCOUNT_B = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';

/** An in-memory stand-in for device_push_token's primary-key semantics. */
function tokenStore() {
  const owners = new Map<string, string>();
  const repository = {
    registerPushToken: vi.fn(async (token: string, accountId: string) => {
      owners.set(token, accountId);
    }),
    removePushToken: vi.fn(async (token: string, accountId: string) => {
      if (owners.get(token) === accountId) owners.delete(token);
    }),
    removeRejectedPushToken: vi.fn(async (token: string) => {
      owners.delete(token);
    }),
    pushTokensFor: vi.fn(async (accountId: string) =>
      [...owners.entries()]
        .filter(([, owner]) => owner === accountId)
        .map(([token]) => token),
    ),
    recordPushDelivery: vi.fn(async () => true),
  } as unknown as NotificationInboxRepository;

  return { repository, owners };
}

describe('DevicePushTokenService', () => {
  it('gives one device to one account, moving it on re-registration', async () => {
    const { repository, owners } = tokenStore();
    const service = new DevicePushTokenService(repository);

    await service.register(ACCOUNT_A, 'device-1');
    expect(owners.get('device-1')).toBe(ACCOUNT_A);

    // The same phone signs out of A and into B.
    await service.register(ACCOUNT_B, 'device-1');
    expect(owners.get('device-1')).toBe(ACCOUNT_B);
    expect(await repository.pushTokensFor(ACCOUNT_A)).toEqual([]);
  });

  it('trims a token, because whitespace would make it another device', async () => {
    const { repository, owners } = tokenStore();
    const service = new DevicePushTokenService(repository);

    await service.register(ACCOUNT_A, '  device-1  ');

    expect([...owners.keys()]).toEqual(['device-1']);
  });

  it('removes only this account own token', async () => {
    const { repository, owners } = tokenStore();
    const service = new DevicePushTokenService(repository);

    await service.register(ACCOUNT_A, 'device-1');
    await service.unregister(ACCOUNT_B, 'device-1');

    // B does not own it, so nothing happened.
    expect(owners.get('device-1')).toBe(ACCOUNT_A);

    await service.unregister(ACCOUNT_A, 'device-1');
    expect(owners.has('device-1')).toBe(false);
  });

  it('refuses an empty, blank or oversized token', async () => {
    const { repository } = tokenStore();
    const service = new DevicePushTokenService(repository);

    for (const token of ['', '   ', 'x'.repeat(513)]) {
      await expect(service.register(ACCOUNT_A, token)).rejects.toMatchObject({
        code: ErrorCode.VALIDATION_ERROR,
      });
    }
    expect(repository.registerPushToken).not.toHaveBeenCalled();
  });

  it('refuses an unidentified caller', async () => {
    const { repository } = tokenStore();
    const service = new DevicePushTokenService(repository);

    await expect(service.register('', 'device-1')).rejects.toMatchObject({
      code: ErrorCode.UNAUTHORIZED,
    });
  });
});

describe('PushSimulatorService devices', () => {
  it('delivers to each registered device', async () => {
    const { repository } = tokenStore();
    const tokens = new DevicePushTokenService(repository);
    await tokens.register(ACCOUNT_A, 'device-1');
    await tokens.register(ACCOUNT_A, 'device-2');

    const push = new PushSimulatorService(repository);
    await expect(
      push.sendInTx({} as never, message()),
    ).resolves.toBe(true);

    expect(repository.pushTokensFor).toHaveBeenCalledWith(ACCOUNT_A, {});
  });

  it('removes a rejected token without failing the surrounding write', async () => {
    const previous = process.env.PUSH_SIMULATOR_MODE;
    process.env.PUSH_SIMULATOR_MODE = 'reject';
    try {
      const { repository, owners } = tokenStore();
      const tokens = new DevicePushTokenService(repository);
      await tokens.register(ACCOUNT_A, 'device-1');

      const push = new PushSimulatorService(repository);
      // Resolves: the inbox entry in this transaction must survive.
      await expect(push.sendInTx({} as never, message())).resolves.toBe(true);

      expect(repository.removeRejectedPushToken).toHaveBeenCalledWith(
        'device-1',
        {},
      );
      expect(owners.has('device-1')).toBe(false);
    } finally {
      process.env.PUSH_SIMULATOR_MODE = previous;
    }
  });

  it('keeps the token when the provider is merely down', async () => {
    const previous = process.env.PUSH_SIMULATOR_MODE;
    process.env.PUSH_SIMULATOR_MODE = 'fail';
    try {
      const { repository, owners } = tokenStore();
      const tokens = new DevicePushTokenService(repository);
      await tokens.register(ACCOUNT_A, 'device-1');

      const push = new PushSimulatorService(repository);
      await expect(push.sendInTx({} as never, message())).resolves.toBe(true);

      expect(repository.removeRejectedPushToken).not.toHaveBeenCalled();
      expect(owners.has('device-1')).toBe(true);
    } finally {
      process.env.PUSH_SIMULATOR_MODE = previous;
    }
  });

  it('does not re-send a redelivered event', async () => {
    const { repository } = tokenStore();
    (
      repository.recordPushDelivery as unknown as ReturnType<typeof vi.fn>
    ).mockResolvedValue(false);

    const push = new PushSimulatorService(repository);
    await expect(push.sendInTx({} as never, message())).resolves.toBe(false);
    expect(repository.pushTokensFor).not.toHaveBeenCalled();
  });
});

function message() {
  return {
    accountId: ACCOUNT_A,
    dedupKey: 'trip_delay:trip-1:1:ENR-1',
    kind: 'TRIP_DELAYED',
    language: 'en' as const,
    title: 'Your trip is delayed',
    body: 'Your trip is delayed by 30 minutes',
    data: {},
  };
}
