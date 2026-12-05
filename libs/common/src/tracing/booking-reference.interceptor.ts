import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import type { Request } from 'express';
import { Observable } from 'rxjs';
import { withBookingReference } from './trace-context.js';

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
      return next.handle();
    }

    // The baggage has to be active while the route runs, not only when it is
    // set, so the handler is invoked inside the context.
    return withBookingReference(reference, () => next.handle());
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
