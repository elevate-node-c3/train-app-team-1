import {
  Injectable,
  Logger,
  type BeforeApplicationShutdown,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import { SchemaReadinessGate } from '@app/common/persistence/schema-readiness.gate.js';

import {
  RECONCILE_DAILY_INTERVAL_MS,
  RECONCILE_RECENT_INTERVAL_MS,
  reconcileEnabled,
} from '../../../config/reconciliation.settings.js';
import { StripeReconciliationService } from '../services/stripe-reconciliation.service.js';

@Injectable()
export class StripeReconciliationWorker
  implements OnApplicationBootstrap, BeforeApplicationShutdown
{
  private readonly logger = new Logger(StripeReconciliationWorker.name);
  private recentTimer: NodeJS.Timeout | undefined;
  private dailyTimer: NodeJS.Timeout | undefined;
  private runningRecent = false;
  private runningDaily = false;
  private stopping = false;

  constructor(
    private readonly reconciliation: StripeReconciliationService,
    private readonly schema: SchemaReadinessGate,
  ) {}

  onApplicationBootstrap(): void {
    if (!reconcileEnabled()) return;
    void this.startLoops();
  }

  async beforeApplicationShutdown(): Promise<void> {
    this.stopping = true;
    if (this.recentTimer) clearInterval(this.recentTimer);
    if (this.dailyTimer) clearInterval(this.dailyTimer);
    this.recentTimer = undefined;
    this.dailyTimer = undefined;
  }

  async runRecentOnce(): Promise<void> {
    if (this.stopping || this.runningRecent) return;
    this.runningRecent = true;
    try {
      await this.reconciliation.runReconciliation({
        window: 'recent',
        actorType: 'job',
      });
    } catch (error: unknown) {
      this.logger.error(
        `Scheduled recent reconciliation failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      this.runningRecent = false;
    }
  }

  async runDailyOnce(): Promise<void> {
    if (this.stopping || this.runningDaily) return;
    this.runningDaily = true;
    try {
      await this.reconciliation.runReconciliation({
        window: 'daily',
        actorType: 'job',
      });
    } catch (error: unknown) {
      this.logger.error(
        `Scheduled daily reconciliation failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      this.runningDaily = false;
    }
  }

  private async startLoops(): Promise<void> {
    await this.schema.whenReady;
    if (this.stopping) return;
    this.recentTimer = setInterval(
      () => void this.runRecentOnce(),
      RECONCILE_RECENT_INTERVAL_MS,
    );
    this.recentTimer.unref();
    this.dailyTimer = setInterval(
      () => void this.runDailyOnce(),
      RECONCILE_DAILY_INTERVAL_MS,
    );
    this.dailyTimer.unref();
  }
}
