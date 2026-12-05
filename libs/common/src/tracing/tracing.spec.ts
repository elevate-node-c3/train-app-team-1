import { beforeAll, describe, expect, it } from 'vitest';
import { trace } from '@opentelemetry/api';
import { createPinoConfig } from '../logging/pino-config.js';

/**
 * Guards the two claims the tracing wiring makes: the SDK registers under ESM
 * with no collector reachable, and a log record picks up the active trace.
 *
 * Auto-instrumentation is deliberately not asserted here. It patches through
 * the require hook, which Vitest's module pipeline bypasses, so http/gRPC/AMQP
 * spans can only be verified against the running stack.
 */
describe('tracing (TA-116)', () => {
  beforeAll(async () => {
    process.env.APP = 'payment';
    // Nothing listens here; export failures must stay invisible.
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'http://127.0.0.1:1';
    await import('./tracing.js');
  });

  const logRecord = (): Record<string, unknown> => {
    const cls = { get: () => 'corr-1' } as never;
    const config = createPinoConfig(cls, 'payment');
    const log = (config.pinoHttp as any).formatters.log as (
      o: Record<string, unknown>,
    ) => Record<string, unknown>;
    return log({ msg: 'booking confirmed' });
  };

  it('registers a real tracer provider once the SDK has started', () => {
    const span = trace.getTracer('test').startSpan('probe');
    const { traceId, spanId } = span.spanContext();
    span.end();

    // The no-op provider hands out all-zero IDs; a started SDK does not.
    expect(traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(traceId).not.toBe('0'.repeat(32));
    expect(spanId).not.toBe('0'.repeat(16));
  });

  it('puts the active trace ID on a log record, beside the correlation ID', async () => {
    const tracer = trace.getTracer('test');
    const record = await tracer.startActiveSpan('confirm', async (span) => {
      const expected = span.spanContext().traceId;
      const actual = logRecord();
      span.end();
      return { expected, actual };
    });

    expect(record.actual.traceId).toBe(record.expected);
    expect(record.actual.correlationId).toBe('corr-1');
  });

  it('omits traceId when nothing is being traced, rather than logging a blank', () => {
    const record = logRecord();
    expect(record).not.toHaveProperty('traceId');
    expect(record.correlationId).toBe('corr-1');
  });

  it('keeps a request alive when the exporter cannot be reached', async () => {
    const tracer = trace.getTracer('test');
    await expect(
      tracer.startActiveSpan('unreachable-collector', async (span) => {
        span.end();
        return 'served';
      }),
    ).resolves.toBe('served');
  });
});
