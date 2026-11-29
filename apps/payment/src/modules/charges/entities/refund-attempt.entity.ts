import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryColumn,
  Unique,
  UpdateDateColumn,
} from 'typeorm';

@Entity('refund_attempt')
@Unique(['refundId', 'attemptNumber'])
/** One actual Stripe attempt belonging to a logical refund. */
export class RefundAttemptEntity {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ name: 'refund_id', type: 'uuid' })
  refundId!: string;

  @Column({ name: 'attempt_number', type: 'integer' })
  attemptNumber!: number;

  @Column({ type: 'varchar', length: 16 })
  status!: 'queued' | 'executing' | 'submitted' | 'succeeded' | 'failed' | 'canceled';

  @Column({ name: 'stripe_idempotency_key', type: 'text', unique: true })
  stripeIdempotencyKey!: string;

  @Column({ name: 'stripe_refund_id', type: 'varchar', length: 128, nullable: true, unique: true })
  stripeRefundId!: string | null;

  @Column({ name: 'stripe_status', type: 'varchar', length: 32, nullable: true })
  stripeStatus!: string | null;

  @Column({ name: 'stripe_response', type: 'jsonb', nullable: true })
  stripeResponse!: Record<string, unknown> | null;

  @Column({ name: 'failure_code', type: 'text', nullable: true })
  failureCode!: string | null;

  @Column({ name: 'failure_message', type: 'text', nullable: true })
  failureMessage!: string | null;

  @Column({ type: 'boolean', default: false })
  retryable!: boolean;

  @Column({ name: 'lease_owner', type: 'text', nullable: true })
  leaseOwner!: string | null;

  @Column({ name: 'lease_until', type: 'timestamptz', nullable: true })
  leaseUntil!: Date | null;

  @Column({ name: 'next_attempt_at', type: 'timestamptz', default: () => 'now()' })
  nextAttemptAt!: Date;

  @Column({ name: 'attempt_count', type: 'integer', default: 0 })
  attemptCount!: number;

  @Column({ name: 'dispatched_at', type: 'timestamptz', nullable: true })
  dispatchedAt!: Date | null;

  @Column({ name: 'first_submitted_at', type: 'timestamptz', nullable: true })
  firstSubmittedAt!: Date | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}