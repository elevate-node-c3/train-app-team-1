import { randomUUID } from 'node:crypto';
import {
  Injectable,
  Logger,
  type OnApplicationShutdown,
  type OnModuleInit,
} from '@nestjs/common';

import { TripDisruptionRepository } from './repositories/trip-disruption.repository.js';
import { TripDisruptionService } from './services/trip-disruption.service.js';

const SCAN_INTERVAL_MS = 1_000;

@Injectable()
export class TripDisruptionWorker
  implements OnModuleInit, OnApplicationShutdown
{
  private readonly logger = new Logger(TripDisruptionWorker.name);
  private readonly workerId = randomUUID();
  private timer: NodeJS.Timeout | undefined;
  private scanning = false;

  constructor(
    private readonly repository: TripDisruptionRepository,
    private readonly service: TripDisruptionService,
  ) {}

  onModuleInit(): void {
    void this.scan();
    this.timer = setInterval(() => void this.scan(), SCAN_INTERVAL_MS);
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  async scan(): Promise<void> {
    if (this.scanning) return;
    this.scanning = true;
    try {
      while (true) {
        const claimed = await this.repository.claimDueCancellationRun(
          this.workerId,
        );
        if (!claimed) break;
        try {
          await this.service.driveCancellationRun(
            claimed.cancellation_id,
            claimed.cancellation_id,
          );
        } catch (error: unknown) {
          this.logger.warn(
            `Trip cancellation run ${claimed.cancellation_id} chunk failed, will retry: ${error instanceof Error ? error.message : String(error)}`,
          );
          await this.repository.postponeCancellationRun(
            claimed.cancellation_id,
            this.workerId,
            2_000,
          );
        }
      }
    } catch (error: unknown) {
      this.logger.error(
        `Trip disruption worker scan failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      this.scanning = false;
    }
  }
}
