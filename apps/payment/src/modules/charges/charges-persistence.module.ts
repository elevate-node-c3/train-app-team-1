import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { SavedCardEntity } from '../cards/entities/saved-card.entity.js';
import { PaymentChargeEntity } from './entities/payment-charge.entity.js';
import { RefundEntity } from './entities/refund.entity.js';
import { RefundAttemptEntity } from './entities/refund-attempt.entity.js';
import { RefundRetryAuditEntity } from './entities/refund-retry-audit.entity.js';
import { StripeEventEntity } from './entities/stripe-event.entity.js';
import { ChargeCardRepository } from './repositories/charge-card.repository.js';
import { PaymentChargeRepository } from './repositories/payment-charge.repository.js';
import { RefundRepository } from './repositories/refund.repository.js';
import { RefundAttemptRepository } from './repositories/refund-attempt.repository.js';
import { RefundRetryAuditRepository } from './repositories/refund-retry-audit.repository.js';
import { StripeEventRepository } from './repositories/stripe-event.repository.js';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      PaymentChargeEntity,
      StripeEventEntity,
      SavedCardEntity,
      RefundEntity,
      RefundAttemptEntity,
      RefundRetryAuditEntity,
    ]),
  ],
  providers: [
    ChargeCardRepository,
    PaymentChargeRepository,
    RefundRepository,
    RefundAttemptRepository,
    RefundRetryAuditRepository,
    StripeEventRepository,
  ],
  exports: [
    ChargeCardRepository,
    PaymentChargeRepository,
    RefundRepository,
    RefundAttemptRepository,
    RefundRetryAuditRepository,
    StripeEventRepository,
  ],
})
export class ChargesPersistenceModule {}
