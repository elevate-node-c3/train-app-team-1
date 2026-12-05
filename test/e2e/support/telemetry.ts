import { execFileSync } from 'node:child_process';
import { waitFor } from './stack.js';

/** Reads back what the services actually reported, rather than trusting them. */

export const JAEGER_URL = `http://127.0.0.1:${process.env.JAEGER_UI_PORT ?? '16686'}`;

export const APP_SERVICES = [
  'gateway',
  'identity',
  'catalog',
  'inventory',
  'booking',
  'payment',
  'notification',
] as const;

export interface Span {
  service: string;
  operationName: string;
  traceID: string;
  tags: Record<string, unknown>;
}

export interface Trace {
  traceID: string;
  spans: Span[];
  services: string[];
}

function flatten(payload: any): Trace[] {
  return (payload?.data ?? []).map((trace: any) => {
    const processes = Object.fromEntries(
      Object.entries(trace.processes ?? {}).map(([key, value]: [string, any]) => [
        key,
        value.serviceName,
      ]),
    );
    const spans: Span[] = (trace.spans ?? []).map((span: any) => ({
      service: processes[span.processID],
      operationName: span.operationName,
      traceID: span.traceID,
      tags: Object.fromEntries(
        (span.tags ?? []).map((tag: any) => [tag.key, tag.value]),
      ),
    }));
    return {
      traceID: trace.traceID,
      spans,
      services: [...new Set(spans.map((span) => span.service))].sort(),
    };
  });
}

export async function tracesByTag(
  service: string,
  tags: Record<string, string>,
  lookback = '30m',
): Promise<Trace[]> {
  const query = new URLSearchParams({
    service,
    lookback,
    limit: '20',
    tags: JSON.stringify(tags),
  });
  const response = await fetch(`${JAEGER_URL}/api/traces?${query.toString()}`);
  if (!response.ok) return [];
  return flatten(await response.json());
}

export async function traceById(traceId: string): Promise<Trace | undefined> {
  const response = await fetch(`${JAEGER_URL}/api/traces/${traceId}`);
  if (!response.ok) return undefined;
  return flatten(await response.json())[0];
}

/** Spans reach Jaeger on the batch processor's schedule, not immediately. */
export async function waitForTrace(
  description: string,
  find: () => Promise<Trace[]>,
  predicate: (traces: Trace[]) => boolean = (traces) => traces.length > 0,
  timeoutMs = 60_000,
): Promise<Trace[]> {
  let found: Trace[] = [];
  await waitFor(
    description,
    async () => {
      found = await find();
      return predicate(found);
    },
    timeoutMs,
    1_000,
  );
  return found;
}

/** Container logs, which is where the correlation ID and PII rules are checked. */
export function serviceLogs(service: string, since = '10m'): string {
  try {
    return execFileSync(
      'docker',
      ['compose', 'logs', '--since', since, '--no-log-prefix', service],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 60_000 },
    );
  } catch {
    return '';
  }
}

export function logLinesContaining(service: string, needle: string): string[] {
  return serviceLogs(service)
    .split('\n')
    .filter((line) => line.includes(needle));
}
