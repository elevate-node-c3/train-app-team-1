import {
  BadRequestException,
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Logger,
  Post,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import type Stripe from 'stripe';
import { context } from '@opentelemetry/api';
import { traceContextOf, withBookingReference } from '@app/common';
import { StripeService } from '../services/stripe.service.js';
import { SavedCardsService } from '../services/saved-cards.service.js';
import { ChargeWebhookService } from '../../charges/services/charge-webhook.service.js';
import { RefundWebhookService } from '../../charges/services/refund-webhook.service.js';

interface RawBodyRequest extends Request {
  rawBody?: Buffer;
}

@Controller('webhooks')
export class StripeWebhookController {
  private readonly logger = new Logger(StripeWebhookController.name);

  constructor(
    private readonly stripeService: StripeService,
    private readonly savedCardsService: SavedCardsService,
    private readonly chargeWebhooks: ChargeWebhookService,
    private readonly refundWebhooks: RefundWebhookService,
  ) {}

  @Post('stripe')
  @HttpCode(HttpStatus.OK)
  async handleStripeWebhook(
    @Req() req: RawBodyRequest,
    @Headers('stripe-signature') signature?: string,
  ): Promise<{ received: boolean }> {
    if (!signature) {
      throw new BadRequestException('Missing stripe-signature header');
    }

    const payload = req.rawBody ?? (req.body as Buffer);
    if (!payload) {
      throw new BadRequestException('Missing request body');
    }

    let event: Stripe.Event;
    try {
      event = this.stripeService.constructEvent(payload, signature);
    } catch {
      this.logger.error('Webhook signature verification failed');
      throw new BadRequestException('Webhook signature verification failed');
    }

    // Stripe calls us on a fresh connection, so this request starts its own
    // trace. Rejoin the trace that created the intent, which travelled there
    // in the object's metadata (TA-116).
    const metadata = metadataOf(event);
    return context.with(
      traceContextOf(metadata.traceparent),
      () =>
        withBookingReference(metadata.bookingReference, async () => {
          if (event.type.startsWith('payment_intent.')) {
            // The charge inbox earns the 2xx; the saga decision happens after.
            await this.chargeWebhooks.record(event);
          } else if (
            event.type.startsWith('refund.') ||
            event.type === 'charge.refunded'
          ) {
            await this.refundWebhooks.record(event);
          } else {
            await this.savedCardsService.handleWebhookEvent(event);
          }
          return { received: true };
        }),
    );
  }
}

/** Only the two keys we put there; everything else stays out of telemetry. */
function metadataOf(event: Stripe.Event): {
  traceparent?: string;
  bookingReference?: string;
} {
  const object = event.data?.object as
    | { metadata?: Record<string, string> }
    | undefined;
  const metadata = object?.metadata ?? {};
  return {
    traceparent: metadata.traceparent,
    bookingReference: metadata.bookingReference,
  };
}
