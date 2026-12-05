import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import type { Request } from 'express';
import { Observable } from 'rxjs';
import { tap } from 'rxjs/operators';
import { trace } from '@opentelemetry/api';
import {
  BOOKING_REFERENCE_ATTRIBUTE,
  withBookingReference,
} from './trace-context.js';

/**
 * Puts the booking reference of a request into baggage, so every span of every
 * service it reaches carries it and one Jaeger search returns the whole
 * booking (TA-116). Applied to all routes rather than each booking controller,
 * so a route added later is covered without being remembered.
 */
@Injectable()
export class BookingReferenceInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') {
      return next.handle();
    }

    const request = context.switchToHttp().getRequest<Request>();
    const reference = referenceOf(request);
    if (!reference) {
      // A create request has no reference yet: booking mints it. Tag the
      // request's own span from the response so the trace is still findable by
      // it, even though the spans below it finished before it existed.
      return next.handle().pipe(tap((body) => tagFromResponse(body)));
    }

    // The baggage has to be active while the route runs, not only when it is
    // set, so the handler is invoked inside the context.
    return withBookingReference(reference, () => next.handle());
  }
}

function tagFromResponse(body: unknown): void {
  const span = trace.getActiveSpan();
  if (!span || !body || typeof body !== 'object') return;

  const payload = body as Record<string, unknown>;
  const data = (payload.data ?? payload) as Record<string, unknown>;
  const reference = data?.bookingReference;
  if (typeof reference === 'string' && reference.length > 0) {
    span.setAttribute(BOOKING_REFERENCE_ATTRIBUTE, reference);
  }
}

/** Route parameter first; a create request carries it in the body instead. */
function referenceOf(request: Request): string | undefined {
  const fromParams = (request.params as Record<string, unknown> | undefined)
    ?.bookingReference;
  if (typeof fromParams === 'string' && fromParams.length > 0) {
    return fromParams;
  }
  const body = request.body as Record<string, unknown> | undefined;
  const fromBody = body?.bookingReference;
  return typeof fromBody === 'string' && fromBody.length > 0
    ? fromBody
    : undefined;
}
