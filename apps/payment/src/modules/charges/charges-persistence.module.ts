import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { SavedCardEntity } from '../cards/entities/saved-card.entity.js';
import { PaymentChargeEntity } from './entities/payment-charge.entity.js';
import { ReconciliationAuditEntity } from './entities/reconciliation-audit.entity.js';
import { ReconciliationDiscrepancyEntity } from './entities/reconciliation-discrepancy.entity.js';
import { ReconciliationRunEntity } from './entities/reconciliation-run.entity.js';
import { RefundEntity } from './entities/refund.entity.js';
import { RefundAttemptEntity } from './entities/refund-attempt.entity.js';
import { RefundRetryAuditEntity } from './entities/refund-retry-audit.entity.js';
import { StripeEventEntity } from './entities/stripe-event.entity.js';
import { ChargeCardRepository } from './repositories/charge-card.repository.js';
import { PaymentChargeRepository } from './repositories/payment-charge.repository.js';
import { ReconciliationRepository } from './repositories/reconciliation.repository.js';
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
      ReconciliationRunEntity,
      ReconciliationDiscrepancyEntity,
      ReconciliationAuditEntity,
    ]),
  ],
  providers: [
    ChargeCardRepository,
    PaymentChargeRepository,
    RefundRepository,
    RefundAttemptRepository,
    RefundRetryAuditRepository,
    StripeEventRepository,
    ReconciliationRepository,
  ],
  exports: [
    ChargeCardRepository,
    PaymentChargeRepository,
    RefundRepository,
    RefundAttemptRepository,
    RefundRetryAuditRepository,
    StripeEventRepository,
    ReconciliationRepository,
  ],
})
export class ChargesPersistenceModule {}
