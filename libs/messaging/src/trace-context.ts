import { context, propagation, type Context } from '@opentelemetry/api';

/**
 * W3C trace context carried in the event envelope (§10.C), so work that runs
 * after the producing transaction commits continues its trace instead of
 * starting a new one.
 */

/** Null when nothing is being traced; never starts a span of its own. */
export function currentTraceparent(): string | null {
  const carrier: Record<string, string> = {};
  propagation.inject(context.active(), carrier);
  return carrier.traceparent ?? null;
}

/**
 * Falls back to the active context when the value is missing or malformed, so
 * a bad traceparent costs a trace link and never fails the message.
 */
export function traceContextOf(traceparent: string | null | undefined): Context {
  if (!traceparent) return context.active();
  return propagation.extract(context.active(), { traceparent });
}
