import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity('reconciliation_discrepancy')
export class ReconciliationDiscrepancyEntity {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ name: 'discrepancy_key', type: 'text', unique: true })
  discrepancyKey!: string;

  @Column({ type: 'text' })
  category!: string;

  @Column({ type: 'text' })
  status!: 'open' | 'flagged' | 'repaired' | 'resolved';

  @Column({ name: 'booking_reference', type: 'uuid', nullable: true })
  bookingReference!: string | null;

  @Column({ name: 'payment_reference', type: 'uuid', nullable: true })
  paymentReference!: string | null;

  @Column({ name: 'refund_id', type: 'uuid', nullable: true })
  refundId!: string | null;

  @Column({ name: 'stripe_object_id', type: 'text', nullable: true })
  stripeObjectId!: string | null;

  @Column({ type: 'text' })
  reason!: string;

  @Column({ name: 'before_state', type: 'jsonb' })
  beforeState!: Record<string, unknown>;

  @Column({ name: 'after_state', type: 'jsonb', nullable: true })
  afterState!: Record<string, unknown> | null;

  @Column({ name: 'actor_type', type: 'text' })
  actorType!: 'job' | 'operator';

  @Column({ name: 'actor_account_id', type: 'text', nullable: true })
  actorAccountId!: string | null;

  @Column({
    name: 'first_detected_at',
    type: 'timestamptz',
    default: () => 'now()',
  })
  firstDetectedAt!: Date;

  @Column({
    name: 'last_detected_at',
    type: 'timestamptz',
    default: () => 'now()',
  })
  lastDetectedAt!: Date;

  @Column({ name: 'repaired_at', type: 'timestamptz', nullable: true })
  repairedAt!: Date | null;
}
