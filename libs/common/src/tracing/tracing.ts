import { NodeSDK } from '@opentelemetry/sdk-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { BatchSpanProcessor } from '@opentelemetry/sdk-trace';
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { BookingReferenceSpanProcessor } from './trace-context.js';

/**
 * Import this before any instrumented library: the instrumentations patch on
 * require, so a module already loaded stays unpatched. That is why this starts
 * the SDK as an import side effect instead of exporting a start function, and
 * why it is the first import in every main.ts and not re-exported from index.ts.
 *
 * Export failures stay silent by design (OTel's default diag logger is a
 * no-op), so an unreachable Jaeger drops spans without touching a request.
 * Set OTEL_LOG_LEVEL to debug the pipeline.
 */

const sdk =
  process.env.TRACING_ENABLED === 'false'
    ? undefined
    : new NodeSDK({
        serviceName: process.env.APP ?? 'unknown',
        // Stamping the booking reference must happen before the batch queues
        // the span, so the processors are listed rather than left to the
        // traceExporter shorthand.
        spanProcessors: [
          new BookingReferenceSpanProcessor(),
          new BatchSpanProcessor({
            exporter: new OTLPTraceExporter({
              url: `${process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? 'http://jaeger:4318'}/v1/traces`,
              // Never let a retrying exporter outlive the shutdown it races.
              timeoutMillis: 5_000,
            }),
          }),
        ],
        instrumentations: [
          getNodeAutoInstrumentations({
            // Probes land every few seconds and would bury real bookings.
            '@opentelemetry/instrumentation-http': {
              ignoreIncomingRequestHook: (request) =>
                (request.url ?? '').startsWith('/health'),
            },
            // Noisy, and every read is already inside its caller's span.
            '@opentelemetry/instrumentation-fs': { enabled: false },
          }),
        ],
      });

sdk?.start();

// shortcut: Nest owns SIGTERM via enableShutdownHooks, so this flush races the
// drain and can drop spans emitted while in-flight work finishes. Move it to an
// onApplicationShutdown provider if the drill needs those last spans.
process.once('SIGTERM', () => void sdk?.shutdown().catch(() => {}));

export { sdk };
