import Joi from 'joi';
import { commonEnvSchema } from '@app/common/config/env.schema.js';
import { NOTIFICATION_DEFAULTS } from '@app/common/config/env.defaults.js';
import {
  assertDeliveryBudget,
  EVENT_HANDLER_TIMEOUT_MS as DEFAULT_HANDLER_TIMEOUT_MS,
  OUTBOX_POLL_INTERVAL_MS as RELAY_POLL_INTERVAL_MS,
} from '@app/messaging/retry-budget.js';

function parseDelays(value: string): number[] {
  return value
    .split(',')
    .map((part) => Number(part.trim()))
    .filter((part) => Number.isInteger(part) && part >= 0);
}

/**
 * Check delivery attempts and delays using the configured handler timeout.
 * Notification gets 25,000ms; identity separately caps the relay's 500ms.
 */
const retryDelays = Joi.string()
  .pattern(/^\d+(,\d+)*$/)
  .default(NOTIFICATION_DEFAULTS.retryDelays)
  .custom((value: string, helpers) => {
    const root = (helpers.state.ancestors[0] ?? {}) as Record<string, unknown>;
    const handlerTimeoutMs = Number(
      root.EVENT_HANDLER_TIMEOUT_MS ?? DEFAULT_HANDLER_TIMEOUT_MS,
    );
    try {
      assertDeliveryBudget({
        pollIntervalMs: RELAY_POLL_INTERVAL_MS,
        handlerTimeoutMs,
        retryDelaysMs: parseDelays(value),
      });
      return value;
    } catch (error: unknown) {
      return helpers.error('any.custom', {
        message: error instanceof Error ? error.message : String(error),
      });
    }
  })
  .messages({ 'any.custom': '{{#message}}' });

export const notificationEnvSchema = commonEnvSchema.keys({
  IDENTITY_GRPC_URL: Joi.string().empty('').default('identity:50051'),
  /**
   * Required, despite having been optional on the belief that it only
   * backfilled "a historical booking". It does not: a traveller's address and
   * language reach notification *only* through this lookup. The
   * `identity.profile.completed` event carries accountId, fullName and
   * completedAt, and its consumer stores exactly those — never an address. So
   * without this key every confirmation, refund and cancellation e-mail fails,
   * for every traveller, and `retryIndefinitely` means they fail forever.
   *
   * Refusing to boot is the smaller harm: a blank value cost a whole demo run
   * and left no log at all until the consumer was taught to speak up.
   */
  NOTIFICATION_IDENTITY_SERVICE_KEY: Joi.string()
    .empty('')
    .min(32)
    .required()
    .messages({
      'any.required':
        "Missing required environment variable 'NOTIFICATION_IDENTITY_SERVICE_KEY': " +
        'without it no traveller e-mail can be addressed. Run `npm run keys:generate`.',
    }),
  SMTP_HOST: Joi.string().required().messages({
    'any.required': "Missing required environment variable 'SMTP_HOST'",
  }),
  SMTP_PORT: Joi.number().integer().min(1).max(65535).required().messages({
    'number.base': "Variable 'SMTP_PORT' must be a valid integer port",
    'any.required': "Missing required environment variable 'SMTP_PORT'",
  }),
  SMTP_FROM: Joi.string().default(NOTIFICATION_DEFAULTS.smtpFrom),
  EVENT_HANDLER_TIMEOUT_MS: Joi.number()
    .integer()
    .min(1)
    .default(NOTIFICATION_DEFAULTS.handlerTimeoutMs),
  EVENT_RETRY_DELAYS_MS: retryDelays,
  EVENT_PREFETCH: Joi.number()
    .integer()
    .min(1)
    .max(1000)
    .default(NOTIFICATION_DEFAULTS.prefetch),
  EVENT_CLAIM_LEASE_SECONDS: Joi.number()
    .integer()
    .min(1)
    .default(NOTIFICATION_DEFAULTS.claimLeaseSeconds),
  // The push provider is simulated; these modes exercise its failure paths,
  // including "the provider rejects every token for an hour".
  PUSH_SIMULATOR_MODE: Joi.string()
    .valid('deliver', 'fail', 'reject')
    .default('deliver'),
  // The 24h/2h reminders TA-112 scheduled are sent by a poll (TA-113).
  REMINDER_DISPATCH_ENABLED: Joi.boolean().truthy('true').falsy('false').default(true),
  REMINDER_POLL_INTERVAL_MS: Joi.number().integer().min(1000).default(60000),
});

export function notificationIdentityServiceKey(): string | undefined {
  return process.env.NOTIFICATION_IDENTITY_SERVICE_KEY;
}
