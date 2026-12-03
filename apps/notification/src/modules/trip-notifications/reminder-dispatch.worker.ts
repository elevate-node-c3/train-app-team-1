import {
  Injectable,
  Logger,
  type BeforeApplicationShutdown,
  type OnApplicationBootstrap,
} from '@nestjs/common';

import { reminderDispatchSettings } from '../../config/reminder-settings.js';
import {
  REMINDER_BATCH_SIZE,
  ReminderDispatchService,
} from './services/reminder-dispatch.service.js';

/**
 * Polls for reminders that have come due. A poll rather than a timer per
 * reminder: the due set changes whenever a trip is delayed, and a restart must
 * not lose anything that was pending.
 */
@Injectable()
export class ReminderDispatchWorker
  implements OnApplicationBootstrap, BeforeApplicationShutdown
{
  private readonly logger = new Logger(ReminderDispatchWorker.name);
  private running: Promise<void> | undefined;
  private timer: NodeJS.Timeout | undefined;
  private wake: (() => void) | undefined;
  private stopping = false;

  constructor(private readonly reminders: ReminderDispatchService) {}

  onApplicationBootstrap(): void {
    if (reminderDispatchSettings().enabled) {
      this.running = this.loop();
    }
  }

  async beforeApplicationShutdown(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearTimeout(this.timer);
    this.wake?.();
    await this.running;
  }

  /** Drains in batches so a backlog does not wait a whole interval per batch. */
  async scan(): Promise<void> {
    for (let batch = 0; batch < 10 && !this.stopping; batch += 1) {
      const claimed = await this.reminders.runOnce(REMINDER_BATCH_SIZE);
      if (claimed < REMINDER_BATCH_SIZE) break;
    }
  }

  private async loop(): Promise<void> {
    const { pollIntervalMs } = reminderDispatchSettings();

    while (!this.stopping) {
      try {
        await this.scan();
      } catch (error: unknown) {
        this.logger.error(
          `Reminder dispatch scan failed: ${
            error instanceof Error ? error.message : 'unknown failure'
          }`,
        );
      }
      if (this.stopping) break;
      await new Promise<void>((resolve) => {
        this.wake = resolve;
        this.timer = setTimeout(resolve, pollIntervalMs);
        this.timer.unref();
      });
      this.wake = undefined;
      this.timer = undefined;
    }
  }
}
