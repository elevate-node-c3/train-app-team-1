import { beforeAll, describe, expect, it, vi } from 'vitest';
import { propagation, ROOT_CONTEXT, trace, type Span } from '@opentelemetry/api';
import { of } from 'rxjs';
import {
  BOOKING_REFERENCE_ATTRIBUTE,
  BookingReferenceSpanProcessor,
  withBookingReference,
} from './trace-context.js';
import { BookingReferenceInterceptor } from './booking-reference.interceptor.js';

const baggageValue = (): string | undefined =>
  propagation
    .getActiveBaggage()
    ?.getEntry(BOOKING_REFERENCE_ATTRIBUTE)?.value;

const spanDouble = () => {
  const attributes: Record<string, unknown> = {};
  const span = {
    setAttribute: vi.fn((key: string, value: unknown) => {
      attributes[key] = value;
      return span;
    }),
  };
  return { span, attributes };
};

const httpContext = (request: unknown) =>
  ({
    getType: () => 'http',
    switchToHttp: () => ({ getRequest: () => request }),
  }) as never;

describe('booking reference in telemetry (TA-116)', () => {
  beforeAll(async () => {
    // Baggage needs the context manager the SDK registers. With tracing off
    // there is none, and withBookingReference degrades to running the work
    // untagged, which the "no reference" cases below exercise.
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'http://127.0.0.1:1';
    await import('./tracing.js');
  });

  describe('withBookingReference', () => {
    it('puts the reference in baggage for the work it wraps', () => {
      const seen = withBookingReference('ENR-1', () => baggageValue());

      expect(seen).toBe('ENR-1');
      // And does not leak outside the call.
      expect(baggageValue()).toBeUndefined();
    });

    it('runs the work unchanged when there is no reference', () => {
      for (const missing of [null, undefined, '']) {
        expect(withBookingReference(missing, () => 'ran')).toBe('ran');
        expect(withBookingReference(missing, () => baggageValue())).toBeUndefined();
      }
    });

    it('replaces the reference for nested work rather than stacking entries', () => {
      const inner = withBookingReference('ENR-1', () =>
        withBookingReference('ENR-2', () => baggageValue()),
      );
      expect(inner).toBe('ENR-2');
    });
  });

  describe('BookingReferenceSpanProcessor', () => {
    const processor = new BookingReferenceSpanProcessor();

    it('stamps a starting span with the reference from baggage', () => {
      const { span, attributes } = spanDouble();
      const baggage = propagation.createBaggage({
        [BOOKING_REFERENCE_ATTRIBUTE]: { value: 'ENR-9' },
      });

      processor.onStart(
        span as unknown as Span,
        propagation.setBaggage(ROOT_CONTEXT, baggage),
      );

      expect(attributes[BOOKING_REFERENCE_ATTRIBUTE]).toBe('ENR-9');
    });

    it('adds nothing when the context carries no booking', () => {
      const { span } = spanDouble();
      processor.onStart(span as unknown as Span, ROOT_CONTEXT);
      expect(span.setAttribute).not.toHaveBeenCalled();
    });

    it('copies only the booking reference, never other baggage', () => {
      const { span, attributes } = spanDouble();
      const baggage = propagation.createBaggage({
        [BOOKING_REFERENCE_ATTRIBUTE]: { value: 'ENR-9' },
        'traveller.email': { value: 'user@example.com' },
      });

      processor.onStart(
        span as unknown as Span,
        propagation.setBaggage(ROOT_CONTEXT, baggage),
      );

      expect(Object.keys(attributes)).toEqual([BOOKING_REFERENCE_ATTRIBUTE]);
    });
  });

  describe('BookingReferenceInterceptor', () => {
    const interceptor = new BookingReferenceInterceptor();
    const next = { handle: () => of(baggageValue()) };

    it('reads the reference from the route parameter', async () => {
      const result = interceptor.intercept(
        httpContext({ params: { bookingReference: 'ENR-7' }, body: {} }),
        next,
      );
      await expect(firstValue(result)).resolves.toBe('ENR-7');
    });

    it('falls back to the body, as a create request has no parameter yet', async () => {
      const result = interceptor.intercept(
        httpContext({ params: {}, body: { bookingReference: 'ENR-8' } }),
        next,
      );
      await expect(firstValue(result)).resolves.toBe('ENR-8');
    });

    it('tags a create response, whose reference did not exist on the way in', async () => {
      const tracer = trace.getTracer('test');
      const attributes = await tracer.startActiveSpan('POST /bookings', async (span) => {
        const recorded: Record<string, unknown> = {};
        span.setAttribute = ((key: string, value: unknown) => {
          recorded[key] = value;
          return span;
        }) as typeof span.setAttribute;

        await firstValue(
          interceptor.intercept(httpContext({ params: {}, body: {} }), {
            handle: () => of({ data: { bookingReference: 'ENR-NEW' } }),
          }),
        );
        span.end();
        return recorded;
      });

      expect(attributes[BOOKING_REFERENCE_ATTRIBUTE]).toBe('ENR-NEW');
    });

    it('passes a request with no booking straight through', async () => {
      const result = interceptor.intercept(
        httpContext({ params: {}, body: {} }),
        next,
      );
      await expect(firstValue(result)).resolves.toBeUndefined();
    });

    it('leaves non-http calls alone', async () => {
      const rpc = { getType: () => 'rpc' } as never;
      await expect(firstValue(interceptor.intercept(rpc, next))).resolves.toBe(
        undefined,
      );
    });
  });
});

function firstValue<T>(source: {
  subscribe: (observer: {
    next: (value: T) => void;
    error: (error: unknown) => void;
    complete: () => void;
  }) => unknown;
}): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    let last: T | undefined;
    source.subscribe({
      next: (value) => {
        last = value;
      },
      error: reject,
      complete: () => resolve(last),
    });
  });
}
