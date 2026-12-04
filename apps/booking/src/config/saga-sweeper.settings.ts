function positiveInt(raw: string | undefined, fallback: number): number {
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export const SAGA_SWEEP_LOCK_ID = 420102;

export const MAX_SAGA_ATTEMPTS = positiveInt(
  process.env.SAGA_MAX_ATTEMPTS,
  12,
);

export const SAGA_PRE_PAYMENT_OVERDUE_SECONDS = positiveInt(
  process.env.SAGA_PRE_PAYMENT_OVERDUE_SECONDS,
  60,
);

export const SAGA_AWAITING_PAYMENT_MARGIN_SECONDS = positiveInt(
  process.env.SAGA_AWAITING_PAYMENT_MARGIN_SECONDS,
  30,
);

export const SAGA_CONFIRMING_OVERDUE_SECONDS = positiveInt(
  process.env.SAGA_CONFIRMING_OVERDUE_SECONDS,
  60,
);

export const SAGA_REFUNDING_OVERDUE_SECONDS = positiveInt(
  process.env.SAGA_REFUNDING_OVERDUE_SECONDS,
  60,
);

export const SAGA_REFUND_PENDING_OVERDUE_SECONDS = positiveInt(
  process.env.SAGA_REFUND_PENDING_OVERDUE_SECONDS,
  300,
);

export const OPS2_DISCOVERING_OVERDUE_SECONDS = positiveInt(
  process.env.OPS2_DISCOVERING_OVERDUE_SECONDS,
  120,
);

export const OPS2_AWAITING_REFUNDS_OVERDUE_SECONDS = positiveInt(
  process.env.OPS2_AWAITING_REFUNDS_OVERDUE_SECONDS,
  900,
);

export const OPS2_MAX_SWEEP_ATTEMPTS = positiveInt(
  process.env.OPS2_MAX_SWEEP_ATTEMPTS,
  12,
);
