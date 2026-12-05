import {
  context,
  propagation,
  trace,
  type Context,
  type Span,
} from '@opentelemetry/api';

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

/**
 * Searching Jaeger by a booking reference has to return the whole booking, so
 * the reference travels as baggage and BookingReferenceSpanProcessor stamps it
 * onto every span of every service downstream. Baggage does not survive the
 * outbox, so async consumers set it again from the event envelope.
 */
export const BOOKING_REFERENCE_ATTRIBUTE = 'booking.reference';

/** Run `work` with the booking reference on the current span and in baggage. */
export function withBookingReference<T>(
  bookingReference: string | null | undefined,
  work: () => T,
): T {
  if (!bookingReference) return work();

  trace
    .getActiveSpan()
    ?.setAttribute(BOOKING_REFERENCE_ATTRIBUTE, bookingReference);
  const carrier = propagation
    .getActiveBaggage()
    ?.setEntry(BOOKING_REFERENCE_ATTRIBUTE, { value: bookingReference }) ??
    propagation.createBaggage({
      [BOOKING_REFERENCE_ATTRIBUTE]: { value: bookingReference },
    });

  return context.with(
    propagation.setBaggage(context.active(), carrier),
    work,
  );
}

/**
 * Copies the booking reference from baggage onto each span as it starts, so a
 * single Jaeger search shows every service that touched the booking without
 * each of them naming it. Only this one key: baggage must never carry personal
 * data, and an allow-list is what keeps that true.
 */
export class BookingReferenceSpanProcessor {
  onStart(span: Span, parentContext: Context): void {
    const value = propagation
      .getBaggage(parentContext)
      ?.getEntry(BOOKING_REFERENCE_ATTRIBUTE)?.value;
    if (value) span.setAttribute(BOOKING_REFERENCE_ATTRIBUTE, value);
  }

  onEnd(): void {}

  async forceFlush(): Promise<void> {}

  async shutdown(): Promise<void> {}
}
