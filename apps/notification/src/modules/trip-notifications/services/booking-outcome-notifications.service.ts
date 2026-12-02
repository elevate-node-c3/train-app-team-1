import { Inject, Injectable, Logger } from '@nestjs/common';
import type { SupportedLanguage } from '@app/contracts';
import { UNIT_OF_WORK } from '@app/common/persistence/unit-of-work.port.js';
import type { UnitOfWorkPort } from '@app/common/persistence/unit-of-work.port.js';

import type { InboxPushCopy } from '../booking-outcome-inbox.template.js';
import type { NotificationKind } from '../notification-kinds.js';
import { NotificationInboxRepository } from '../notification-inbox.repository.js';
import { PushSimulatorService } from '../push-simulator.js';
import { UnreadCountService } from './unread-count.service.js';

export interface BookingOutcomeNotification {
  accountId: string;
  /** Stable per event and recipient: the same event never lands twice. */
  dedupKey: string;
  kind: NotificationKind;
  language: SupportedLanguage;
  copy: InboxPushCopy;
  metadata: Record<string, unknown>;
}

/**
 * Writes the inbox entry and the push for BR-53's booking and payment kinds,
 * which TA-112 left email-only.
 *
 * Callers run this *before* sending the email, not after. Both writes here are
 * deduplicated by `dedup_key`, so a handler that got this far and then failed
 * to email is retried without producing a second inbox entry or a second
 * push -- which is what makes "the same event never notifies the same person
 * twice on any channel" hold without a per-channel claim table.
 *
 * shortcut: the channels are sequential, so if the database is down the email
 * waits for the retry rather than going out alone. Upgrade to a per-channel
 * claim table if an operator ever needs email to proceed while the inbox is
 * unavailable.
 */
@Injectable()
export class BookingOutcomeNotificationsService {
  private readonly logger = new Logger(BookingOutcomeNotificationsService.name);

  constructor(
    private readonly repository: NotificationInboxRepository,
    private readonly push: PushSimulatorService,
    @Inject(UNIT_OF_WORK) private readonly unitOfWork: UnitOfWorkPort,
    private readonly unread: UnreadCountService,
  ) {}

  /** False when this event already produced an entry for this account. */
  async record(input: BookingOutcomeNotification): Promise<boolean> {
    let inserted = false;

    await this.unitOfWork.withTransaction(async (ctx) => {
      inserted = await this.repository.recordInboxEntry(ctx, {
        accountId: input.accountId,
        dedupKey: input.dedupKey,
        kind: input.kind,
        titleEn: input.copy.titleEn,
        titleAr: input.copy.titleAr,
        bodyEn: input.copy.bodyEn,
        bodyAr: input.copy.bodyAr,
        metadata: input.metadata,
      });

      await this.push.sendInTx(ctx, {
        accountId: input.accountId,
        dedupKey: input.dedupKey,
        kind: input.kind,
        language: input.language,
        title: input.copy.pushTitle,
        body: input.copy.pushBody,
        data: input.metadata,
      });
    });

    if (inserted) {
      // After the commit: inside it, this would cache the pre-write count.
      await this.unread.invalidate(input.accountId);
      this.logger.log(
        `Inbox entry and push recorded for ${input.kind} (${input.dedupKey})`,
      );
    }

    return inserted;
  }
}
