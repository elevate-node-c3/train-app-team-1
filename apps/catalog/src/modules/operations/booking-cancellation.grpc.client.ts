import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import type { ClientGrpc } from '@nestjs/microservices';
import { Metadata, type CallOptions } from '@grpc/grpc-js';
import { firstValueFrom, type Observable } from 'rxjs';
import {
  BOOKING_SERVICE_NAME,
  type BookingTripCancellationProgress,
  type GetTripCancellationProgressRequest,
  type GetTripCancellationProgressResponse,
} from '@app/contracts';
import { withTimeout } from '@app/messaging/with-timeout.js';

export const BOOKING_GRPC_CLIENT = 'BOOKING_GRPC_CLIENT';
const BOOKING_PROGRESS_TIMEOUT_MS = 1500;

interface BookingGrpcService {
  getTripCancellationProgress(
    data: GetTripCancellationProgressRequest,
    metadata?: Metadata,
    options?: CallOptions,
  ): Observable<GetTripCancellationProgressResponse>;
}

@Injectable()
export class BookingCancellationClient implements OnModuleInit {
  private readonly logger = new Logger(BookingCancellationClient.name);
  private service!: BookingGrpcService;

  constructor(
    @Inject(BOOKING_GRPC_CLIENT) private readonly client: ClientGrpc,
  ) {}

  onModuleInit(): void {
    this.service = this.client.getService<BookingGrpcService>(
      BOOKING_SERVICE_NAME,
    );
  }

  /**
   * Returns null if booking is unreachable or has not yet discovered the trip,
   * so catalog can fall back to its own cancellation status snapshot.
   */
  async getProgress(
    request: GetTripCancellationProgressRequest,
  ): Promise<BookingTripCancellationProgress | null> {
    try {
      const response = await withTimeout(
        firstValueFrom(
          this.service.getTripCancellationProgress(request, new Metadata(), {
            deadline: Date.now() + BOOKING_PROGRESS_TIMEOUT_MS,
          }),
        ),
        BOOKING_PROGRESS_TIMEOUT_MS,
      );
      return response?.progress ?? null;
    } catch (error: unknown) {
      this.logger.debug(
        `Could not read cancellation progress from booking: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return null;
    }
  }
}

