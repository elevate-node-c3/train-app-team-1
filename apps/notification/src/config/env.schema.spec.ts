import { describe, expect, it } from 'vitest';
import { validateEnvOrThrow } from '@app/common/config/env.validator.js';
import { NOTIFICATION_DEFAULTS } from '@app/common/config/env.defaults.js';
import { notificationEnvSchema } from './env.schema.js';

const validCommonEnv = {
  NODE_ENV: 'development',
  PORT: '3000',
  GRPC_PORT: '50051',
  DATABASE_URL:
    'postgres://notification:notification_dev@postgres:5432/notification',
  REDIS_URL: 'redis://redis:6379',
  RABBITMQ_URL: 'amqp://train_app:train_app@rabbitmq:5672',
};

/** Long enough for the schema; the key's own rules are asserted below. */
const IDENTITY_KEY = 'a'.repeat(32);

function defaultOf(key: string): unknown {
  const described = notificationEnvSchema.describe() as any;
  return described.keys[key]?.flags?.default;
}

describe('Notification environment schema', () => {
  /**
   * This used to assert the opposite — that a blank credential boots fine,
   * "the private identity recovery seam without a default credential". The
   * premise was that the lookup only backfilled a historical booking. It is
   * the only way an address reaches notification at all, so a blank value
   * silently broke every traveller e-mail instead.
   */
  it('refuses to boot without the identity credential, and takes no default', () => {
    const env = { ...validCommonEnv, SMTP_HOST: 'mailpit', SMTP_PORT: '1025' };

    for (const value of ['', undefined]) {
      expect(() =>
        validateEnvOrThrow(notificationEnvSchema, {
          ...env,
          ...(value === undefined
            ? {}
            : { NOTIFICATION_IDENTITY_SERVICE_KEY: value }),
        }),
      ).toThrow(/NOTIFICATION_IDENTITY_SERVICE_KEY/);
    }

    expect(() =>
      validateEnvOrThrow(notificationEnvSchema, {
        ...env,
        NOTIFICATION_IDENTITY_SERVICE_KEY: 'short',
      }),
    ).toThrow(/NOTIFICATION_IDENTITY_SERVICE_KEY/);

    expect(() =>
      validateEnvOrThrow(notificationEnvSchema, {
        ...env,
        NOTIFICATION_IDENTITY_SERVICE_KEY: 'a'.repeat(32),
      }),
    ).not.toThrow();

    expect(defaultOf('IDENTITY_GRPC_URL')).toBe('identity:50051');
    // No development fallback: a generated key, or nothing.
    expect(defaultOf('NOTIFICATION_IDENTITY_SERVICE_KEY')).toBeUndefined();
  });

  it('coerces SMTP settings and requires the host', () => {
    const validated = validateEnvOrThrow(
      notificationEnvSchema,
      {
        ...validCommonEnv,
        SMTP_HOST: 'mailpit',
        SMTP_PORT: '1025',
        NOTIFICATION_IDENTITY_SERVICE_KEY: IDENTITY_KEY,
      },
      'notification',
    );
    expect((validated as any).SMTP_PORT).toBe(1025);

    expect(() =>
      validateEnvOrThrow(notificationEnvSchema, validCommonEnv, 'notification'),
    ).toThrowError(/Missing required environment variable 'SMTP_HOST'/);
  });

  it('keeps every code-side default equal to its Joi default', () => {
    expect(defaultOf('SMTP_FROM')).toBe(NOTIFICATION_DEFAULTS.smtpFrom);
    expect(defaultOf('EVENT_HANDLER_TIMEOUT_MS')).toBe(
      NOTIFICATION_DEFAULTS.handlerTimeoutMs,
    );
    expect(defaultOf('EVENT_RETRY_DELAYS_MS')).toBe(
      NOTIFICATION_DEFAULTS.retryDelays,
    );
    expect(defaultOf('EVENT_PREFETCH')).toBe(NOTIFICATION_DEFAULTS.prefetch);
    expect(defaultOf('EVENT_CLAIM_LEASE_SECONDS')).toBe(
      NOTIFICATION_DEFAULTS.claimLeaseSeconds,
    );
  });

  it('ignores the relay interval, which belongs to identity', () => {
    const base = {
      ...validCommonEnv,
      SMTP_HOST: 'mailpit',
      SMTP_PORT: '1025',
      NOTIFICATION_IDENTITY_SERVICE_KEY: IDENTITY_KEY,
      EVENT_RETRY_DELAYS_MS: '1000,3000,9000',
    };

    expect(() =>
      validateEnvOrThrow(notificationEnvSchema, base, 'notification'),
    ).not.toThrow();
    expect(() =>
      validateEnvOrThrow(
        notificationEnvSchema,
        { ...base, OUTBOX_POLL_INTERVAL_MS: '20000' },
        'notification',
      ),
    ).not.toThrow();
  });

  it('runs the BR-03 budget check on the configured delays', () => {
    expect(() =>
      validateEnvOrThrow(
        notificationEnvSchema,
        {
          ...validCommonEnv,
          SMTP_HOST: 'mailpit',
          SMTP_PORT: '1025',
          EVENT_RETRY_DELAYS_MS: '10000,10000,10000',
        },
        'notification',
      ),
    ).toThrowError(/budget exceeded/);
  });
});
