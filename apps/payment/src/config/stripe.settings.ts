export interface StripeSettings {
  secretKey: string;
  publishableKey: string;
  webhookSecret: string;
  refundRps: number;
  refundConcurrency: number;
}

export function stripeSettingsFromEnv(
  env: Record<string, string | undefined> = process.env,
): StripeSettings {
  return {
    secretKey: env.STRIPE_SECRET_KEY ?? '',
    publishableKey: env.STRIPE_PUBLISHABLE_KEY ?? env.PUBLISHABLE_KEY ?? '',
    webhookSecret: env.STRIPE_WEBHOOK_SECRET ?? '',
    refundRps: positiveInt(env.STRIPE_REFUND_RPS, 20),
    refundConcurrency: positiveInt(env.STRIPE_REFUND_CONCURRENCY, 5),
  };
}

function positiveInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}
