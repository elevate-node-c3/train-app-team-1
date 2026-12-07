import { beforeAll, describe, expect, it } from 'vitest';
import { context, trace } from '@opentelemetry/api';
import type { EventEnvelope } from '@app/contracts';
import { appendParams, envelopeOf, rowFrom } from './outbox/outbox-row.js';
import { currentTraceparent, traceContextOf } from '@app/common/tracing/trace-context.js';

const EVENT: EventEnvelope = {
  id: '11111111-1111-4111-8111-111111111111',
  type: 'booking.confirmed',
  version: 1,
  occurredAt: '2026-12-05T10:00:00.000Z',
  correlationId: 'corr-1',
  producer: 'booking',
  payload: { bookingReference: 'ENR-1' },
};

describe('outbox trace continuity (TA-116)', () => {
  beforeAll(async () => {
    process.env.APP = 'booking';
    // Nothing listens here; a dropped export must not affect the result.
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'http://127.0.0.1:1';
    // Registers the propagator and context manager these helpers rely on.
    await import('@app/common/tracing/tracing.js');
    // Starting the SDK loads every auto-instrumentation, which overruns the
    // default 10s hook timeout once the full suite is competing for the CPU.
  }, 60_000);

  const tracer = () => trace.getTracer('test');

  it('stores no trace context when nothing is being traced', () => {
    expect(currentTraceparent()).toBeNull();
    expect(appendParams(EVENT).traceparent).toBeNull();
  });

  it('captures the writing transaction trace on append', () => {
    const { traceparent, traceId } = tracer().startActiveSpan(
      'confirm booking',
      (span) => {
        const captured = appendParams(EVENT).traceparent;
        const id = span.spanContext().traceId;
        span.end();
        return { traceparent: captured, traceId: id };
      },
    );

    expect(traceparent).toContain(traceId);
    expect(traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$/);
  });

  it('keeps a traceparent the producer already set, rather than recapturing', () => {
    const explicit = '00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01';
    tracer().startActiveSpan('unrelated', (span) => {
      expect(appendParams({ ...EVENT, traceparent: explicit }).traceparent).toBe(
        explicit,
      );
      span.end();
    });
  });

  it('carries the trace through the row and back out in the envelope', () => {
    tracer().startActiveSpan('confirm booking', (span) => {
      const row = rowFrom(appendParams(EVENT));
      const envelope = envelopeOf(row);

      expect(envelope.traceparent).toBe(row.traceparent);
      expect(envelope.traceparent).toContain(span.spanContext().traceId);
      span.end();
    });
  });

  it('omits traceparent from the envelope when the row has none', () => {
    const envelope = envelopeOf(rowFrom(appendParams(EVENT)));
    expect(envelope).not.toHaveProperty('traceparent');
  });

  it('restores the producing trace, so later work continues it', () => {
    const stored = tracer().startActiveSpan('confirm booking', (span) => {
      const captured = appendParams(EVENT).traceparent;
      span.end();
      return captured;
    });

    const restored = context.with(traceContextOf(stored), () =>
      trace.getSpanContext(context.active()),
    );

    expect(stored).toContain(restored?.traceId);
  });

  it('falls back to the active context for a missing or malformed traceparent', () => {
    for (const bad of [null, undefined, '', 'not-a-traceparent']) {
      expect(() => context.with(traceContextOf(bad), () => undefined)).not.toThrow();
      const restored = context.with(traceContextOf(bad), () =>
        trace.getSpanContext(context.active()),
      );
      expect(restored).toBeUndefined();
    }
  });
});
