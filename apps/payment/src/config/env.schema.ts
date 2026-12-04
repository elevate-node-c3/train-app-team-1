import Joi from 'joi';
import { commonEnvSchema } from '@app/common/config/env.schema.js';

export const paymentEnvSchema = commonEnvSchema
  .keys({
    PAYMENT_RECOVERY_ENABLED: Joi.string().valid('true', 'false').optional(),
    BOOKING_GRPC_URL: Joi.string().optional(),
    RECONCILE_ENABLED: Joi.string().valid('true', 'false').optional(),
    RECONCILE_RECENT_INTERVAL_MS: Joi.number().integer().positive().optional(),
    RECONCILE_RECENT_WINDOW_SECONDS: Joi.number()
      .integer()
      .positive()
      .optional(),
    RECONCILE_DAILY_INTERVAL_MS: Joi.number().integer().positive().optional(),
    RECONCILE_DAILY_WINDOW_SECONDS: Joi.number()
      .integer()
      .positive()
      .optional(),
    RECONCILE_GRACE_SECONDS: Joi.number().integer().positive().optional(),
    STRIPE_SECRET_KEY: Joi.string()
      .pattern(/^sk_(test|live)_[a-zA-Z0-9]+$/)
      .required()
      .messages({
        'any.required':
          "Missing required environment variable 'STRIPE_SECRET_KEY'",
        'string.pattern.base':
          "Variable 'STRIPE_SECRET_KEY' must be a valid Stripe secret key (starting with sk_test_ or sk_live_)",
      }),
    STRIPE_PUBLISHABLE_KEY: Joi.string()
      .pattern(/^pk_(test|live)_[a-zA-Z0-9]+$/)
      .optional(),
    PUBLISHABLE_KEY: Joi.string()
      .pattern(/^pk_(test|live)_[a-zA-Z0-9]+$/)
      .optional(),
    STRIPE_WEBHOOK_SECRET: Joi.string()
      .pattern(/^whsec_[a-zA-Z0-9]+$/)
      .required()
      .messages({
        'any.required':
          "Missing required environment variable 'STRIPE_WEBHOOK_SECRET'",
        'string.pattern.base':
          "Variable 'STRIPE_WEBHOOK_SECRET' must be a valid Stripe webhook secret (starting with whsec_)",
      }),
  })
  .or('STRIPE_PUBLISHABLE_KEY', 'PUBLISHABLE_KEY')
  .messages({
    'object.missing':
      "Missing required environment variable 'STRIPE_PUBLISHABLE_KEY'",
  });

export function paymentRecoveryEnabled(): boolean {
  return process.env.PAYMENT_RECOVERY_ENABLED !== 'false';
}
